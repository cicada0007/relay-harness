/**
 * The Claude-plan live path: a provider call with tools advances the session's Claude Code conversation by exactly one
 * model turn. stream.ts (S7) sends calls without tools to the one-shot path and calls with tools here; the signature
 * is live.ts's StreamClaudePlanLive. The turn pump itself is sdk-conversation.ts, the per-session registry and process
 * cap registry.ts.
 *
 * What is synced between Relay's context and the conversation is lineage.ts's job (S9): every AssistantMessage this
 * path produces carries providerState naming its Claude Code transcript and the entry it ended on, and planSync
 * decides from Relay's context whether the live conversation simply continues ("extend"), or the transcript is resumed
 * at that entry (after a retry, a cancelled turn, a prompt or tool change, a process restart), or a new transcript is
 * seeded with the history as text (compaction, a provider switch, a context edit, a missing transcript).
 */
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	formatStreamFailureMessage,
	type Model,
	recordStreamFailure,
	type SimpleStreamOptions,
} from "@relay/ai";
import { type ClaudePlanConversationEvent, emitClaudePlanConversationEvent } from "./conversation-events.js";
import { type ClaudePlanError, claudePlanErrorToStreamFailure } from "./errors.js";
import {
	buildReseedMessages,
	type ClaudePlanProviderState,
	lineageHashOf,
	planSync,
	type ReseedReason,
	type SyncPlan,
} from "./lineage.js";
import type { ClaudePlanLoadedRuntime, ClaudePlanStreamDeps } from "./live.js";
import type { ClaudeProcessSpawner } from "./process-tree.js";
import {
	ClaudePlanCapacityError,
	type ClaudePlanConversationRegistry,
	getClaudePlanConversationRegistry,
} from "./registry.js";
import {
	type ClaudePlanSteerDelivery,
	type ClaudePlanTurnInput,
	isResumeFailure,
	SdkConversation,
	type SdkConversationOptions,
} from "./sdk-conversation.js";
import { ClaudePlanSessionLockedError, lockClaudePlanSession } from "./session-lock.js";
import { claudePlanThinking } from "./thinking.js";
import { claudeConfigDir, claudeTranscriptHasEntry } from "./transcripts.js";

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
	/** Where the per-transcript locks live; defaults to `<workspace>/../locks` (<agentDir>/claude-plan/locks). */
	lockDir?: string;
	/** Whether a transcript and the entry to resume at exist; defaults to reading the child's Claude config dir. */
	hasTranscript?: (state: ClaudePlanProviderState) => boolean;
	/** Where start/resume/reseed events go; defaults to the process-wide listeners (AgentSession records them). */
	onConversationEvent?: (event: ClaudePlanConversationEvent) => void;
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

/** How a plan that needs a new conversation starts it. */
interface StartSpec {
	action: ClaudePlanConversationEvent["action"];
	reason: string;
	sdkSessionId?: string;
	resume?: { leafUuid: string; dropsTurn?: string };
	input: ClaudePlanTurnInput;
}

function describeResume(plan: Extract<SyncPlan, { resume: unknown }>): string {
	switch (plan.kind) {
		case "restart":
			return `restart: ${plan.changed.join(", ")}`;
		case "reissue":
		case "rewind":
			return plan.optionsChanged.length > 0 ? `${plan.kind} (${plan.optionsChanged.join(", ")} changed)` : plan.kind;
		default:
			return "extend";
	}
}

function startSpecFor(plan: Exclude<SyncPlan, { kind: "invalid" } | { kind: "extend"; via: "live" }>): StartSpec {
	switch (plan.kind) {
		case "start":
			return {
				action: "start",
				reason: "new conversation",
				input: { toolResults: [], userMessages: plan.userMessages },
			};
		case "reseed":
			return {
				action: "reseed",
				reason: `${plan.reason}: ${plan.detail}`,
				input: { toolResults: [], userMessages: plan.userMessages },
			};
		default:
			return {
				action: "resume",
				reason: describeResume(plan),
				sdkSessionId: plan.resume.sdkSessionId,
				resume: {
					leafUuid: plan.resume.leafUuid,
					...(plan.resume.dropsTurn ? { dropsTurn: plan.resume.dropsTurn } : {}),
				},
				input: {
					toolResults: plan.toolResults,
					userMessages: plan.userMessages,
					openToolCalls: plan.openToolCalls,
				},
			};
	}
}

function reseedSpec(context: Context, reason: ReseedReason, detail: string): StartSpec {
	return {
		action: "reseed",
		reason: `${reason}: ${detail}`,
		input: { toolResults: [], userMessages: buildReseedMessages(context.messages, reason, Date.now()) },
	};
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
	const env = deps.buildEnv({ maxOutputTokens: thinking.maxOutputTokens });
	const hasTranscript =
		deps.hasTranscript ??
		((state: ClaudePlanProviderState) =>
			claudeTranscriptHasEntry(claudeConfigDir(env), state.sdkSessionId, state.leafUuid));
	const emit = deps.onConversationEvent ?? emitClaudePlanConversationEvent;
	const lineagePrefixHash = lineageHashOf(context.messages);

	const live = registry.get(sessionId);
	const plan = planSync(live?.view(), context, { hasTranscript });
	if (plan.kind === "invalid") {
		failStream(stream, model, { kind: "invalid_request", message: plan.message });
		return;
	}

	const runOn = (conversation: SdkConversation, input: ClaudePlanTurnInput) =>
		conversation.runTurn({ model, stream, signal, effort: thinking.effort, input, lineagePrefixHash });

	if (plan.kind === "extend" && plan.via === "live") {
		if (!live) throw new Error("planSync chose the live conversation, but there is none.");
		try {
			registry.assertCanStream(live);
		} catch (error) {
			failStream(stream, model, capacityError(error));
			return;
		}
		await runOn(live, { toolResults: plan.toolResults, userMessages: plan.userMessages });
		return;
	}

	const previousSdkSessionId = live?.transcriptId;
	if (live) await registry.close(sessionId);

	let runtime: ClaudePlanLoadedRuntime | undefined;
	const start = async (spec: StartSpec): Promise<{ conversation: SdkConversation; spec: StartSpec } | undefined> => {
		try {
			registry.assertCanStream();
			runtime ??= await deps.loadRuntime(signal);
			const loaded = runtime;
			const sdkSessionId = spec.sdkSessionId ?? randomUUID();
			const lockDir = deps.lockDir ?? join(dirname(deps.workspaceDir()), "locks");
			let release: () => Promise<void>;
			try {
				release = await lockClaudePlanSession(lockDir, sdkSessionId);
			} catch (error) {
				if (error instanceof ClaudePlanSessionLockedError && error.inThisProcess && spec.action === "resume") {
					// A forked Relay session here points at a transcript another session is using: give it its own.
					return start(reseedSpec(context, "session-in-use", error.message));
				}
				throw error;
			}
			const conversationOptions: SdkConversationOptions = {
				runtime: loaded.runtime,
				sessionId,
				sdkSessionId,
				...(spec.resume ? { resume: spec.resume } : {}),
				...(loaded.executable ? { cliVersion: loaded.executable.claudeCodeVersion } : {}),
				model: model.id,
				systemPrompt,
				cwd: deps.workspaceDir(),
				env,
				tools,
				...(thinking.thinking ? { thinking: thinking.thinking } : {}),
				...(thinking.effort ? { effort: thinking.effort } : {}),
				...(deps.toolTimeoutMs !== undefined ? { toolTimeoutMs: deps.toolTimeoutMs } : {}),
				...(deps.steerDelivery ? { steerDelivery: deps.steerDelivery } : {}),
				...(deps.drainTimeoutMs !== undefined ? { drainTimeoutMs: deps.drainTimeoutMs } : {}),
				...(deps.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: deps.spawnClaudeCodeProcess } : {}),
				...(deps.stderr ? { stderr: deps.stderr } : {}),
			};
			let conversation: SdkConversation;
			try {
				conversation = await registry.create(sessionId, () => new SdkConversation(conversationOptions));
			} catch (error) {
				await release();
				throw error;
			}
			if (conversation.state === "closed") void release();
			conversation.onStateChange((state) => {
				if (state === "closed") void release();
			});
			emit({
				relaySessionId: sessionId,
				action: spec.action,
				reason: spec.reason,
				sdkSessionId,
				...(spec.resume ? { resumeAt: spec.resume.leafUuid } : {}),
				...(spec.resume?.dropsTurn ? { dropsTurn: spec.resume.dropsTurn } : {}),
				...(spec.action === "reseed" && previousSdkSessionId ? { previousSdkSessionId } : {}),
				...(loaded.executable ? { cliVersion: loaded.executable.claudeCodeVersion } : {}),
				...(loaded.sdkVersion ? { sdkVersion: loaded.sdkVersion } : {}),
				timestamp: Date.now(),
			});
			return { conversation, spec };
		} catch (error) {
			// The ceiling fails at once (a tool-visible error for an rlm parent), never waits; a missing runtime or a
			// bad binary is a ClaudePlanRuntimeError with its own message; a transcript another process holds is refused.
			failStream(stream, model, capacityError(error));
			return undefined;
		}
	};

	let spec = startSpecFor(plan);
	for (let attempt = 0; attempt < 2; attempt++) {
		const started = await start(spec);
		if (!started) return;
		const result = await runOn(started.conversation, started.spec.input);
		if (!isResumeFailure(result)) return;
		// The CLI refused the resume before any request (a rejected rewind, a transcript it cannot load): nothing reached
		// the stream, so seed a new transcript instead. Never retry the same fork: the refusal is deterministic.
		await registry.close(sessionId);
		spec = reseedSpec(context, result.resumeFailed, result.message);
	}
	failStream(stream, model, { kind: "unknown", message: "Claude Code refused to start the conversation." });
}

function capacityError(error: unknown): ClaudePlanError {
	if (error instanceof ClaudePlanSessionLockedError) {
		return { kind: "invalid_request", message: error.message, providerErrorType: "claude_plan_session_locked" };
	}
	return {
		kind: "unknown",
		message: messageOf(error),
		...(error instanceof ClaudePlanCapacityError ? { providerErrorType: "claude_plan_capacity" } : {}),
	};
}
