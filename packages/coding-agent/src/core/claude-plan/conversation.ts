/**
 * The Claude-plan live path (S8): a provider call with tools advances the session's Claude Code conversation by exactly
 * one model turn. stream.ts (S7) sends calls without tools to the one-shot path and calls with tools here; the
 * signature is live.ts's StreamClaudePlanLive. The turn pump itself is sdk-conversation.ts, the per-session registry
 * and process cap registry.ts.
 *
 * What is synced between Relay's context and the conversation: the conversation remembers the AssistantMessage it last
 * produced; when Relay's context ends with that message followed by tool results and/or user messages, those are
 * delivered and the conversation advances ("extend"). Anything else (a new or LRU-closed conversation over existing
 * history, a retry after an error, compaction, a provider switch, a changed system prompt or tool set) restarts the
 * conversation and replays the history as text. TODO(S9): replace that restart with lineage (resume, resumeSessionAt,
 * resumeDropsTurn) so retries, cancellations and prompt or tool changes are lossless.
 */
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	formatStreamFailureMessage,
	type Message,
	type Model,
	recordStreamFailure,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type UserMessage,
} from "@relay/ai";
import { type ClaudePlanError, claudePlanErrorToStreamFailure } from "./errors.js";
import type { ClaudePlanStreamDeps } from "./live.js";
import type { ClaudeProcessSpawner } from "./process-tree.js";
import {
	ClaudePlanCapacityError,
	type ClaudePlanConversationRegistry,
	getClaudePlanConversationRegistry,
} from "./registry.js";
import {
	type ClaudePlanSteerDelivery,
	type ClaudePlanTurnRecord,
	SdkConversation,
	type SdkConversationOptions,
} from "./sdk-conversation.js";
import { claudePlanThinking } from "./thinking.js";
import { toolSetSignature } from "./tools.js";

/** live.ts's deps, plus knobs tests and later slices can set. Every extra is optional. */
export interface ClaudePlanLiveDeps extends ClaudePlanStreamDeps {
	/** Defaults to the process-wide registry (getClaudePlanConversationRegistry). */
	registry?: ClaudePlanConversationRegistry;
	/** MCP tool-call timeout; defaults to DEFAULT_CLAUDE_PLAN_TOOL_TIMEOUT_MS (hours). */
	toolTimeoutMs?: number;
	steerDelivery?: ClaudePlanSteerDelivery;
	drainTimeoutMs?: number;
	/** Starts the child; defaults to a detached process group (process-tree.ts). */
	spawnClaudeCodeProcess?: ClaudeProcessSpawner;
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

function failStream(stream: AssistantMessageEventStream, model: Model<any>, error: ClaudePlanError): void {
	const failure = claudePlanErrorToStreamFailure(error);
	const aborted = error.kind === "aborted";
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
		stopReason: aborted ? "aborted" : "error",
		errorMessage: aborted ? "Request was aborted" : formatStreamFailureMessage(failure),
		timestamp: Date.now(),
	};
	recordStreamFailure(model, output, failure);
	stream.push({ type: "error", reason: output.stopReason as "error" | "aborted", error: output });
	stream.end();
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Streams one Relay turn through the session's Claude Code conversation (live.ts's StreamClaudePlanLive).
 * `options.sessionId` keys the conversation; `options.apiKey` (the provider's "<authenticated>" sentinel) is never read
 * and never reaches the binary. Never throws: failures end the stream with an `error` event.
 */
export function streamClaudePlanLive(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	deps: ClaudePlanLiveDeps,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void runLiveTurn(model, context, options, deps, stream).catch((error: unknown) => {
		failStream(stream, model, { kind: "unknown", message: messageOf(error) });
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
	const signal = options?.signal;
	if (signal?.aborted) {
		failStream(stream, model, { kind: "aborted", message: "Request was aborted" });
		return;
	}
	const registry = deps.registry ?? getClaudePlanConversationRegistry();
	const tools = context.tools ?? [];
	const systemPrompt = context.systemPrompt ?? "";
	const thinking = claudePlanThinking(model, {
		reasoning: options?.reasoning,
		thinkingBudgets: options?.thinkingBudgets,
		maxTokens: options?.maxTokens,
	});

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
		if (!conversation) {
			const live = await deps.loadRuntime(signal);
			const conversationOptions: SdkConversationOptions = {
				runtime: live.runtime,
				sessionId,
				model: model.id,
				systemPrompt,
				cwd: deps.workspaceDir(),
				env: deps.buildEnv({ maxOutputTokens: thinking.maxOutputTokens }),
				tools,
				...(thinking.thinking ? { thinking: thinking.thinking } : {}),
				...(thinking.effort ? { effort: thinking.effort } : {}),
				...(deps.toolTimeoutMs !== undefined ? { toolTimeoutMs: deps.toolTimeoutMs } : {}),
				...(deps.steerDelivery ? { steerDelivery: deps.steerDelivery } : {}),
				...(deps.drainTimeoutMs !== undefined ? { drainTimeoutMs: deps.drainTimeoutMs } : {}),
				...(deps.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: deps.spawnClaudeCodeProcess } : {}),
				...(deps.stderr ? { stderr: deps.stderr } : {}),
			};
			conversation = await registry.create(sessionId, () => new SdkConversation(conversationOptions));
		}
	} catch (error) {
		// The ceiling fails at once (a tool-visible error for an rlm parent), never waits; a missing runtime or a bad
		// binary is a ClaudePlanRuntimeError with its own message.
		failStream(stream, model, {
			kind: "unknown",
			message: messageOf(error),
			...(error instanceof ClaudePlanCapacityError ? { providerErrorType: "claude_plan_capacity" } : {}),
		});
		return;
	}

	await conversation.runTurn({
		model,
		stream,
		signal,
		effort: thinking.effort,
		input:
			plan.kind === "extend"
				? { toolResults: plan.toolResults, userMessages: plan.userMessages }
				: { toolResults: [], userMessages: plan.userMessages },
	});
}
