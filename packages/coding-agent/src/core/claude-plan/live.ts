/**
 * The Claude-plan live path: a Relay streamFn call with tools (ctx.tools not empty) advances the session's Claude Code
 * conversation by one model turn (conversation.ts). The one-shot path (no tools) is S7's; S7's stream.ts dispatches
 * tool-bearing calls here.
 *
 * What is synced between Relay's context and the conversation (S8): the conversation remembers the AssistantMessage it
 * last produced; when Relay's context ends with that message followed by tool results and/or user messages, those are
 * delivered and the conversation advances ("extend"). Anything else (a new or LRU-closed conversation over existing
 * history, a retry after an error, compaction, a provider switch, a changed system prompt or tool set) restarts the
 * conversation and replays the history as text. TODO(S9): replace that restart with lineage (resume, resumeSessionAt,
 * resumeDropsTurn) so retries, cancellations and prompt or tool changes are lossless.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	clampThinkingLevel,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	recordStreamFailure,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type UserMessage,
} from "@relay/ai";
import { getAgentDir, VERSION } from "../../config.js";
import {
	type ClaudePlanSteerDelivery,
	type ClaudePlanTurnRecord,
	claudePlanStreamFailure,
	SdkConversation,
	type SdkConversationOptions,
} from "./conversation.js";
import { buildClaudePlanEnv } from "./env.js";
import { type ClaudePlanError, claudePlanErrorToStopReason } from "./errors.js";
import { type ClaudeRuntime, createClaudeRuntime } from "./port.js";
import type { ClaudeProcessSpawner } from "./process-tree.js";
import {
	ClaudePlanCapacityError,
	type ClaudePlanConversationRegistry,
	getClaudePlanConversationRegistry,
} from "./registry.js";
import {
	ClaudePlanRuntimeError,
	type EnsureClaudeAgentSdkRuntimeOptions,
	ensureClaudeAgentSdkRuntime,
	getInstalledClaudeAgentSdkRuntime,
	loadClaudeAgentSdk,
	resolveClaudeCodeExecutable,
} from "./runtime.js";
import type { SdkEffortLevel, SdkThinkingConfig } from "./sdk-types.js";
import { toolSetSignature } from "./tools.js";

/** A runtime ready to start conversations, and the binary it runs. */
export interface ClaudePlanLiveRuntime {
	runtime: ClaudeRuntime;
	/** The resolved Claude Code binary (a `claude.executable` override, or the runtime's own). */
	pathToClaudeCodeExecutable?: string;
}

export interface ClaudePlanLiveDeps {
	/**
	 * A ready runtime (tests, or a caller that caches one). When unset the installed runtime is used: installed first
	 * with `consent` when given, else it must already be installed; the binary is resolved with `executableOverride`.
	 */
	runtime?: ClaudePlanLiveRuntime | (() => Promise<ClaudePlanLiveRuntime>);
	/** Asked before a first install of the SDK runtime. Without it a missing runtime is an error. */
	consent?: EnsureClaudeAgentSdkRuntimeOptions["consent"];
	/** The `claude.executable` setting. */
	executableOverride?: string;
	agentDir?: string;
	/** The parent environment the child's allowlisted environment is built from (and the kill switch is read from). */
	parentEnv?: NodeJS.ProcessEnv;
	/** Replaces the child environment entirely (tests: a loopback mock and scratch HOME/CLAUDE_CONFIG_DIR). */
	childEnv?: Record<string, string>;
	/** The folder Claude Code runs in; defaults to <agentDir>/claude-plan/workspace. */
	cwd?: string;
	registry?: ClaudePlanConversationRegistry;
	toolTimeoutMs?: number;
	steerDelivery?: ClaudePlanSteerDelivery;
	drainTimeoutMs?: number;
	spawnClaudeCodeProcess?: ClaudeProcessSpawner;
	stderr?: (data: string) => void;
}

/**
 * The fixed folder Claude Code runs in, so nothing it writes lands in a project. The same path as S6's
 * claude-plan/auth.ts claudePlanWorkspaceDir(); integration keeps one of the two.
 */
export function claudePlanLiveWorkspaceDir(agentDir: string = getAgentDir()): string {
	return join(agentDir, "claude-plan", "workspace");
}

const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Relay's reasoning level as the SDK's thinking config and effort (the model's thinkingLevelMap when it has one). */
export function claudePlanThinkingFor(
	model: Model<any>,
	reasoning: SimpleStreamOptions["reasoning"],
): { thinking?: SdkThinkingConfig; effort?: SdkEffortLevel } {
	if (!model.reasoning) return {};
	if (reasoning === "off") return { thinking: { type: "disabled" } };
	const thinking: SdkThinkingConfig = { type: "adaptive", display: "summarized" };
	if (reasoning === undefined) return { thinking };
	const level = clampThinkingLevel(model, reasoning);
	const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
	if (typeof mapped === "string" && EFFORTS.has(mapped)) return { thinking, effort: mapped as SdkEffortLevel };
	const fallback: Record<string, SdkEffortLevel> = {
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "max",
	};
	return { thinking, effort: level ? fallback[level] : undefined };
}

export type LiveTurnPlan =
	| { kind: "extend"; toolResults: ToolResultMessage[]; userMessages: UserMessage[] }
	| { kind: "start"; userMessages: UserMessage[] }
	| { kind: "reseed"; userMessages: UserMessage[]; reason: string };

function isOurs(message: Message, last: ClaudePlanTurnRecord): boolean {
	return (
		message.role === "assistant" && message.timestamp === last.timestamp && message.responseId === last.responseId
	);
}

/**
 * Decides how Relay's context maps onto the conversation. `last` is what the conversation last produced (undefined for
 * a new conversation).
 */
export function planLiveTurn(context: Context, last: ClaudePlanTurnRecord | undefined): LiveTurnPlan {
	const messages = context.messages;
	let lastAssistant = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].role === "assistant") {
			lastAssistant = index;
			break;
		}
	}
	if (last && lastAssistant >= 0 && isOurs(messages[lastAssistant], last)) {
		const tail = messages.slice(lastAssistant + 1);
		const toolResults: ToolResultMessage[] = [];
		const userMessages: UserMessage[] = [];
		let consistent = true;
		for (const message of tail) {
			if (message.role === "toolResult" && userMessages.length === 0) toolResults.push(message);
			else if (message.role === "user") userMessages.push(message);
			else consistent = false;
		}
		const nothingToSend = toolResults.length === 0 && userMessages.length === 0;
		const resultsWithoutParked = toolResults.length > 0 && !last.parked;
		if (consistent && !nothingToSend && !resultsWithoutParked) return { kind: "extend", toolResults, userMessages };
		return reseedPlan(messages, "context does not continue the conversation's last turn");
	}
	if (!last && lastAssistant < 0 && messages.every((message) => message.role === "user") && messages.length > 0) {
		return { kind: "start", userMessages: messages as UserMessage[] };
	}
	return reseedPlan(
		messages,
		last ? "context diverged from the conversation" : "new conversation over existing history",
	);
}

const RESEED_RESULT_LIMIT = 20_000;

function textOf(content: UserMessage["content"] | ToolResultMessage["content"]): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : `[image ${block.mimeType} omitted]`)).join("\n");
}

/**
 * Replays history as text in one user message ("already ran" framing), followed by the trailing user messages with
 * their images. A stopgap until S9's lossless resume.
 */
function reseedPlan(messages: readonly Message[], reason: string): LiveTurnPlan {
	let tailStart = messages.length;
	while (tailStart > 0 && messages[tailStart - 1].role === "user") tailStart--;
	const history = messages.slice(0, tailStart);
	const trailing = messages.slice(tailStart) as UserMessage[];
	if (history.length === 0) return { kind: "start", userMessages: trailing };
	const lines: string[] = [
		"[Earlier in this conversation, replayed as text because the Claude Code conversation was restarted. The tool calls below already ran and their results are shown; do not run them again.]",
	];
	for (const message of history) {
		if (message.role === "user") lines.push(`User: ${textOf(message.content)}`);
		else if (message.role === "toolResult") {
			const text = textOf(message.content);
			const clipped = text.length > RESEED_RESULT_LIMIT ? `${text.slice(0, RESEED_RESULT_LIMIT)}…[truncated]` : text;
			lines.push(`Tool result (${message.toolName}${message.isError ? ", error" : ""}): ${clipped}`);
		} else {
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim()) lines.push(`Assistant: ${block.text}`);
				else if (block.type === "toolCall") {
					lines.push(`Assistant called ${block.name} with ${JSON.stringify(block.arguments)}`);
				}
			}
		}
	}
	lines.push("[End of the replayed conversation.]");
	if (trailing.length === 0) lines.push("Continue from the last tool result.");
	const replay: UserMessage = { role: "user", content: lines.join("\n\n"), timestamp: Date.now() };
	return { kind: "reseed", userMessages: [replay, ...trailing], reason };
}

async function resolveLiveRuntime(deps: ClaudePlanLiveDeps): Promise<ClaudePlanLiveRuntime> {
	if (deps.runtime) return typeof deps.runtime === "function" ? deps.runtime() : deps.runtime;
	const env = deps.parentEnv ?? process.env;
	const installed = deps.consent
		? await ensureClaudeAgentSdkRuntime({ consent: deps.consent, agentDir: deps.agentDir, env })
		: await getInstalledClaudeAgentSdkRuntime({ agentDir: deps.agentDir, env });
	if (!installed) {
		throw new ClaudePlanRuntimeError(
			"not_installed",
			"The Claude Agent SDK runtime is not installed. Sign in to your Claude plan again to install it.",
		);
	}
	const executable = await resolveClaudeCodeExecutable(installed, { env, override: deps.executableOverride });
	const sdk = await loadClaudeAgentSdk(installed, { env });
	return { runtime: createClaudeRuntime(sdk), pathToClaudeCodeExecutable: executable.path };
}

function failStream(
	stream: AssistantMessageEventStream,
	model: Model<any>,
	error: ClaudePlanError,
	failure: Error = claudePlanStreamFailure(error),
): void {
	const { stopReason, errorMessage } = claudePlanErrorToStopReason(error);
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage,
		timestamp: Date.now(),
	};
	recordStreamFailure(model, output, failure);
	stream.push({ type: "error", reason: stopReason, error: output });
	stream.end();
}

/**
 * Streams one Relay turn through the session's Claude Code conversation. `options.sessionId` keys the conversation;
 * `options.apiKey` (the provider's "<authenticated>" sentinel) is never passed to the binary.
 */
export function streamClaudePlanLive(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	deps: ClaudePlanLiveDeps = {},
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void runLiveTurn(model, context, options, deps, stream).catch((error: unknown) => {
		failStream(stream, model, { kind: "unknown", message: error instanceof Error ? error.message : String(error) });
	});
	return stream;
}

async function runLiveTurn(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	deps: ClaudePlanLiveDeps,
	stream: AssistantMessageEventStream,
): Promise<void> {
	const sessionId = options?.sessionId;
	if (!sessionId) {
		failStream(stream, model, {
			kind: "invalid_request",
			message: "The Claude plan route needs a session id to keep its Claude Code conversation.",
		});
		return;
	}
	if (options?.signal?.aborted) {
		failStream(stream, model, { kind: "aborted", message: "Request was aborted" });
		return;
	}
	const registry = deps.registry ?? getClaudePlanConversationRegistry();
	const tools = context.tools ?? [];
	const systemPrompt = context.systemPrompt ?? "";
	const { thinking, effort } = claudePlanThinkingFor(model, options?.reasoning);

	let conversation = registry.get(sessionId);
	if (
		conversation &&
		(conversation.systemPrompt !== systemPrompt || toolSetSignature(conversation.tools) !== toolSetSignature(tools))
	) {
		// TODO(S9): resume the same transcript with the new prompt or tools instead of replaying it as text.
		await registry.close(sessionId);
		conversation = undefined;
	}
	let plan = planLiveTurn(context, conversation?.lastTurn);
	if (conversation && plan.kind !== "extend") {
		await registry.close(sessionId);
		conversation = undefined;
		plan = planLiveTurn(context, undefined);
	}

	try {
		registry.assertCanStream(conversation);
	} catch (error) {
		if (error instanceof ClaudePlanCapacityError) {
			failStream(stream, model, { kind: "unknown", message: error.message });
			return;
		}
		throw error;
	}

	if (!conversation) {
		let live: ClaudePlanLiveRuntime;
		try {
			live = await resolveLiveRuntime(deps);
		} catch (error) {
			failStream(stream, model, {
				kind: "unknown",
				message: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const cwd = deps.cwd ?? claudePlanLiveWorkspaceDir(deps.agentDir);
		mkdirSync(cwd, { recursive: true, mode: 0o700 });
		const env =
			deps.childEnv ??
			buildClaudePlanEnv({ relayVersion: VERSION, parentEnv: deps.parentEnv, maxOutputTokens: model.maxTokens });
		const conversationOptions: SdkConversationOptions = {
			runtime: live.runtime,
			sessionId,
			model: model.id,
			systemPrompt,
			cwd,
			env,
			tools,
			...(thinking ? { thinking } : {}),
			...(effort ? { effort } : {}),
			...(live.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: live.pathToClaudeCodeExecutable } : {}),
			...(deps.toolTimeoutMs !== undefined ? { toolTimeoutMs: deps.toolTimeoutMs } : {}),
			...(deps.steerDelivery ? { steerDelivery: deps.steerDelivery } : {}),
			...(deps.drainTimeoutMs !== undefined ? { drainTimeoutMs: deps.drainTimeoutMs } : {}),
			...(deps.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: deps.spawnClaudeCodeProcess } : {}),
			...(deps.stderr ? { stderr: deps.stderr } : {}),
		};
		conversation = await registry.create(sessionId, () => new SdkConversation(conversationOptions));
	}

	await conversation.runTurn({
		model,
		stream,
		signal: options?.signal,
		effort,
		input:
			plan.kind === "extend"
				? { toolResults: plan.toolResults, userMessages: plan.userMessages }
				: { toolResults: [], userMessages: plan.userMessages },
	});
}
