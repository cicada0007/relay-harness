/**
 * Mode (a) of the feature suites: an in-process stand-in for Claude Code 2.1.286 behind Relay's ClaudeRuntime port.
 *
 * Unlike the scripted FakeConversationPort, it runs Claude Code's own agent loop against the same loopback mock
 * Messages API the real binary uses in mode (b), so one scenario (the mock's scripted replies plus what Relay does)
 * drives both modes. Everything it does is what docs/claude-plan-spike.md recorded from the real binary:
 *
 * - One `stream_event` per raw Messages API event, one `assistant` frame per content block just before its
 *   content_block_stop, `system/init` once per turn, a `user` frame for each tool_result batch, `result` at the end.
 * - A hosted tool's handler is invoked right after its `assistant` frame (before message_stop); calls run one at a
 *   time in model order; a tool it does not host is answered by itself ("No such tool available") and the loop
 *   continues in the same turn.
 * - PostToolBatch hooks run once the batch's results are in; `{continue:false}` ends the turn ("hook_stopped") and the
 *   next prompt is merged into the tool_result message with "PostToolBatch hook stopped continuation: <reason>".
 * - A message sent with priority 'next' while a turn runs reaches the next request as a role "system" message.
 * - Interrupt while streaming keeps the partial text ("[Request interrupted by user]", aborted_streaming); while parked
 *   it synthesizes rejections ("[Request interrupted by user for tool use]", aborted_tools) and drops any later
 *   resolution of the parked handlers.
 * - API errors become a synthetic error `assistant` frame plus `result` (subtype success, is_error true) with the
 *   spike's wording, are kept out of later requests, and are never retried for a 4xx. A 429 carrying
 *   `anthropic-ratelimit-unified-status: rejected` is the plan's usage limit: a rejected `rate_limit_event` first.
 * - Transcripts persist as `<CLAUDE_CONFIG_DIR>/projects/<cwd slug>/<session>.jsonl` (one entry per block, chained by
 *   parentUuid), so Relay's hasTranscript check and resume (resumeSessionAt, resumeDropsTurn with its refusal, the
 *   dangling tool_use synthesis) work across emulated processes, and kill() leaves exactly what was written.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
	ClaudeRuntime,
	ConversationOptions,
	ConversationPort,
	EffortLevel,
	McpCallToolResult,
	OneShotOptions,
	SdkAssistantContentBlock,
	SdkAssistantMessageError,
	SdkMessage,
	SdkRawStreamEvent,
	SdkResultMessage,
	SdkUserContentBlock,
	SdkUserMessage,
} from "../../../src/core/claude-plan/port.js";
import { claudeConfigDir } from "../../../src/core/claude-plan/transcripts.js";

export const EMULATED_CLAUDE_CODE_VERSION = "2.1.286";

/** How long the emulated CLI takes to act on stdin closing (it reacts to a kill at once). */
const EOF_REACTION_MS = 100;

const INTERRUPTED_TOOL_REJECTION =
	"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const DANGLING_TOOL_RESULT =
	"The tool call was interrupted before a result was received. It may or may not have completed on the server — verify before assuming it succeeded, and retry if needed.";

type ApiContent = Array<Record<string, unknown>>;

interface TranscriptEntry {
	type: "user" | "assistant" | "system";
	uuid: string;
	parentUuid: string | null;
	sessionId: string;
	message: { role: "user" | "assistant" | "system"; content: ApiContent; id?: string; model?: string };
	/** A prompt the client sent (resumeDropsTurn names these), as opposed to a tool_result the CLI wrote. */
	clientPrompt?: boolean;
	isApiErrorMessage?: boolean;
}

function cwdSlug(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

class Transcript {
	readonly entries: TranscriptEntry[] = [];
	readonly file: string;

	constructor(
		configDir: string,
		cwd: string,
		readonly sessionId: string,
		private readonly persist: boolean,
	) {
		const dir = join(configDir, "projects", cwdSlug(cwd));
		this.file = join(dir, `${sessionId}.jsonl`);
		if (persist) mkdirSync(dir, { recursive: true });
	}

	static load(configDir: string, cwd: string, sessionId: string): Transcript | undefined {
		const transcript = new Transcript(configDir, cwd, sessionId, true);
		if (!existsSync(transcript.file)) return undefined;
		for (const line of readFileSync(transcript.file, "utf8").split("\n")) {
			if (line.trim()) transcript.entries.push(JSON.parse(line) as TranscriptEntry);
		}
		return transcript;
	}

	get(uuid: string): TranscriptEntry | undefined {
		return this.entries.find((entry) => entry.uuid === uuid);
	}

	append(entry: Omit<TranscriptEntry, "sessionId">): TranscriptEntry {
		const full: TranscriptEntry = { ...entry, sessionId: this.sessionId };
		this.entries.push(full);
		if (this.persist) appendFileSync(this.file, `${JSON.stringify(full)}\n`);
		return full;
	}

	/** The chain from the root to `leaf`. */
	chain(leaf: string | null): TranscriptEntry[] {
		const out: TranscriptEntry[] = [];
		let cursor = leaf ? this.get(leaf) : undefined;
		while (cursor) {
			out.unshift(cursor);
			cursor = cursor.parentUuid ? this.get(cursor.parentUuid) : undefined;
		}
		return out;
	}
}

/** The Messages API `messages` for a chain: API errors left out, one assistant message per response, users merged. */
function apiMessages(chain: readonly TranscriptEntry[]): Array<{ role: string; content: ApiContent }> {
	const out: Array<{ role: string; content: ApiContent; id?: string }> = [];
	for (const entry of chain) {
		if (entry.isApiErrorMessage) continue;
		const last = out.at(-1);
		if (entry.type === "assistant") {
			if (last?.role === "assistant" && last.id !== undefined && last.id === entry.message.id) {
				last.content.push(...entry.message.content);
			} else {
				out.push({ role: "assistant", content: [...entry.message.content], id: entry.message.id });
			}
		} else if (entry.type === "user" && last?.role === "user") {
			last.content.push(...entry.message.content);
		} else {
			out.push({ role: entry.message.role, content: [...entry.message.content] });
		}
	}
	return out.map(({ role, content }) => ({ role, content }));
}

function userContent(content: string | SdkUserContentBlock[]): ApiContent {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map((block) => ({ ...block }) as Record<string, unknown>);
}

function mcpToBlocks(result: McpCallToolResult): ApiContent {
	return result.content.map((block) =>
		block.type === "image"
			? { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } }
			: { type: "text", text: block.text ?? "" },
	);
}

/** Server-sent events, parsed as they arrive. */
async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SdkRawStreamEvent> {
	const decoder = new TextDecoder();
	const reader = body.getReader();
	let buffer = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let index = buffer.indexOf("\n\n");
		while (index >= 0) {
			const frame = buffer.slice(0, index);
			buffer = buffer.slice(index + 2);
			const data = frame
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => line.slice(6))
				.join("\n");
			if (data) yield JSON.parse(data) as SdkRawStreamEvent;
			index = buffer.indexOf("\n\n");
		}
	}
}

/** What the spike recorded for each API failure (docs/claude-plan-spike.md, "Errors"). */
function describeApiError(
	status: number,
	bodyText: string,
	baseUrl: string,
): { error: SdkAssistantMessageError; text: string; terminal: "api_error" | "prompt_too_long" } {
	let message = bodyText;
	try {
		message = (JSON.parse(bodyText) as { error?: { message?: string } }).error?.message ?? bodyText;
	} catch {
		// Not JSON: the raw text.
	}
	if (status === 400 && /prompt is too long/i.test(message)) {
		return { error: "invalid_request", text: "Prompt is too long", terminal: "prompt_too_long" };
	}
	if (status === 401) {
		return { error: "authentication_failed", text: "Invalid API key · Fix external API key", terminal: "api_error" };
	}
	if (status === 429) {
		return { error: "rate_limit", text: `API Error: Request rejected (429) · ${message}`, terminal: "api_error" };
	}
	if (status === 529) {
		return {
			error: "server_error",
			text: `API Error: 529 Overloaded. This is a server-side issue, usually temporary — check your inference gateway (${new URL(baseUrl).host}).`,
			terminal: "api_error",
		};
	}
	if (status >= 500) return { error: "server_error", text: `API Error: ${status} ${message}`, terminal: "api_error" };
	return { error: "unknown", text: `API Error: ${status} ${message}`, terminal: "api_error" };
}

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

type BlockListener = (block: Record<string, unknown>, messageId: string, uuid: string) => void;

interface EmulatorConfig {
	/** The loopback mock Messages API. */
	baseUrl: string;
	apiKey: string;
	/** Retries of retryable statuses (429 without a usage limit, 5xx); from CLAUDE_CODE_MAX_RETRIES when set. */
	defaultMaxRetries: number;
}

interface TurnUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

class ProcessKilled extends Error {
	constructor() {
		super("Claude Code process terminated by signal SIGKILL");
		this.name = "ProcessKilled";
	}
}

/** Runs requests and the tool loop; shared by the live conversation and the one-shot query. */
class EmulatedProcess {
	private readonly out: SdkMessage[] = [];
	private outWaiter: (() => void) | undefined;
	private ended = false;
	private killed = false;
	private failure: Error | undefined;
	private requestAbort: AbortController | undefined;
	interruptRequested = false;
	private interruptWaiters: Array<() => void> = [];
	private model: string;
	private effort: EffortLevel | undefined;
	private readonly cumulative = new Map<string, TurnUsage>();
	readonly sessionId: string;

	constructor(
		readonly config: EmulatorConfig,
		readonly options: ConversationOptions | OneShotOptions,
		sessionId: string,
	) {
		this.model = options.model;
		this.effort = options.effort;
		this.sessionId = sessionId;
	}

	setModel(model: string | undefined): void {
		if (model) this.model = model;
	}

	setEffort(effort: EffortLevel | undefined): void {
		if (effort) this.effort = effort;
	}

	/** Killed or terminated: the child is gone. */
	get isKilled(): boolean {
		return this.killed;
	}

	emit(message: SdkMessage): void {
		if (this.ended) return;
		this.out.push(message);
		const waiter = this.outWaiter;
		this.outWaiter = undefined;
		waiter?.();
	}

	/** Called once when the process has ended (the child's exit). */
	onEnd: (() => void) | undefined;

	end(failure?: Error): void {
		if (this.ended) return;
		this.failure = failure;
		this.ended = true;
		this.onEnd?.();
		const waiter = this.outWaiter;
		this.outWaiter = undefined;
		waiter?.();
	}

	/** kill -9: everything stops, and the message stream fails as the SDK's does when its child dies. */
	kill(): void {
		this.stop();
		this.end(new ProcessKilled());
	}

	/**
	 * Query.close(): the SDK closes the MCP transports and terminates the child, so nothing more is sent, and a tool
	 * result that arrives afterwards reaches no one.
	 */
	terminate(): void {
		this.stop();
		this.end();
	}

	private stop(): void {
		this.killed = true;
		this.requestAbort?.abort();
		this.wakeInterrupt();
	}

	interrupt(): void {
		this.interruptRequested = true;
		this.requestAbort?.abort();
		this.wakeInterrupt();
	}

	private wakeInterrupt(): void {
		const waiters = this.interruptWaiters;
		this.interruptWaiters = [];
		for (const waiter of waiters) waiter();
	}

	/** Resolves when an interrupt (or kill) arrives. */
	onInterrupt(): Promise<void> {
		if (this.interruptRequested || this.killed) return Promise.resolve();
		return new Promise((resolve) => this.interruptWaiters.push(resolve));
	}

	readonly messages: AsyncIterable<SdkMessage> = {
		[Symbol.asyncIterator]: () => ({
			next: async (): Promise<IteratorResult<SdkMessage>> => {
				for (;;) {
					if (this.killed && this.failure) throw this.failure;
					const next = this.out.shift();
					if (next) return { value: next, done: false };
					if (this.ended) {
						if (this.failure) throw this.failure;
						return { value: undefined, done: true };
					}
					await new Promise<void>((resolve) => {
						this.outWaiter = resolve;
					});
				}
			},
		}),
	};

	init(tools: string[]): void {
		this.emit({
			type: "system",
			subtype: "init",
			apiKeySource: "ANTHROPIC_API_KEY",
			claude_code_version: EMULATED_CLAUDE_CODE_VERSION,
			cwd: this.options.cwd,
			tools,
			mcp_servers: tools.length > 0 ? [{ name: "relay", status: "connected" }] : [],
			model: this.model,
			permissionMode: "dontAsk",
			uuid: randomUUID(),
			session_id: this.sessionId,
		});
	}

	private maxRetries(): number {
		const fromEnv = Number(this.options.env.CLAUDE_CODE_MAX_RETRIES);
		return Number.isFinite(fromEnv) && this.options.env.CLAUDE_CODE_MAX_RETRIES !== undefined
			? fromEnv
			: this.config.defaultMaxRetries;
	}

	/**
	 * One model request. Streams its frames; `onBlock` is called with each finished content block right after its
	 * `assistant` frame. Returns the response, or the failure as the spike recorded it.
	 */
	async request(
		messages: Array<{ role: string; content: ApiContent }>,
		tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>,
		onBlock: BlockListener,
	): Promise<
		| { kind: "ok"; messageId: string; stopReason: string | null; usage: TurnUsage; blocks: ApiContent }
		| {
				kind: "interrupted";
				messageId: string | undefined;
				blocks: ApiContent;
				partial: ApiContent;
				usage: TurnUsage;
		  }
		| {
				kind: "api_error";
				status: number;
				error: SdkAssistantMessageError;
				text: string;
				terminal: "api_error" | "prompt_too_long";
				rateLimit?: { resetsAt?: number; rateLimitType?: string };
		  }
	> {
		const options = this.options;
		const system = [
			{
				type: "text",
				text: `x-anthropic-billing-header: cc_version=${EMULATED_CLAUDE_CODE_VERSION}.emu; cc_entrypoint=sdk-ts;`,
			},
			{ type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
			...(Array.isArray(options.systemPrompt) ? options.systemPrompt : [options.systemPrompt])
				.filter((text) => text)
				.map((text) => ({ type: "text", text })),
		];
		const body: Record<string, unknown> = {
			model: this.model,
			max_tokens: Number(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? 32000),
			stream: true,
			system,
			messages,
			tools,
			...(options.thinking && options.thinking.type !== "disabled" ? { thinking: options.thinking } : {}),
			...(this.effort ? { output_config: { effort: this.effort } } : {}),
		};
		const retries = this.maxRetries();
		for (let attempt = 0; ; attempt++) {
			if (this.killed) throw new ProcessKilled();
			this.requestAbort = new AbortController();
			let response: Response;
			try {
				response = await fetch(`${this.config.baseUrl}/v1/messages?beta=true`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-api-key": this.config.apiKey,
						"anthropic-version": "2023-06-01",
						"x-app": "cli",
						"user-agent": `claude-cli/${EMULATED_CLAUDE_CODE_VERSION} (emulated, relay feature suites)`,
					},
					body: JSON.stringify(body),
					signal: this.requestAbort.signal,
				});
			} catch (error) {
				if (this.killed) throw new ProcessKilled();
				if (this.interruptRequested)
					return { kind: "interrupted", messageId: undefined, blocks: [], partial: [], usage: zero() };
				throw error;
			}
			if (!response.ok) {
				const text = await response.text();
				const unified = response.headers.get("anthropic-ratelimit-unified-status");
				if (response.status === 429 && unified === "rejected") {
					const reset = Number(response.headers.get("anthropic-ratelimit-unified-reset"));
					return {
						kind: "api_error",
						status: 429,
						error: "rate_limit",
						text: `You've hit your limit · resets ${new Date(reset * 1000).toISOString()}`,
						terminal: "api_error",
						rateLimit: {
							...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
							rateLimitType:
								response.headers.get("anthropic-ratelimit-unified-representative-claim") ?? "five_hour",
						},
					};
				}
				const retryable = response.status === 429 || response.status >= 500;
				if (retryable && attempt < retries) continue;
				return {
					kind: "api_error",
					status: response.status,
					...describeApiError(response.status, text, this.config.baseUrl),
				};
			}
			return this.consume(response, onBlock);
		}
	}

	private async consume(
		response: Response,
		onBlock: BlockListener,
	): Promise<
		| { kind: "ok"; messageId: string; stopReason: string | null; usage: TurnUsage; blocks: ApiContent }
		| {
				kind: "interrupted";
				messageId: string | undefined;
				blocks: ApiContent;
				partial: ApiContent;
				usage: TurnUsage;
		  }
	> {
		const usage = zero();
		const blocks: ApiContent = [];
		const open = new Map<number, Record<string, unknown> & { partialJson?: string }>();
		let messageId: string | undefined;
		let messageModel = this.model;
		let stopReason: string | null = null;
		const partialOf = () =>
			[...open.values()]
				.filter((block) => block.type === "text" && typeof block.text === "string" && block.text)
				.map((block) => ({ type: "text", text: block.text }));
		try {
			for await (const event of readSse(response.body!)) {
				switch (event.type) {
					case "message_start": {
						messageId = event.message.id;
						messageModel = event.message.model;
						usage.input += event.message.usage.input_tokens ?? 0;
						usage.cacheRead += event.message.usage.cache_read_input_tokens ?? 0;
						usage.cacheWrite += event.message.usage.cache_creation_input_tokens ?? 0;
						break;
					}
					case "content_block_start":
						open.set(event.index, { ...(event.content_block as Record<string, unknown>) });
						break;
					case "content_block_delta": {
						const block = open.get(event.index);
						const delta = event.delta as Record<string, unknown>;
						if (!block) break;
						if (delta.type === "text_delta") block.text = `${String(block.text ?? "")}${String(delta.text)}`;
						if (delta.type === "thinking_delta")
							block.thinking = `${String(block.thinking ?? "")}${String(delta.thinking)}`;
						if (delta.type === "signature_delta") block.signature = delta.signature;
						if (delta.type === "input_json_delta")
							block.partialJson = `${block.partialJson ?? ""}${String(delta.partial_json)}`;
						break;
					}
					case "content_block_stop": {
						const block = open.get(event.index);
						open.delete(event.index);
						if (block) {
							const { partialJson, ...done } = block;
							if (done.type === "tool_use") done.input = partialJson ? JSON.parse(partialJson) : {};
							blocks.push(done);
							// The frame's uuid is the transcript entry's: Relay resumes at it (resumeSessionAt).
							const uuid = randomUUID();
							this.emit({
								type: "assistant",
								message: {
									id: messageId ?? "msg_unknown",
									type: "message",
									role: "assistant",
									model: messageModel,
									content: [done as SdkAssistantContentBlock],
									stop_reason: null,
									stop_sequence: null,
									usage: { input_tokens: usage.input, output_tokens: usage.output },
								},
								parent_tool_use_id: null,
								uuid,
								session_id: this.sessionId,
							});
							onBlock(done, messageId ?? "msg_unknown", uuid);
						}
						break;
					}
					case "message_delta":
						stopReason = event.delta.stop_reason;
						usage.output += event.usage.output_tokens ?? 0;
						break;
					default:
						break;
				}
				this.emit({
					type: "stream_event",
					event,
					parent_tool_use_id: null,
					uuid: randomUUID(),
					session_id: this.sessionId,
				});
			}
		} catch (error) {
			if (this.killed) throw new ProcessKilled();
			if (this.interruptRequested) return { kind: "interrupted", messageId, blocks, partial: partialOf(), usage };
			throw error;
		}
		if (this.interruptRequested) return { kind: "interrupted", messageId, blocks, partial: partialOf(), usage };
		this.addCumulative(usage);
		return { kind: "ok", messageId: messageId ?? "msg_unknown", stopReason, usage, blocks };
	}

	private addCumulative(usage: TurnUsage): void {
		const current = this.cumulative.get(this.model) ?? zero();
		current.input += usage.input;
		current.output += usage.output;
		current.cacheRead += usage.cacheRead;
		current.cacheWrite += usage.cacheWrite;
		this.cumulative.set(this.model, current);
	}

	/** Called just before a turn's `result` goes out, so input sent in reaction to it starts the next turn. */
	beforeResult: (() => void) | undefined;

	result(
		fields: Partial<SdkResultMessage> & Pick<SdkResultMessage, "subtype" | "is_error">,
		turn: { usage: TurnUsage; requests: number },
	): void {
		this.beforeResult?.();
		const modelUsage: SdkResultMessage["modelUsage"] = {};
		for (const [model, usage] of this.cumulative) {
			modelUsage[model] = {
				inputTokens: usage.input,
				outputTokens: usage.output,
				cacheReadInputTokens: usage.cacheRead,
				cacheCreationInputTokens: usage.cacheWrite,
				webSearchRequests: 0,
				costUSD: 0,
				contextWindow: 1_000_000,
				maxOutputTokens: 32_000,
			};
		}
		this.emit({
			type: "result",
			num_turns: turn.requests,
			duration_ms: 1,
			duration_api_ms: 1,
			stop_reason: null,
			total_cost_usd: 0,
			usage: {
				input_tokens: turn.usage.input,
				output_tokens: turn.usage.output,
				cache_read_input_tokens: turn.usage.cacheRead,
				cache_creation_input_tokens: turn.usage.cacheWrite,
			},
			modelUsage,
			terminal_reason: "completed",
			uuid: randomUUID(),
			session_id: this.sessionId,
			...fields,
		});
	}
}

function zero(): TurnUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTo(total: TurnUsage, usage: TurnUsage): void {
	total.input += usage.input;
	total.output += usage.output;
	total.cacheRead += usage.cacheRead;
	total.cacheWrite += usage.cacheWrite;
}

/** One streaming-input query: Claude Code's turn loop over a persisted transcript. */
export class EmulatedConversation implements ConversationPort {
	private readonly process: EmulatedProcess;
	private readonly inbox: SdkUserMessage[] = [];
	private inboxWaiter: (() => void) | undefined;
	private readonly midTurn: SdkUserMessage[] = [];
	private _closed = false;
	/** Resolves when stdin closes (Query.close()): a parked batch is then taken as interrupted, and the turn goes on. */
	private readonly inputClosed = deferredSignal();
	private transcript: Transcript;
	private leaf: string | null = null;
	private turnRunning = false;
	/** Set by a PostToolBatch stop: the next prompt is followed by this line, as a system message. */
	private hookStopText: string | undefined;
	private resumeCheck: { dropsTurn?: string; refusal?: string } | undefined;
	readonly models: Array<string | undefined> = [];
	readonly flagSettings: Array<{ effortLevel?: EffortLevel; [key: string]: unknown }> = [];
	interrupts = 0;
	/** Hosted handler calls, in invocation order. */
	readonly toolCalls: Array<{ name: string; toolUseId: string; settled: boolean }> = [];

	constructor(
		config: EmulatorConfig,
		readonly options: ConversationOptions,
	) {
		const sessionId = options.resume ?? options.sessionId ?? randomUUID();
		this.process = new EmulatedProcess(config, options, sessionId);
		this.process.beforeResult = () => {
			this.turnRunning = false;
			this.process.interruptRequested = false;
		};
		const configDir = claudeConfigDir(options.env);
		const persist = options.persistSession ?? true;
		if (options.resume) {
			const loaded = Transcript.load(configDir, options.cwd, options.resume);
			if (!loaded) {
				this.transcript = new Transcript(configDir, options.cwd, sessionId, persist);
				this.resumeCheck = { refusal: `No conversation found with session ID: ${options.resume}` };
			} else {
				this.transcript = loaded;
				this.leaf = options.resumeSessionAt ?? loaded.entries.at(-1)?.uuid ?? null;
				if (options.resumeSessionAt && !loaded.get(options.resumeSessionAt)) {
					this.resumeCheck = { refusal: `No message found with message.uuid of: ${options.resumeSessionAt}` };
				} else if (options.resumeDropsTurn) {
					this.resumeCheck = { dropsTurn: options.resumeDropsTurn };
				}
			}
		} else {
			this.transcript = new Transcript(configDir, options.cwd, sessionId, persist);
		}
		// A stand-in child through Relay's own spawner (process-tree.ts), so Relay tracks, signals and kills a real
		// process group as it does the binary's: when the stand-in dies (kill -9, Relay's tree kill), so does this one.
		const child = options.spawnClaudeCodeProcess?.({
			command: globalThis.process.execPath,
			args: ["-e", "setInterval(() => {}, 1 << 30)"],
			cwd: options.cwd,
			env: { PATH: options.env.PATH ?? "" },
			signal: new AbortController().signal,
		});
		child?.once("exit", () => this.kill());
		this.process.onEnd = () => {
			if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		};
		void this.loop();
	}

	get messages(): AsyncIterable<SdkMessage> {
		return this.process.messages;
	}

	get closed(): boolean {
		return this._closed;
	}

	get sessionId(): string {
		return this.process.sessionId;
	}

	send(message: SdkUserMessage): void {
		if (this._closed) throw new Error("Claude conversation input is closed");
		if (this.turnRunning && message.priority === "next") {
			// A message that arrives while the turn runs (handlers parked) reaches the next request as the CLI's system
			// block. Relay's default steer waits for the hook stop instead, so the turn is over before it sends.
			this.midTurn.push(message);
			return;
		}
		this.inbox.push(message);
		const waiter = this.inboxWaiter;
		this.inboxWaiter = undefined;
		waiter?.();
	}

	async interrupt(): Promise<void> {
		this.interrupts++;
		if (this.turnRunning) this.process.interrupt();
	}

	async setModel(model: string | undefined): Promise<void> {
		this.models.push(model);
		this.process.setModel(model);
	}

	async applyFlagSettings(settings: { effortLevel?: EffortLevel; [key: string]: unknown }): Promise<void> {
		this.flagSettings.push(settings);
		this.process.setEffort(settings.effortLevel);
	}

	/**
	 * Query.close(): stdin ends and the SDK's MCP transport closes. As the real binary does (S12, real mode), a call
	 * still parked is then taken as interrupted ("The tool call was interrupted before a result was received…") and
	 * the turn goes on to its next model request before the process exits; an idle process exits at once.
	 */
	close(): void {
		if (this._closed) return;
		this._closed = true;
		// Claude Code takes a moment to act on the end of its input; a SIGKILL Relay sends first (process-tree.ts) is
		// immediate for the real binary, and reaches this stand-in's exit handler well within it.
		setTimeout(() => this.inputClosed.resolve(), EOF_REACTION_MS);
		if (!this.turnRunning) this.process.terminate();
		const waiter = this.inboxWaiter;
		this.inboxWaiter = undefined;
		waiter?.();
	}

	/** kill -9: the process is gone at once; the transcript keeps exactly what was written. */
	kill(): void {
		this._closed = true;
		this.process.kill();
		const waiter = this.inboxWaiter;
		this.inboxWaiter = undefined;
		waiter?.();
	}

	private async nextInput(): Promise<SdkUserMessage | undefined> {
		for (;;) {
			if (this._closed) return undefined;
			const next = this.inbox.shift();
			if (next) return next;
			await new Promise<void>((resolve) => {
				this.inboxWaiter = resolve;
			});
		}
	}

	/**
	 * The real binary keeps each image an MCP tool returns as a file under its config dir and adds a line naming it
	 * after the image (S12, real mode).
	 */
	private withImageSources(blocks: ApiContent): ApiContent {
		const out: ApiContent = [];
		for (const block of blocks) {
			out.push(block);
			if (block.type !== "image") continue;
			const source = block.source as { data?: string; media_type?: string } | undefined;
			const dir = join(dirname(this.transcript.file), this.transcript.sessionId, "tool-results");
			const file = join(dir, `mcp-relay-blob-${Date.now()}-${randomUUID().slice(0, 6)}.png`);
			mkdirSync(dir, { recursive: true });
			writeFileSync(file, Buffer.from(source?.data ?? "", "base64"));
			out.push({ type: "text", text: `[Image: source: ${file}]` });
		}
		return out;
	}

	private hostedTools(): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
		return (this.options.tools?.tools ?? []).map((tool) => ({
			name: tool.name,
			description: tool.description,
			input_schema: tool.inputSchema,
		}));
	}

	private append(entry: Omit<TranscriptEntry, "sessionId" | "parentUuid">): TranscriptEntry {
		const written = this.transcript.append({ ...entry, parentUuid: this.leaf });
		this.leaf = written.uuid;
		return written;
	}

	private async loop(): Promise<void> {
		try {
			for (;;) {
				const input = await this.nextInput();
				if (!input) {
					this.process.terminate();
					return;
				}
				this.turnRunning = true;
				try {
					await this.turn(input);
				} finally {
					this.turnRunning = false;
					this.process.interruptRequested = false;
				}
			}
		} catch (error) {
			if (!this.process.isKilled) this.process.end(error instanceof Error ? error : new Error(String(error)));
		}
	}

	/** Whether resumeDropsTurn's discarded range is exactly the named turn (else the CLI refuses with zero requests). */
	private dropsTurnRefusal(dropsTurn: string): string | undefined {
		const fileLeaf = this.transcript.entries.at(-1)?.uuid ?? null;
		const full = this.transcript.chain(fileLeaf);
		const forkIndex = full.findIndex((entry) => entry.uuid === this.leaf);
		const discarded = forkIndex >= 0 ? full.slice(forkIndex + 1) : [];
		const first = discarded[0];
		const others = discarded.slice(1).filter((entry) => entry.clientPrompt);
		if (first?.uuid === dropsTurn && first.clientPrompt && others.length === 0) return undefined;
		return `Resume rejected by --resume-drops-turn: the discarded range does not match turn ${dropsTurn}`;
	}

	private async turn(input: SdkUserMessage): Promise<void> {
		const process = this.process;
		const turnUsage = zero();
		let requests = 0;
		if (this.resumeCheck) {
			const check = this.resumeCheck;
			this.resumeCheck = undefined;
			const refusal = check.refusal ?? (check.dropsTurn ? this.dropsTurnRefusal(check.dropsTurn) : undefined);
			if (refusal) {
				process.result(
					{ subtype: "error_during_execution", is_error: true, errors: [refusal] },
					{ usage: turnUsage, requests },
				);
				return;
			}
		}
		process.init(this.hostedTools().map((tool) => tool.name));

		// The prompt: a dangling tool_use at the leaf without a result in this message gets the synthesized error first;
		// a PostToolBatch stop adds its line as a system message after it.
		const content = userContent(input.message.content);
		const leafEntry = this.leaf ? this.transcript.get(this.leaf) : undefined;
		if (leafEntry?.type === "assistant") {
			const chain = this.transcript.chain(this.leaf);
			const lastResponse = chain.filter(
				(entry) => entry.type === "assistant" && entry.message.id === leafEntry.message.id,
			);
			const answered = new Set(
				content.filter((block) => block.type === "tool_result").map((block) => block.tool_use_id),
			);
			const dangling = lastResponse
				.flatMap((entry) => entry.message.content)
				.filter((block) => block.type === "tool_use" && !answered.has(block.id));
			content.unshift(
				...dangling.map((block) => ({
					type: "tool_result",
					tool_use_id: block.id,
					content: [{ type: "text", text: DANGLING_TOOL_RESULT }],
					is_error: true,
				})),
			);
		}
		this.append({
			type: "user",
			uuid: input.uuid ?? randomUUID(),
			message: { role: "user", content },
			clientPrompt: true,
		});
		if (this.hookStopText) {
			this.append({
				type: "system",
				uuid: randomUUID(),
				message: { role: "system", content: [{ type: "text", text: this.hookStopText }] },
			});
			this.hookStopText = undefined;
		}

		for (;;) {
			for (const steer of this.midTurn.splice(0)) {
				const text = userContent(steer.message.content)
					.filter((block) => block.type === "text")
					.map((block) => String(block.text))
					.join("\n");
				this.append({
					type: "system",
					uuid: randomUUID(),
					message: {
						role: "system",
						content: [
							{
								type: "text",
								text: `The user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn.`,
							},
						],
					},
				});
			}
			const pending: Array<{ id: string; name: string; result: Promise<McpCallToolResult> }> = [];
			let chainTail: Promise<unknown> = Promise.resolve();
			const response = await process.request(
				apiMessages(this.transcript.chain(this.leaf)),
				this.hostedTools(),
				(block, messageId, uuid) => {
					this.append({
						type: "assistant",
						uuid,
						message: { role: "assistant", content: [block], id: messageId, model: this.options.model },
					});
					if (block.type !== "tool_use") return;
					const id = String(block.id);
					const name = String(block.name);
					const tool = this.options.tools?.tools.find((each) => each.name === name);
					if (!tool) {
						pending.push({
							id,
							name,
							result: Promise.resolve({
								content: [
									{
										type: "text",
										text: `<tool_use_error>Error: No such tool available: ${name}. ${name} is disabled for this session, in subagents as well as here.</tool_use_error>`,
									},
								],
								isError: true,
							}),
						});
						return;
					}
					// One at a time, in model order (no readOnlyHint on Relay's tools).
					const record = { name, toolUseId: id, settled: false };
					this.toolCalls.push(record);
					const result = chainTail.then(() =>
						tool.handler((block.input ?? {}) as Record<string, unknown>, {
							toolUseId: id,
							meta: { "claudecode/toolUseId": id, progressToken: this.toolCalls.length },
						}),
					);
					void result.then(
						() => {
							record.settled = true;
						},
						() => {
							record.settled = true;
						},
					);
					chainTail = result.catch(() => undefined);
					pending.push({ id, name, result });
				},
			);
			if (response.kind === "api_error") {
				requests++;
				if (response.rateLimit) {
					process.emit({
						type: "rate_limit_event",
						rate_limit_info: { status: "rejected", ...response.rateLimit },
						uuid: randomUUID(),
						session_id: process.sessionId,
					});
				}
				const frame = {
					id: `msg_err_${randomUUID().slice(0, 8)}`,
					type: "message" as const,
					role: "assistant" as const,
					model: "<synthetic>",
					content: [{ type: "text", text: response.text }],
					stop_reason: "stop_sequence",
					stop_sequence: "",
					usage: { input_tokens: 0, output_tokens: 0 },
				};
				const entry = this.append({
					type: "assistant",
					uuid: randomUUID(),
					message: { role: "assistant", content: frame.content, id: frame.id },
					isApiErrorMessage: true,
				});
				process.emit({
					type: "assistant",
					message: frame,
					parent_tool_use_id: null,
					error: response.error,
					uuid: entry.uuid,
					session_id: process.sessionId,
				});
				process.result(
					{
						subtype: "success",
						is_error: true,
						result: response.text,
						api_error_status: response.status,
						terminal_reason: response.terminal,
					},
					{ usage: turnUsage, requests },
				);
				return;
			}
			requests++;
			addTo(turnUsage, response.usage);
			if (response.kind === "interrupted") {
				if (response.partial.length > 0) {
					this.append({
						type: "assistant",
						uuid: randomUUID(),
						message: { role: "assistant", content: response.partial, id: response.messageId },
					});
				}
				this.append({
					type: "user",
					uuid: randomUUID(),
					message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
				});
				process.result(
					{ subtype: "success", is_error: false, terminal_reason: "aborted_streaming" },
					{ usage: turnUsage, requests },
				);
				return;
			}
			if (pending.length === 0) {
				process.result(
					{
						subtype: "success",
						is_error: false,
						stop_reason: response.stopReason,
						result: response.blocks
							.filter((block) => block.type === "text")
							.map((block) => String(block.text))
							.join(""),
					},
					{ usage: turnUsage, requests },
				);
				return;
			}

			// The batch: every result, or an interrupt first (the parked handlers are then given up on), or stdin closing
			// (the parked calls are then taken as interrupted, and the loop goes on).
			const raced = await Promise.race([
				// A handler that settles after the query closed answers no one: the SDK closed its MCP transport.
				Promise.all(pending.map((call) => call.result.then((result) => ({ id: call.id, result })))).then(
					(results) => (this._closed ? new Promise<never>(() => {}) : results),
				),
				process.onInterrupt().then(() => "interrupt" as const),
				this.inputClosed.promise.then(() => "closed" as const),
			]);
			if (process.isKilled) return;
			const settled =
				raced === "closed"
					? pending.map((call) => ({
							id: call.id,
							result: { content: [{ type: "text" as const, text: DANGLING_TOOL_RESULT }], isError: true },
						}))
					: raced;
			if (settled === "interrupt") {
				this.append({
					type: "user",
					uuid: randomUUID(),
					message: {
						role: "user",
						content: [
							...pending.map((call) => ({
								type: "tool_result",
								tool_use_id: call.id,
								content: [{ type: "text", text: INTERRUPTED_TOOL_REJECTION }],
								is_error: true,
							})),
							{ type: "text", text: "[Request interrupted by user for tool use]" },
						],
					},
				});
				process.result(
					{ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools", errors: [] },
					{ usage: turnUsage, requests },
				);
				return;
			}
			const resultEntry = this.append({
				type: "user",
				uuid: randomUUID(),
				message: {
					role: "user",
					content: settled.map(({ id, result }) => ({
						type: "tool_result",
						tool_use_id: id,
						content: this.withImageSources(mcpToBlocks(result)),
						...(result.isError ? { is_error: true } : {}),
					})),
				},
			});
			process.emit({
				type: "user",
				message: { role: "user", content: resultEntry.message.content },
				parent_tool_use_id: null,
				uuid: resultEntry.uuid,
				session_id: process.sessionId,
			});
			let stop: string | undefined;
			for (const matcher of this.options.hooks?.PostToolBatch ?? []) {
				for (const hook of matcher.hooks) {
					const output = (await hook({ hook_event_name: "PostToolBatch" }, undefined, {
						signal: new AbortController().signal,
					})) as { continue?: boolean; stopReason?: string } | undefined;
					if (output?.continue === false) stop = output.stopReason ?? "";
				}
			}
			if (stop !== undefined) {
				this.hookStopText = `PostToolBatch hook stopped continuation: ${stop}`;
				process.result(
					{ subtype: "success", is_error: false, terminal_reason: "hook_stopped", stop_reason: "tool_use" },
					{ usage: turnUsage, requests },
				);
				return;
			}
		}
	}
}

/** Claude Code behind the port, against the mock at `baseUrl`. */
export class EmulatedClaudeCode implements ClaudeRuntime {
	readonly conversations: EmulatedConversation[] = [];
	readonly oneShots: OneShotOptions[] = [];
	private readonly config: EmulatorConfig;

	constructor(options: { baseUrl: string; apiKey?: string; maxRetries?: number }) {
		this.config = {
			baseUrl: options.baseUrl,
			apiKey: options.apiKey ?? "fake-key",
			defaultMaxRetries: options.maxRetries ?? 3,
		};
	}

	startConversation(options: ConversationOptions): ConversationPort {
		const conversation = new EmulatedConversation(this.config, options);
		this.conversations.push(conversation);
		return conversation;
	}

	runOnce(options: OneShotOptions): AsyncIterable<SdkMessage> {
		this.oneShots.push(options);
		const process = new EmulatedProcess(this.config, options, randomUUID());
		const abort = () => process.interrupt();
		if (options.signal?.aborted) abort();
		options.signal?.addEventListener("abort", abort, { once: true });
		void (async () => {
			const usage = zero();
			try {
				process.init([]);
				const response = await process.request(
					[{ role: "user", content: userContent(options.prompt) }],
					[],
					() => undefined,
				);
				if (response.kind === "api_error") {
					if (response.rateLimit) {
						process.emit({
							type: "rate_limit_event",
							rate_limit_info: { status: "rejected", ...response.rateLimit },
							uuid: randomUUID(),
							session_id: process.sessionId,
						});
					}
					process.emit({
						type: "assistant",
						message: {
							id: "msg_err",
							type: "message",
							role: "assistant",
							model: "<synthetic>",
							content: [{ type: "text", text: response.text }],
							stop_reason: "stop_sequence",
							stop_sequence: "",
							usage: { input_tokens: 0, output_tokens: 0 },
						},
						parent_tool_use_id: null,
						error: response.error,
						uuid: randomUUID(),
						session_id: process.sessionId,
					});
					process.result(
						{
							subtype: "success",
							is_error: true,
							result: response.text,
							api_error_status: response.status,
							terminal_reason: response.terminal,
						},
						{ usage, requests: 1 },
					);
				} else if (response.kind === "interrupted") {
					addTo(usage, response.usage);
					process.result(
						{ subtype: "success", is_error: false, terminal_reason: "aborted_streaming" },
						{ usage, requests: 1 },
					);
				} else {
					addTo(usage, response.usage);
					process.result(
						{ subtype: "success", is_error: false, stop_reason: response.stopReason },
						{ usage, requests: 1 },
					);
				}
				process.end();
			} catch (error) {
				process.end(error instanceof Error ? error : new Error(String(error)));
			} finally {
				options.signal?.removeEventListener("abort", abort);
			}
		})();
		return process.messages;
	}
}
