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
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	appendAssistantMessageDiagnostic,
	calculateCost,
	clearAnthropicStreamScratch,
	type ImageContent,
	type Model,
	mapAnthropicStreamEvents,
	recordStreamFailure,
	StreamFailureError,
	type StreamFailureKind,
	type TextContent,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
	type UserMessage,
} from "@relay/ai";
import {
	type ClaudePlanError,
	type ClaudePlanErrorKind,
	classifyClaudePlanResult,
	classifyRateLimitEvent,
	claudePlanErrorToStopReason,
} from "./errors.js";
import type { ClaudeRuntime, ConversationPort } from "./port.js";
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

/** The neutral text the CLI shows the model after a PostToolBatch stop ("PostToolBatch hook stopped continuation: …"). */
export const STEER_STOP_REASON = "The user sent a new message.";

export interface SdkConversationOptions {
	runtime: ClaudeRuntime;
	/** Relay's session id (each rlm child has its own). */
	sessionId: string;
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
}

export interface ClaudePlanTurnRequest {
	/** Relay's model (catalogue costs, ids, api/provider for the message). */
	model: Model<any>;
	input: ClaudePlanTurnInput;
	stream: AssistantMessageEventStream;
	signal?: AbortSignal;
	effort?: SdkEffortLevel;
}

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
			if (this.items.length > 0) return { value: this.items.shift()! };
			if (this.poked) {
				this.poked = false;
				return "poke";
			}
			if (this.ended) return "ended";
			if (options.signal?.aborted) return "abort";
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

const STREAM_FAILURE_KIND: Record<ClaudePlanErrorKind, StreamFailureKind> = {
	quota: "quota",
	rate_limit: "rate_limit",
	auth: "auth",
	overloaded: "overloaded",
	invalid_request: "invalid_request",
	prompt_too_long: "invalid_request",
	version_too_old: "invalid_request",
	refusal: "refusal",
	aborted: "unknown",
	not_logged_in: "auth",
	unknown: "unknown",
};

/** The StreamFailureError agent-session's retry and quota logic reads (via the provider_stream_failure diagnostic). */
export function claudePlanStreamFailure(error: ClaudePlanError): StreamFailureError {
	const { errorMessage } = claudePlanErrorToStopReason(error);
	return new StreamFailureError(errorMessage, {
		kind: STREAM_FAILURE_KIND[error.kind],
		providerErrorType: `claude_plan_${error.kind}`,
		...(error.status !== undefined ? { status: error.status } : {}),
		...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
	});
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
	private _lastTurn: ClaudePlanTurnRecord | undefined;
	private readonly stateListeners = new Set<(state: SdkConversationState) => void>();
	/** Diagnostics: how many times the CLI's own requests were folded into one Relay turn. */
	private _foldedRequests = 0;
	private _claudeSessionId: string | undefined;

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
		this.hostedToolNames = new Set(options.tools.map((tool) => tool.name));
		const spawnProcess =
			options.spawnClaudeCodeProcess ?? ((spawnOptions) => spawnClaudeProcessGroup(spawnOptions, options.stderr));
		this.port = options.runtime.startConversation({
			model: options.model,
			systemPrompt: options.systemPrompt,
			cwd: options.cwd,
			env: options.env,
			...(options.thinking ? { thinking: options.thinking } : {}),
			...(options.effort ? { effort: options.effort } : {}),
			...(options.stderr ? { stderr: options.stderr } : {}),
			...(options.pathToClaudeCodeExecutable
				? { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable }
				: {}),
			tools: buildRelayToolServer(options.tools, this.broker, { timeoutMs: options.toolTimeoutMs }),
			allowedTools: relayToolPermissionRules(options.tools),
			// TODO(S9): persist the transcript (persistSession: true, fixed sessionId) once lineage can resume it.
			persistSession: false,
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
		}
		this.frames.end();
		if (!this.turnActive) void this.close("Claude Code exited");
	}

	/**
	 * Runs one Relay turn. Owns the stream's lifecycle: pushes start, the content events, then done or error, and ends
	 * the stream. Never throws for model, CLI or abort failures; those become an error/aborted AssistantMessage.
	 */
	async runTurn(request: ClaudePlanTurnRequest): Promise<AssistantMessage> {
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
		const wasParked = this._state === "parked";
		this.setState("streaming");
		stream.push({ type: "start", partial: output });
		try {
			if (signal?.aborted) {
				// Nothing was sent: parked handlers stay parked for the next turn to resolve.
				this.setState(wasParked ? "parked" : "idle");
				return this.finishAborted(output, stream);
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
			if (!user) {
				return {
					kind: "invalid_request",
					message: "Nothing to send: no new user message and no tool call waiting.",
				};
			}
			this.port.send(user);
			return "ok";
		}

		// Every call the CLI is waiting on gets a result: Relay's, or an error if Relay produced none for it.
		const byId = new Map(input.toolResults.map((result) => [result.toolCallId, result]));
		const results = expected.map((call) => {
			const relayResult = byId.get(call.id);
			return {
				toolCallId: call.id,
				result: relayResult
					? toolResultToMcp(relayResult)
					: errorResult(`Relay did not run tool call ${call.id} (${call.name}).`),
			};
		});

		if (!user) {
			this.broker.deliver(results);
			return "ok";
		}
		const delivery = this.options.steerDelivery ?? "user-turn";
		if (delivery === "mid-turn-system" && !hasImages(input.userMessages)) {
			this.port.send({ ...user, priority: "next" });
			this.broker.deliver(results);
			return "ok";
		}
		// A real user turn: stop the CLI after this batch (no model call), then send the message as a fresh prompt.
		this.stopAfterBatch = true;
		this.broker.deliver(results);
		for (;;) {
			const next = await this.frames.next({ signal });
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
				this.port.send({ ...user, priority: "next" });
				return "ok";
			}
		}
		this.port.send(user);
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
	): Promise<AssistantMessage> {
		let requests = 0;
		let accumulated = ZERO_USAGE();
		let mapper: { events: AsyncQueue<SdkRawStreamEvent>; done: Promise<void>; firstBlock: number } | undefined;
		let mapperError: unknown;
		let lastAssistant: SdkAssistantMessage | undefined;
		let rateLimit: ClaudePlanError | undefined;
		/** Tool calls of requests whose message_stop has arrived. */
		const stopped: ToolCall[] = [];
		const parkedThisTurn: ParkedToolCall[] = [];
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
				const next = await this.frames.next({ signal });
				if (next === "poke") continue;
				if (next === "abort") {
					await finishRequest().catch(() => undefined);
					return await this.abortTurn(output, stream, model);
				}
				if (next === "ended" || next === "timeout") {
					await finishRequest().catch(() => undefined);
					void this.close("Claude Code exited");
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
						break;
					case "result": {
						await finishRequest();
						if (mapperError) throw mapperError;
						const result = frame as SdkResultMessage;
						let error = classifyClaudePlanResult(result, lastAssistant?.error ? lastAssistant : undefined);
						if (error && rateLimit && (error.kind === "rate_limit" || error.kind === "quota")) {
							error = { ...rateLimit, message: error.message, status: error.status ?? rateLimit.status };
						}
						this.setState("idle");
						this._lastTurn = undefined;
						if (error?.kind === "aborted") {
							this.broker.discard("The turn was interrupted.");
							return this.finishAborted(output, stream);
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
		this.foldCliInternals(output, requests);
		if (!output.content.some((block) => block.type === "toolCall")) output.stopReason = "stop";
		else output.stopReason = "toolUse";
		this.setState("parked");
		this.record(output, true);
		stream.push({ type: "done", reason: output.stopReason, message: output });
		stream.end();
		return output;
	}

	private finishCompleted(output: AssistantMessage, stream: AssistantMessageEventStream, requests: number) {
		this.foldCliInternals(output, requests);
		// The turn ended at `result`: nothing is parked, so there is nothing for Relay to run.
		if (output.stopReason === "toolUse" && !output.content.some((block) => block.type === "toolCall")) {
			output.stopReason = "stop";
		}
		if (output.stopReason === "aborted") output.stopReason = "stop";
		this.record(output, false);
		const reason = output.stopReason as "stop" | "length" | "toolUse";
		stream.push({ type: "done", reason, message: output });
		stream.end();
		return output;
	}

	private finishAborted(output: AssistantMessage, stream: AssistantMessageEventStream): AssistantMessage {
		clearAnthropicStreamScratch(output);
		output.stopReason = "aborted";
		output.errorMessage = "Request was aborted";
		this.record(output, false);
		stream.push({ type: "error", reason: "aborted", error: output });
		stream.end();
		return output;
	}

	private fail(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		model: Model<any>,
		error: ClaudePlanError,
		requests = 0,
	): AssistantMessage {
		if (error.kind === "aborted") return this.finishAborted(output, stream);
		clearAnthropicStreamScratch(output);
		if (requests > 0) this.foldCliInternals(output, requests);
		const { stopReason, errorMessage } = claudePlanErrorToStopReason(error);
		output.stopReason = stopReason;
		output.errorMessage = errorMessage;
		recordStreamFailure(model, output, claudePlanStreamFailure(error));
		if (this._state !== "closed") this.record(output, false);
		stream.push({ type: "error", reason: stopReason, error: output });
		stream.end();
		return output;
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
		return this.finishAborted(output, stream);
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
			const next = await this.frames.next({ timeoutMs: remaining });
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
	 * then kills its process tree. Idempotent.
	 */
	close(reason = "closed"): Promise<void> {
		if (this.closing) return this.closing;
		this.setState("closed");
		this.closing = (async () => {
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
