/**
 * One live Claude Code conversation for one Relay session: the "turn pump".
 *
 * Relay keeps its own agent loop. Each Relay streamFn call advances the SDK conversation by exactly one model turn:
 *
 * 1. Deliver what Relay has since the last turn: the results of the tool calls Relay just ran go to the parked MCP
 *    handlers (tools.ts), and a new user message is sent as a prompt.
 * 2. Pump the CLI's frames. Each request's raw Messages API events (`stream_event.event`) go through @relay/ai's
 *    mapAnthropicStreamEvents, split at message_start/message_stop, into one AssistantMessage.
 * 3. End the Relay turn when a Relay tool handler has parked AND message_stop for the request that called it has
 *    arrived (S5: the CLI invokes the handler before it forwards message_stop), or at `result`. Extra requests the CLI
 *    makes inside one turn (a tool it answers itself, max_tokens recovery, a fallback re-run) are folded into the same
 *    AssistantMessage: summed usage, the last responseModel, and a diagnostic with the request count.
 *
 * Relay then persists the message and runs the tools itself; the handlers stay parked, so the CLI makes no model call
 * Relay did not ask for.
 *
 * Steering. A user message that follows tool results (Relay's steer: "delivered after the current assistant turn
 * finishes executing its tool calls, before the next LLM call", or a new prompt after Relay stopped with handlers
 * parked) is delivered by default as a real user turn: the PostToolBatch hook returns {continue:false} once the batch's
 * results are in, the CLI ends its turn ("hook_stopped") without a model call, and the message goes in as a fresh prompt.
 * The CLI merges it into the tool_result user message, which is what Relay's direct Anthropic path sends. The
 * alternative ("mid-turn-system") sends it with priority 'next', which the CLI surfaces as its own system block ("The
 * user sent a new message while you were working…"); it is text only. A follow-up (the CLI idle after end_turn) is
 * always a plain prompt.
 *
 * Abort: interrupt(), drain frames up to 10 s for the turn's `result`, else close. Parked handlers are never resolved to
 * end a turn; after an interrupt the CLI has already given up on them (S5), so the broker discards them.
 */

import { randomUUID } from "node:crypto";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	appendAssistantMessageDiagnostic,
	calculateCost,
	clearAnthropicStreamScratch,
	formatStreamFailureMessage,
	type ImageContent,
	type Model,
	mapAnthropicStreamEvents,
	recordStreamFailure,
	type TextContent,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
	type UserMessage,
} from "@relay/ai";
import { claudeReadingFromEvent } from "../plan-usage/claude.js";
import { reportPlanReading } from "../plan-usage/store.js";
import {
	ClaudeCodeStderrTail,
	type ClaudePlanError,
	classifyClaudePlanResult,
	classifyRateLimitEvent,
	claudeCodeExitError,
	claudePlanErrorToStreamFailure,
} from "./errors.js";
import {
	CLAUDE_PLAN_STATE_KIND,
	type ClaudePlanProviderState,
	type LiveConversationView,
	lineageStep,
	type ReseedReason,
	type SentPrompt,
	type StampedTurn,
	systemPromptHash,
	toolsHash,
	userMessagesFingerprint,
} from "./lineage.js";
import type { ClaudeRuntime, ConversationPort, McpCallToolResult } from "./port.js";
import {
	type ClaudeProcessHandle,
	type ClaudeProcessSpawner,
	spawnClaudeProcessGroup,
	trackClaudeProcess,
} from "./process-tree.js";
import type {
	SdkAssistantMessage,
	SdkEffortLevel,
	SdkMessage,
	SdkPartialAssistantMessage,
	SdkRawStreamEvent,
	SdkResultMessage,
	SdkThinkingConfig,
	SdkToolResultBlock,
	SdkUserContentBlock,
	SdkUserMessage,
} from "./sdk-types.js";
import {
	buildRelayToolServer,
	errorResult,
	type ParkedToolCall,
	relayToolPermissionRules,
	ToolBroker,
	toolResultToMcp,
} from "./tools.js";

export type SdkConversationState = "starting" | "streaming" | "parked" | "idle" | "closed";

/** How a user message that follows tool results reaches the model (see the module comment). */
export type ClaudePlanSteerDelivery = "user-turn" | "mid-turn-system";

/** How long abort waits for the interrupted turn's `result` before closing the process. */
export const CLAUDE_PLAN_DRAIN_TIMEOUT_MS = 10_000;

/** How many stamped turns a live conversation remembers for rewind validation. */
const MAX_REMEMBERED_TURNS = 64;

/** The neutral text the CLI shows the model after a PostToolBatch stop ("PostToolBatch hook stopped continuation: …"). */
export const STEER_STOP_REASON = "The user sent a new message.";

export interface SdkConversationOptions {
	runtime: ClaudeRuntime;
	/** Relay's session id (each rlm child has its own). */
	sessionId: string;
	/**
	 * Claude Code's session id: the transcript this conversation writes (persisted under the workspace's project dir).
	 * A new random id when omitted. With `resume`, the transcript to resume.
	 */
	sdkSessionId?: string;
	/** Resume `sdkSessionId` at this transcript entry (resumeSessionAt), optionally dropping one turn (resumeDropsTurn). */
	resume?: { leafUuid: string; dropsTurn?: string };
	/** The Claude Code version, for providerState until system/init reports it. */
	cliVersion?: string;
	model: string;
	systemPrompt: string;
	/** The fixed workspace folder Claude Code runs in. */
	cwd: string;
	/** The complete child environment (buildClaudePlanEnv). */
	env: Record<string, string>;
	tools: readonly Tool[];
	thinking?: SdkThinkingConfig;
	effort?: SdkEffortLevel;
	/** MCP tool-call timeout; defaults to DEFAULT_CLAUDE_PLAN_TOOL_TIMEOUT_MS (hours). */
	toolTimeoutMs?: number;
	pathToClaudeCodeExecutable?: string;
	/** Starts the child; defaults to a detached process group so dispose can kill the tree. */
	spawnClaudeCodeProcess?: ClaudeProcessSpawner;
	stderr?: (data: string) => void;
	steerDelivery?: ClaudePlanSteerDelivery;
	drainTimeoutMs?: number;
	/** How long close() waits for the child to exit after ending stdin before killing the tree. */
	closeGraceMs?: number;
}

/** What one Relay turn delivers before pumping. */
export interface ClaudePlanTurnInput {
	/** Results of the previous turn's tool calls, in Relay's order. */
	toolResults: readonly ToolResultMessage[];
	/** User messages to deliver (a new prompt or a steer). */
	userMessages: readonly UserMessage[];
	/**
	 * On a resumed transcript whose leaf is a tool_use: the calls it waits on. Their results (Relay's, or an error when
	 * Relay has none) go first in the prompt as tool_result blocks; the CLI then synthesizes nothing.
	 */
	openToolCalls?: ReadonlyArray<{ id: string; name: string }>;
}

export interface ClaudePlanTurnRequest {
	/** Relay's model (catalogue costs, ids, api/provider for the message). */
	model: Model<any>;
	input: ClaudePlanTurnInput;
	stream: AssistantMessageEventStream;
	signal?: AbortSignal;
	effort?: SdkEffortLevel;
	/**
	 * lineageHashOf(context.messages) for the context this turn answers. When set, the turn's AssistantMessage gets
	 * providerState (lineage.ts) so a later call can find its place in the transcript.
	 */
	lineagePrefixHash?: string;
}

/** A resumed conversation the CLI refused before making any request; the caller reseeds. Nothing reached the stream. */
export interface ClaudePlanResumeFailure {
	resumeFailed: Extract<ReseedReason, "rewind-rejected" | "resume-failed">;
	message: string;
}

export function isResumeFailure(value: AssistantMessage | ClaudePlanResumeFailure): value is ClaudePlanResumeFailure {
	return "resumeFailed" in value;
}

/** The CLI's refusal of a resumeDropsTurn fork (spike-verified wording; zero requests are made). */
export const RESUME_DROPS_TURN_REJECTED = "Resume rejected by --resume-drops-turn:";

/** What the conversation remembers about the AssistantMessage it last produced. */
export interface ClaudePlanTurnRecord {
	timestamp: number;
	responseId: string | undefined;
	stopReason: AssistantMessage["stopReason"];
	/** True when the turn ended with Relay tool handlers parked (the CLI waits for their results). */
	parked: boolean;
	/** The hosted tool calls Relay must run (and later deliver). */
	toolCalls: ReadonlyArray<Pick<ToolCall, "id" | "name" | "arguments">>;
}

const ZERO_USAGE = (): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** A single-consumer async queue. */
class AsyncQueue<T> implements AsyncIterable<T> {
	private readonly items: T[] = [];
	private waiter: (() => void) | undefined;
	private ended = false;
	private poked = false;

	push(item: T): void {
		this.items.push(item);
		this.wake();
	}

	unshift(item: T): void {
		this.items.unshift(item);
		this.wake();
	}

	end(): void {
		this.ended = true;
		this.wake();
	}

	/** Makes the pending (or next) next() call return "poke" when no item is waiting. */
	poke(): void {
		this.poked = true;
		this.wake();
	}

	get isEnded(): boolean {
		return this.ended;
	}

	private wake() {
		const waiter = this.waiter;
		this.waiter = undefined;
		waiter?.();
	}

	/** Next item, or undefined when ended and drained. Resolves "abort"/"timeout" early when asked to. */
	async next(
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<{ value: T } | "ended" | "abort" | "timeout" | "poke"> {
		for (;;) {
			// An abort wins over buffered frames, so a fast stream cannot delay it.
			if (options.signal?.aborted) return "abort";
			if (this.items.length > 0) return { value: this.items.shift()! };
			if (this.poked) {
				this.poked = false;
				return "poke";
			}
			if (this.ended) return "ended";
			const outcome = await new Promise<"wake" | "abort" | "timeout">((resolve) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const onAbort = () => finish("abort");
				const finish = (value: "wake" | "abort" | "timeout") => {
					if (timer) clearTimeout(timer);
					options.signal?.removeEventListener("abort", onAbort);
					if (this.waiter === wake) this.waiter = undefined;
					resolve(value);
				};
				const wake = () => finish("wake");
				this.waiter = wake;
				options.signal?.addEventListener("abort", onAbort, { once: true });
				if (options.timeoutMs !== undefined) timer = setTimeout(() => finish("timeout"), options.timeoutMs);
			});
			if (outcome !== "wake" && this.items.length === 0 && !this.poked) return outcome;
		}
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		for (;;) {
			const next = await this.next();
			if (next === "poke") continue;
			if (typeof next !== "object") return;
			yield next.value;
		}
	}
}

/** The turn's last assistant frame when it is the CLI's synthetic API-error message (else the text is the model's). */
function apiErrorFrame(message: SdkAssistantMessage | undefined): SdkAssistantMessage | undefined {
	if (!message) return undefined;
	const fields = message as SdkAssistantMessage & { api_error?: unknown; is_api_error_message?: unknown };
	return message.error || fields.api_error || fields.is_api_error_message ? message : undefined;
}

/** A resumed conversation's first `result` when the CLI refused the resume itself (no request was made). */
function resumeRefusal(result: SdkResultMessage): ClaudePlanResumeFailure | undefined {
	if (result.subtype !== "error_during_execution") return undefined;
	const text = [...(result.errors ?? []), ...(result.result ? [result.result] : [])].join("; ");
	if (text.includes(RESUME_DROPS_TURN_REJECTED)) return { resumeFailed: "rewind-rejected", message: text };
	return { resumeFailed: "resume-failed", message: text || "Claude Code refused to resume the transcript." };
}

function newAssistantMessage(model: Model<any>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function addUsage(a: Usage, b: Usage): Usage {
	const usage = ZERO_USAGE();
	usage.input = a.input + b.input;
	usage.output = a.output + b.output;
	usage.cacheRead = a.cacheRead + b.cacheRead;
	usage.cacheWrite = a.cacheWrite + b.cacheWrite;
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return usage;
}

/** Relay user messages as one SDK user message's content blocks (text and images, in order). */
export function userContentBlocks(messages: readonly UserMessage[]): SdkUserContentBlock[] {
	const blocks: SdkUserContentBlock[] = [];
	for (const message of messages) {
		if (typeof message.content === "string") {
			blocks.push({ type: "text", text: message.content });
			continue;
		}
		for (const block of message.content as Array<TextContent | ImageContent>) {
			if (block.type === "image") {
				blocks.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
			} else {
				blocks.push({ type: "text", text: block.text });
			}
		}
	}
	return blocks;
}

/** An MCP tool result as a Messages API tool_result block. */
function toolResultBlock(toolUseId: string, result: McpCallToolResult): SdkToolResultBlock {
	return {
		type: "tool_result",
		tool_use_id: toolUseId,
		content: result.content.map((block) =>
			block.type === "image"
				? { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } }
				: { type: "text", text: block.text ?? "" },
		),
		...(result.isError ? { is_error: true } : {}),
	};
}

/** Relay's results for `calls`, in order; a call Relay produced no result for gets an error. */
function resultsFor(
	calls: ReadonlyArray<{ id: string; name: string }>,
	toolResults: readonly ToolResultMessage[],
): Array<{ toolCallId: string; result: McpCallToolResult }> {
	const byId = new Map(toolResults.map((result) => [result.toolCallId, result]));
	return calls.map((call) => {
		const relayResult = byId.get(call.id);
		return {
			toolCallId: call.id,
			result: relayResult
				? toolResultToMcp(relayResult)
				: errorResult(`Relay did not run tool call ${call.id} (${call.name}).`),
		};
	});
}

function hasImages(messages: readonly UserMessage[]): boolean {
	return messages.some(
		(message) => typeof message.content !== "string" && message.content.some((block) => block.type === "image"),
	);
}

function sameInput(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}

/** How long an exit waits for the rest of the CLI's stderr. */
const STDERR_SETTLE_MS = 500;

export class SdkConversation {
	readonly sessionId: string;
	private _state: SdkConversationState = "starting";
	private _lastUsedAt = Date.now();
	private readonly port: ConversationPort;
	private readonly broker = new ToolBroker();
	private readonly frames = new AsyncQueue<SdkMessage>();
	private readonly hostedToolNames: ReadonlySet<string>;
	private readonly options: SdkConversationOptions;
	private process: ClaudeProcessHandle | undefined;
	private currentModel: string;
	private currentEffort: SdkEffortLevel | undefined;
	private stopAfterBatch = false;
	private turnActive = false;
	private closing: Promise<void> | undefined;
	private exitError: string | undefined;
	/** What the CLI wrote to stderr lately: a refusal to start (a version too old) is said only there. */
	private readonly stderrTail: ClaudeCodeStderrTail;
	/** Resolves once the CLI's stderr has ended, so an exit is explained with everything it printed. */
	private stderrEnded: Promise<void> | undefined;
	private _lastTurn: ClaudePlanTurnRecord | undefined;
	private readonly stateListeners = new Set<(state: SdkConversationState) => void>();
	/** Diagnostics: how many times the CLI's own requests were folded into one Relay turn. */
	private _foldedRequests = 0;
	private _claudeSessionId: string | undefined;
	private readonly sdkSessionId: string;
	private cliVersion: string;
	/** The newest transcript entry seen: an assistant or user frame's uuid, or the client uuid of a prompt sent. */
	private entryLeaf: string | undefined;
	/** The leaves stamped onto AssistantMessages (newest last), and what happened to the transcript since. */
	private turns: StampedTurn[] = [];
	private moved = false;
	private promptsSince: SentPrompt[] = [];
	private deliveredToolCallIds: string[] = [];
	/** A resumed conversation the CLI has not yet accepted (no request or assistant frame seen). */
	private resumePending: boolean;
	private readonly startedStreams = new WeakSet<AssistantMessageEventStream>();
	private prefixHash: string | undefined;
	readonly systemPromptHash: string;
	readonly toolsHash: string;

	/** Relay's system prompt and tool set this conversation was started with ("did they change" checks). */
	readonly systemPrompt: string;
	readonly tools: readonly Tool[];

	constructor(options: SdkConversationOptions) {
		this.options = options;
		this.sessionId = options.sessionId;
		this.systemPrompt = options.systemPrompt;
		this.tools = options.tools;
		this.currentModel = options.model;
		this.currentEffort = options.effort;
		this.sdkSessionId = options.sdkSessionId ?? randomUUID();
		this.cliVersion = options.cliVersion ?? "unknown";
		this.resumePending = options.resume !== undefined;
		this.systemPromptHash = systemPromptHash(options.systemPrompt);
		this.toolsHash = toolsHash(options.tools);
		if (options.resume) {
			// The transcript is at the fork point until something new reaches it.
			this.entryLeaf = options.resume.leafUuid;
			this.turns.push({ leafUuid: options.resume.leafUuid, promptsBefore: [], deliveredBefore: [] });
		}
		this.hostedToolNames = new Set(options.tools.map((tool) => tool.name));
		this.stderrTail = new ClaudeCodeStderrTail(options.stderr);
		const spawnProcess = options.spawnClaudeCodeProcess ?? ((spawnOptions) => spawnClaudeProcessGroup(spawnOptions));
		this.port = options.runtime.startConversation({
			model: options.model,
			systemPrompt: options.systemPrompt,
			cwd: options.cwd,
			env: options.env,
			...(options.thinking ? { thinking: options.thinking } : {}),
			...(options.effort ? { effort: options.effort } : {}),
			// The spawned child's stderr feeds the tail, which forwards to options.stderr; the SDK gets the callback only where
			// it did before (with a spawner of Relay's own it never reads the child's stderr itself).
			...(options.stderr ? { stderr: options.stderr } : {}),
			...(options.pathToClaudeCodeExecutable
				? { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable }
				: {}),
			tools: buildRelayToolServer(options.tools, this.broker, { timeoutMs: options.toolTimeoutMs }),
			allowedTools: relayToolPermissionRules(options.tools),
			// The transcript persists under the fixed workspace's project dir, so lineage can resume it (lineage.ts).
			persistSession: true,
			...(options.resume
				? {
						resume: this.sdkSessionId,
						resumeSessionAt: options.resume.leafUuid,
						...(options.resume.dropsTurn ? { resumeDropsTurn: options.resume.dropsTurn } : {}),
					}
				: { sessionId: this.sdkSessionId }),
			hooks: {
				PostToolBatch: [
					{
						hooks: [
							async () => {
								if (!this.stopAfterBatch) return {};
								this.stopAfterBatch = false;
								return { continue: false, stopReason: STEER_STOP_REASON };
							},
						],
					},
				],
			},
			spawnClaudeCodeProcess: (spawnOptions) => {
				const child = spawnProcess(spawnOptions);
				this.process = trackClaudeProcess(child as typeof child & { pid?: number });
				const stderr = (child as { stderr?: NodeJS.ReadableStream | null }).stderr;
				if (stderr) {
					stderr.on("data", (chunk: Buffer | string) => this.stderrTail.write(chunk.toString()));
					this.stderrEnded = new Promise<void>((resolve) => {
						stderr.once("end", () => resolve());
						stderr.once("close", () => resolve());
					});
				}
				return child;
			},
		});
		void this.readFrames();
	}

	get state(): SdkConversationState {
		return this._state;
	}

	get lastUsedAt(): number {
		return this._lastUsedAt;
	}

	/** The AssistantMessage this conversation last produced, for matching Relay's context against it. */
	get lastTurn(): ClaudePlanTurnRecord | undefined {
		return this._lastTurn;
	}

	get pid(): number | undefined {
		return this.process?.pid;
	}

	get foldedRequests(): number {
		return this._foldedRequests;
	}

	/** Claude Code's own session id (system/init). */
	get claudeSessionId(): string | undefined {
		return this._claudeSessionId;
	}

	/** The transcript this conversation writes (lineage's sdkSessionId). */
	get transcriptId(): string {
		return this.sdkSessionId;
	}

	/** What planSync needs to know about this conversation. */
	view(): LiveConversationView {
		return {
			sdkSessionId: this.sdkSessionId,
			leafUuid: this.turns.at(-1)?.leafUuid,
			turns: [...this.turns],
			moved: this.moved,
			promptsSince: [...this.promptsSince],
			deliveredToolCallIds: [...this.deliveredToolCallIds],
			parked: this._state === "parked",
			systemPromptHash: this.systemPromptHash,
			toolsHash: this.toolsHash,
		};
	}

	/** Records transcript entries and the CLI version as frames are consumed. */
	private observe(frame: SdkMessage): void {
		if (frame.type === "system" && frame.subtype === "init") {
			const version = (frame as { claude_code_version?: unknown }).claude_code_version;
			if (typeof version === "string" && version) this.cliVersion = version;
			return;
		}
		if (frame.type !== "assistant" && frame.type !== "user") return;
		const entry = frame as { uuid?: unknown; parent_tool_use_id?: unknown; isReplay?: unknown };
		if (entry.parent_tool_use_id || entry.isReplay || typeof entry.uuid !== "string") return;
		this.entryLeaf = entry.uuid;
		this.moved = true;
		if (frame.type === "assistant") this.resumePending = false;
	}

	/** The next frame, observed. */
	private async nextFrame(
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<{ value: SdkMessage } | "ended" | "abort" | "timeout" | "poke"> {
		const next = await this.frames.next(options);
		if (typeof next === "object") this.observe(next.value);
		return next;
	}

	private ensureStarted(stream: AssistantMessageEventStream, output: AssistantMessage): void {
		if (this.startedStreams.has(stream)) return;
		this.startedStreams.add(stream);
		stream.push({ type: "start", partial: output });
	}

	/** Stamps providerState on a turn's message: its transcript, the entry it ended on, and its lineage. */
	private stamp(output: AssistantMessage, prefixHash: string | undefined): void {
		if (prefixHash === undefined || !this.entryLeaf) return;
		const state: ClaudePlanProviderState = {
			kind: CLAUDE_PLAN_STATE_KIND,
			sdkSessionId: this.sdkSessionId,
			leafUuid: this.entryLeaf,
			cliVersion: this.cliVersion,
			lineageHash: "",
			systemPromptHash: this.systemPromptHash,
			toolsHash: this.toolsHash,
		};
		output.providerState = state;
		state.lineageHash = lineageStep(prefixHash, output);
		this.turns.push({
			leafUuid: this.entryLeaf,
			promptsBefore: this.promptsSince,
			deliveredBefore: this.deliveredToolCallIds,
		});
		if (this.turns.length > MAX_REMEMBERED_TURNS) this.turns.shift();
		this.moved = false;
		this.promptsSince = [];
		this.deliveredToolCallIds = [];
	}

	/** Sends a prompt with a client uuid (the transcript entry resumeDropsTurn names) and records it. */
	private sendPrompt(message: SdkUserMessage, relayMessages: readonly UserMessage[]): void {
		const uuid = randomUUID();
		this.port.send({ ...message, uuid });
		this.entryLeaf = uuid;
		this.moved = true;
		if (relayMessages.length > 0) {
			this.promptsSince.push({
				uuid,
				fingerprint: userMessagesFingerprint(relayMessages),
				count: relayMessages.length,
			});
		}
	}

	onStateChange(listener: (state: SdkConversationState) => void): () => void {
		this.stateListeners.add(listener);
		return () => this.stateListeners.delete(listener);
	}

	private setState(state: SdkConversationState): void {
		if (this._state === state || this._state === "closed") return;
		this._state = state;
		this._lastUsedAt = Date.now();
		for (const listener of this.stateListeners) listener(state);
	}

	private async readFrames(): Promise<void> {
		try {
			for await (const message of this.port.messages) {
				if (message.type === "system" && message.subtype === "init" && typeof message.session_id === "string") {
					this._claudeSessionId = message.session_id;
				}
				this.frames.push(message);
			}
		} catch (error) {
			this.exitError = error instanceof Error ? error.message : String(error);
			// The exit can be seen before the last of stderr is read; a refusal to start is said only there.
			if (this.stderrEnded) {
				await Promise.race([this.stderrEnded, new Promise((resolve) => setTimeout(resolve, STDERR_SETTLE_MS))]);
			}
		}
		this.frames.end();
		if (!this.turnActive) void this.close("Claude Code exited");
	}

	/**
	 * Runs one Relay turn. Owns the stream's lifecycle: pushes start, the content events, then done or error, and ends
	 * the stream. Never throws for model, CLI or abort failures; those become an error/aborted AssistantMessage.
	 */
	async runTurn(request: ClaudePlanTurnRequest): Promise<AssistantMessage | ClaudePlanResumeFailure> {
		const { model, stream, signal } = request;
		const output = newAssistantMessage(model);
		if (this.turnActive) {
			return this.fail(output, stream, model, {
				kind: "unknown",
				message: "This Claude plan conversation is already running a turn.",
			});
		}
		if (this._state === "closed") {
			return this.fail(output, stream, model, {
				kind: "unknown",
				message: this.exitError ?? "The Claude Code conversation is closed.",
			});
		}
		this.turnActive = true;
		this.prefixHash = request.lineagePrefixHash;
		const wasParked = this._state === "parked";
		this.setState("streaming");
		// A resumed conversation starts the stream only once the CLI accepted the resume, so a refusal can be reseeded.
		if (!this.resumePending) this.ensureStarted(stream, output);
		try {
			if (signal?.aborted) {
				// Nothing was sent: parked handlers stay parked for the next turn to resolve.
				this.setState(wasParked ? "parked" : "idle");
				return this.finishAborted(output, stream, false);
			}
			if (request.model.id !== this.currentModel) {
				await this.port.setModel(request.model.id);
				this.currentModel = request.model.id;
			}
			if (request.effort !== undefined && request.effort !== this.currentEffort) {
				await this.port.applyFlagSettings({ effortLevel: request.effort });
				this.currentEffort = request.effort;
			}
			const delivered = await this.deliver(request.input, wasParked, signal);
			if (delivered === "abort") return await this.abortTurn(output, stream, model);
			if (delivered !== "ok") return this.fail(output, stream, model, delivered);
			return await this.pump(output, stream, model, signal);
		} catch (error) {
			return this.fail(output, stream, model, {
				kind: "unknown",
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.turnActive = false;
			if (this.frames.isEnded) void this.close("Claude Code exited");
		}
	}

	/** Hands Relay's tool results and user messages to the CLI. */
	private async deliver(
		input: ClaudePlanTurnInput,
		wasParked: boolean,
		signal: AbortSignal | undefined,
	): Promise<"ok" | "abort" | ClaudePlanError> {
		const user = input.userMessages.length > 0 ? this.userMessage(input.userMessages) : undefined;
		const expected = this._lastTurn?.parked ? this._lastTurn.toolCalls : [];
		if (!wasParked || expected.length === 0) {
			const open = input.openToolCalls ?? [];
			if (open.length > 0) {
				// A resumed transcript waiting on tool results: Relay's results as tool_result blocks, then the user text.
				const blocks: SdkUserContentBlock[] = resultsFor(open, input.toolResults).map(({ toolCallId, result }) =>
					toolResultBlock(toolCallId, result),
				);
				blocks.push(...userContentBlocks(input.userMessages));
				this.sendPrompt(
					{ type: "user", message: { role: "user", content: blocks }, parent_tool_use_id: null },
					input.userMessages,
				);
				return "ok";
			}
			if (!user) {
				return {
					kind: "invalid_request",
					message: "Nothing to send: no new user message and no tool call waiting.",
				};
			}
			this.sendPrompt(user, input.userMessages);
			return "ok";
		}

		// Every call the CLI is waiting on gets a result: Relay's, or an error if Relay produced none for it.
		const results = resultsFor(expected, input.toolResults);
		this.moved = true;
		this.deliveredToolCallIds.push(...input.toolResults.map((result) => result.toolCallId));

		if (!user) {
			this.broker.deliver(results);
			return "ok";
		}
		const delivery = this.options.steerDelivery ?? "user-turn";
		if (delivery === "mid-turn-system" && !hasImages(input.userMessages)) {
			this.sendPrompt({ ...user, priority: "next" }, input.userMessages);
			this.broker.deliver(results);
			return "ok";
		}
		// A real user turn: stop the CLI after this batch (no model call), then send the message as a fresh prompt.
		this.stopAfterBatch = true;
		this.broker.deliver(results);
		for (;;) {
			const next = await this.nextFrame({ signal });
			if (next === "abort") {
				this.stopAfterBatch = false;
				return "abort";
			}
			if (next === "poke") continue;
			if (next === "ended" || next === "timeout") {
				return { kind: "unknown", message: this.exitError ?? "Claude Code exited before taking the new message." };
			}
			const frame = next.value;
			if (frame.type === "result") break;
			if (frame.type === "stream_event") {
				// The hook did not stop the batch: the CLI already started its next request. Deliver the message as a
				// mid-turn steer instead so it is not lost, and pump that request as this turn.
				this.stopAfterBatch = false;
				this.frames.unshift(frame);
				this.sendPrompt({ ...user, priority: "next" }, input.userMessages);
				return "ok";
			}
		}
		this.sendPrompt(user, input.userMessages);
		return "ok";
	}

	private userMessage(messages: readonly UserMessage[]): SdkUserMessage {
		return {
			type: "user",
			message: { role: "user", content: userContentBlocks(messages) },
			parent_tool_use_id: null,
		};
	}

	/** Reads frames until the finish rule holds. */
	private async pump(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		model: Model<any>,
		signal: AbortSignal | undefined,
	): Promise<AssistantMessage | ClaudePlanResumeFailure> {
		let requests = 0;
		let accumulated = ZERO_USAGE();
		let mapper: { events: AsyncQueue<SdkRawStreamEvent>; done: Promise<void>; firstBlock: number } | undefined;
		let mapperError: unknown;
		let lastAssistant: SdkAssistantMessage | undefined;
		let rateLimit: ClaudePlanError | undefined;
		/** Tool calls of requests whose message_stop has arrived. */
		const stopped: ToolCall[] = [];
		const parkedThisTurn: ParkedToolCall[] = [...this.broker.parkedCalls];
		const unsubscribe = this.broker.onPark((call) => {
			parkedThisTurn.push(call);
			this.frames.poke();
		});

		const parkedCallStopped = () =>
			parkedThisTurn.some((call) =>
				stopped.some((toolCall) =>
					call.toolUseId !== undefined
						? toolCall.id === call.toolUseId
						: toolCall.name === call.name && sameInput(toolCall.arguments, call.input),
				),
			);

		const finishRequest = async () => {
			if (!mapper) return;
			const current = mapper;
			mapper = undefined;
			current.events.end();
			await current.done;
			accumulated = addUsage(accumulated, output.usage);
			output.usage = { ...accumulated, cost: { ...accumulated.cost } };
			calculateCost(model, output.usage);
			for (const block of output.content.slice(current.firstBlock)) {
				if (block.type === "toolCall") stopped.push(block);
			}
		};

		try {
			for (;;) {
				if (parkedCallStopped()) {
					return this.finishParked(output, stream, requests);
				}
				const next = await this.nextFrame({ signal });
				if (next === "poke") continue;
				if (next === "abort") {
					await finishRequest().catch(() => undefined);
					return await this.abortTurn(output, stream, model);
				}
				if (next === "ended" || next === "timeout") {
					await finishRequest().catch(() => undefined);
					void this.close("Claude Code exited");
					// A Claude Code too old to start refuses every transcript alike: say so, never reseed.
					if (this.resumePending && requests === 0 && !this.updateRequired()) {
						return {
							resumeFailed: "resume-failed",
							message: this.exitError ?? "Claude Code exited before accepting the resumed transcript.",
						};
					}
					return this.fail(output, stream, model, {
						kind: "unknown",
						message: this.exitError
							? `Claude Code stopped: ${this.exitError}`
							: "Claude Code exited before finishing the turn.",
					});
				}
				const frame = next.value;
				switch (frame.type) {
					case "stream_event": {
						const partial = frame as SdkPartialAssistantMessage;
						if (partial.parent_tool_use_id) break;
						const event = partial.event;
						if (event.type === "message_start") {
							await finishRequest();
							requests++;
							this.resumePending = false;
							this.ensureStarted(stream, output);
							const events = new AsyncQueue<SdkRawStreamEvent>();
							const firstBlock = output.content.length;
							const done = mapAnthropicStreamEvents(events as AsyncIterable<never>, output, stream, model).catch(
								(error: unknown) => {
									mapperError = error;
								},
							);
							mapper = { events, done, firstBlock };
							const responseModel = (event.message as { model?: unknown }).model;
							if (typeof responseModel === "string" && responseModel !== model.id) {
								output.responseModel = responseModel;
							}
						}
						mapper?.events.push(event);
						if (event.type === "message_stop") await finishRequest();
						if (mapperError) throw mapperError;
						break;
					}
					case "assistant": {
						const assistant = frame as SdkAssistantMessage;
						if (!assistant.parent_tool_use_id) lastAssistant = assistant;
						break;
					}
					case "rate_limit_event":
						rateLimit = classifyRateLimitEvent(frame) ?? rateLimit;
						// D-107: the chat's own turns keep the plan meter current.
						reportPlanReading(claudeReadingFromEvent(frame, Date.now()));
						break;
					case "result": {
						await finishRequest();
						if (mapperError) throw mapperError;
						const result = frame as SdkResultMessage;
						const refused =
							this.resumePending && requests === 0 && result.startup_failure_reason !== "cli_version_too_old"
								? resumeRefusal(result)
								: undefined;
						this.resumePending = false;
						if (refused) {
							this.setState("idle");
							this._lastTurn = undefined;
							return refused;
						}
						const error = classifyClaudePlanResult(result, apiErrorFrame(lastAssistant), rateLimit);
						this.setState("idle");
						this._lastTurn = undefined;
						if (error?.kind === "aborted") {
							this.broker.discard("The turn was interrupted.");
							return this.finishAborted(output, stream, true);
						}
						if (error) return this.fail(output, stream, model, error, requests);
						if (output.stopReason === "error") {
							// A stop reason Relay maps to an error (refusal, safety) without a CLI-level error.
							return this.fail(
								output,
								stream,
								model,
								{ kind: "refusal", message: output.stopReasonRaw ?? "Claude declined to respond" },
								requests,
							);
						}
						return this.finishCompleted(output, stream, requests);
					}
					default:
						// system/init|status|…, tool_progress (a parked handler's heartbeat), user echoes: nothing to map.
						break;
				}
			}
		} catch (error) {
			clearAnthropicStreamScratch(output);
			return this.fail(output, stream, model, {
				kind: "unknown",
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			unsubscribe();
		}
	}

	/** Removes tool calls the CLI answered itself (not Relay's tools) and records what was folded. */
	private foldCliInternals(output: AssistantMessage, requests: number): void {
		const cliAnswered: string[] = [];
		output.content = output.content.filter((block) => {
			if (block.type !== "toolCall" || this.hostedToolNames.has(block.name)) return true;
			cliAnswered.push(block.name);
			return false;
		});
		if (requests > 1 || cliAnswered.length > 0) {
			this._foldedRequests += Math.max(0, requests - 1);
			appendAssistantMessageDiagnostic(output, {
				type: "claude_plan_folded_turn",
				timestamp: Date.now(),
				details: { requests, cliAnsweredToolCalls: cliAnswered },
			});
		}
	}

	private record(output: AssistantMessage, parked: boolean): void {
		const toolCalls = output.content
			.filter((block): block is ToolCall => block.type === "toolCall")
			.map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));
		this._lastTurn = {
			timestamp: output.timestamp,
			responseId: output.responseId,
			stopReason: output.stopReason,
			parked,
			toolCalls,
		};
		if (parked)
			this.broker.expect(toolCalls.map((call) => ({ id: call.id, name: call.name, input: call.arguments })));
	}

	private finishParked(output: AssistantMessage, stream: AssistantMessageEventStream, requests: number) {
		this.ensureStarted(stream, output);
		this.foldCliInternals(output, requests);
		if (!output.content.some((block) => block.type === "toolCall")) output.stopReason = "stop";
		else output.stopReason = "toolUse";
		this.setState("parked");
		this.record(output, true);
		this.stamp(output, this.prefixHash);
		stream.push({ type: "done", reason: output.stopReason, message: output });
		stream.end();
		return output;
	}

	private finishCompleted(output: AssistantMessage, stream: AssistantMessageEventStream, requests: number) {
		this.ensureStarted(stream, output);
		this.foldCliInternals(output, requests);
		// The turn ended at `result`: nothing is parked, so there is nothing for Relay to run.
		if (output.stopReason === "toolUse" && !output.content.some((block) => block.type === "toolCall")) {
			output.stopReason = "stop";
		}
		if (output.stopReason === "aborted") output.stopReason = "stop";
		this.record(output, false);
		this.stamp(output, this.prefixHash);
		const reason = output.stopReason as "stop" | "length" | "toolUse";
		stream.push({ type: "done", reason, message: output });
		stream.end();
		return output;
	}

	/** `reachedCli`: the turn reached the CLI and drained, so the transcript holds it and the message is an anchor. */
	private finishAborted(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		reachedCli: boolean,
	): AssistantMessage {
		this.ensureStarted(stream, output);
		clearAnthropicStreamScratch(output);
		output.stopReason = "aborted";
		output.errorMessage = "Request was aborted";
		this.record(output, false);
		if (reachedCli && this._state !== "closed") this.stamp(output, this.prefixHash);
		stream.push({ type: "error", reason: "aborted", error: output });
		stream.end();
		return output;
	}

	private fail(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		model: Model<any>,
		reported: ClaudePlanError,
		requests = 0,
	): AssistantMessage {
		if (reported.kind === "aborted") return this.finishAborted(output, stream, false);
		// The CLI stopped with nothing typed to say (it exited, or a control request failed): what it printed decides.
		const error = reported.kind === "unknown" ? (this.updateRequired() ?? reported) : reported;
		this.ensureStarted(stream, output);
		clearAnthropicStreamScratch(output);
		if (requests > 0) this.foldCliInternals(output, requests);
		const failure = claudePlanErrorToStreamFailure(error);
		const stopReason = "error";
		output.stopReason = stopReason;
		output.errorMessage = formatStreamFailureMessage(failure);
		recordStreamFailure(model, output, failure);
		if (this._state !== "closed") this.record(output, false);
		stream.push({ type: "error", reason: stopReason, error: output });
		stream.end();
		return output;
	}

	/** The version_too_old error when what the CLI printed or exited with says it is too old to run, else undefined. */
	private updateRequired(): ClaudePlanError | undefined {
		return claudeCodeExitError(this.stderrTail.text(), this.exitError);
	}

	/** interrupt(), then drain up to the drain timeout for the turn's `result`; close the process if it never comes. */
	private async abortTurn(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		_model: Model<any>,
	): Promise<AssistantMessage> {
		this.stopAfterBatch = false;
		const drained = await this.interruptAndDrain();
		if (!drained) await this.close("Claude Code did not stop after an interrupt");
		else this.setState("idle");
		return this.finishAborted(output, stream, drained);
	}

	/** Interrupts the running turn and waits for its `result`. Returns false when it did not arrive in time. */
	async interruptAndDrain(): Promise<boolean> {
		if (this._state === "closed") return true;
		const timeoutMs = this.options.drainTimeoutMs ?? CLAUDE_PLAN_DRAIN_TIMEOUT_MS;
		const deadline = Date.now() + timeoutMs;
		try {
			await Promise.race([this.port.interrupt(), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
		} catch {
			// A failed interrupt is handled like a missing result below.
		}
		for (;;) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			const next = await this.nextFrame({ timeoutMs: remaining });
			if (next === "timeout") return false;
			if (next === "poke") continue;
			if (next === "ended" || next === "abort") return next === "ended";
			if (next.value.type === "result") {
				// The CLI synthesized rejections for the parked calls and drops any later resolution (S5).
				this.broker.discard("The turn was interrupted.");
				this._lastTurn = undefined;
				return true;
			}
		}
	}

	/**
	 * Ends the conversation: closes stdin and the query, settles parked handlers, waits briefly for the child to exit,
	 * then kills its process tree. A conversation closed mid-turn is killed before anything else. Idempotent.
	 */
	close(reason = "closed"): Promise<void> {
		if (this.closing) return this.closing;
		// Mid-turn (a handler parked, a request streaming), ending stdin is no stop to Claude Code: it takes a parked call as
		// interrupted and makes one more model request on its own before it exits, a request Relay never asked for (S12,
		// real binary). Kill it first; the transcript keeps the call, and a later resume answers it with Relay's result.
		const midTurn = this._state === "parked" || this._state === "streaming" || this.broker.parkedCount > 0;
		this.setState("closed");
		this.closing = (async () => {
			if (midTurn) this.process?.killTree("SIGKILL");
			try {
				this.port.close();
			} catch {
				// Already closed.
			}
			this.broker.discard(`The Claude Code conversation was closed (${reason}).`);
			const process = this.process;
			if (process && !process.hasExited) {
				const grace = this.options.closeGraceMs ?? 3000;
				await Promise.race([process.exited(), new Promise((resolve) => setTimeout(resolve, grace))]);
			}
			// Kill the whole tree even after a clean exit: nothing the CLI started may outlive it.
			process?.killTree("SIGKILL");
		})();
		return this.closing;
	}

	/** Synchronous best-effort kill (process exit). */
	killNow(): void {
		this._state = "closed";
		this.process?.killTree("SIGKILL");
	}
}
