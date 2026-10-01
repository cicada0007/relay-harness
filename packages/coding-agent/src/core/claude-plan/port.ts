/**
 * The only seam between Relay and @anthropic-ai/claude-agent-sdk.
 *
 * The SDK is never imported statically: it is installed lazily and loaded at
 * runtime, then handed to `createClaudeRuntime`. Everything else in
 * claude-plan/ talks to `ClaudeRuntime` and `ConversationPort`, so tests can
 * swap in the fakes under test/claude-plan/fakes/.
 *
 * The types below are a minimal copy of sdk.d.ts from
 * @anthropic-ai/claude-agent-sdk 0.3.286 (bundled CLI 2.1.286). Only the
 * fields Relay reads or writes are mirrored; every message type keeps an index
 * signature so newer fields survive the round trip. Facts the spike verified
 * are recorded in docs/claude-plan-spike.md.
 */

// ---------------------------------------------------------------------------
// Messages API shapes carried inside SDK messages
// ---------------------------------------------------------------------------

export interface SdkTextBlock {
	type: "text";
	text: string;
	[key: string]: unknown;
}

export interface SdkThinkingBlock {
	type: "thinking";
	thinking: string;
	signature: string;
}

export interface SdkRedactedThinkingBlock {
	type: "redacted_thinking";
	data: string;
}

export interface SdkToolUseBlock {
	type: "tool_use";
	id: string;
	name: string;
	input: unknown;
}

export interface SdkToolResultBlock {
	type: "tool_result";
	tool_use_id: string;
	content?: string | Array<Record<string, unknown>>;
	is_error?: boolean;
}

export interface SdkImageBlock {
	type: "image";
	source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };
}

export type SdkAssistantContentBlock =
	| SdkTextBlock
	| SdkThinkingBlock
	| SdkRedactedThinkingBlock
	| SdkToolUseBlock
	| { type: string; [key: string]: unknown };

export type SdkUserContentBlock = SdkTextBlock | SdkImageBlock | SdkToolResultBlock;

export interface SdkUsage {
	input_tokens: number;
	output_tokens: number;
	cache_creation_input_tokens?: number | null;
	cache_read_input_tokens?: number | null;
	[key: string]: unknown;
}

/** A Messages API `Message` (BetaMessage in the SDK's types). */
export interface SdkApiMessage {
	id: string;
	type: "message";
	role: "assistant";
	model: string;
	content: SdkAssistantContentBlock[];
	stop_reason: string | null;
	stop_sequence: string | null;
	usage: SdkUsage;
	[key: string]: unknown;
}

/**
 * One raw Messages API streaming event (BetaRawMessageStreamEvent). The spike
 * confirmed the CLI forwards these unchanged in `stream_event` messages.
 */
export type SdkRawStreamEvent =
	| { type: "message_start"; message: SdkApiMessage }
	| { type: "content_block_start"; index: number; content_block: SdkAssistantContentBlock }
	| {
			type: "content_block_delta";
			index: number;
			delta:
				| { type: "text_delta"; text: string }
				| { type: "thinking_delta"; thinking: string }
				| { type: "signature_delta"; signature: string }
				| { type: "input_json_delta"; partial_json: string }
				| { type: string; [key: string]: unknown };
	  }
	| { type: "content_block_stop"; index: number }
	| {
			type: "message_delta";
			delta: { stop_reason: string | null; stop_sequence: string | null; [key: string]: unknown };
			usage: Partial<SdkUsage>;
			[key: string]: unknown;
	  }
	| { type: "message_stop"; [key: string]: unknown }
	| { type: "ping" };

// ---------------------------------------------------------------------------
// SDK messages (the subset of SDKMessage Relay consumes)
// ---------------------------------------------------------------------------

export type SdkAssistantMessageError =
	| "authentication_failed"
	| "oauth_org_not_allowed"
	| "account_on_hold"
	| "verification_required"
	| "billing_error"
	| "rate_limit"
	| "overloaded"
	| "invalid_request"
	| "model_not_found"
	| "server_error"
	| "unknown"
	| "max_output_tokens"
	| "cloud_credential_error";

export interface SdkAssistantMessage {
	type: "assistant";
	/** Usually holds the single content block this frame delivers; stop_reason is null on streamed frames. */
	message: SdkApiMessage;
	parent_tool_use_id: string | null;
	error?: SdkAssistantMessageError;
	uuid: string;
	session_id: string;
	request_id?: string;
	aborted?: true;
	[key: string]: unknown;
}

/** What Relay writes into the CLI's stdin. */
export interface SdkUserMessage {
	type: "user";
	message: { role: "user"; content: string | SdkUserContentBlock[] };
	parent_tool_use_id: string | null;
	priority?: "now" | "next" | "later";
	shouldQuery?: boolean;
	client_composed?: true;
	uuid?: string;
	session_id?: string;
	[key: string]: unknown;
}

/** A user-role frame the CLI emits (tool results, replays). */
export interface SdkUserEchoMessage {
	type: "user";
	message: { role: "user"; content: string | Array<Record<string, unknown>> };
	parent_tool_use_id: string | null;
	isSynthetic?: boolean;
	isReplay?: boolean;
	tool_use_result?: unknown;
	uuid?: string;
	session_id?: string;
	[key: string]: unknown;
}

export interface SdkPartialAssistantMessage {
	type: "stream_event";
	event: SdkRawStreamEvent;
	parent_tool_use_id: string | null;
	uuid: string;
	session_id: string;
	ttft_ms?: number;
	[key: string]: unknown;
}

export interface SdkModelUsage {
	inputTokens: number;
	outputTokens: number;
	thinkingTokens?: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	webSearchRequests: number;
	costUSD: number;
	contextWindow: number;
	maxOutputTokens: number;
	canonicalModel?: string;
	provider?: string;
	[key: string]: unknown;
}

export type SdkTerminalReason =
	| "blocking_limit"
	| "rapid_refill_breaker"
	| "prompt_too_long"
	| "image_error"
	| "model_error"
	| "api_error"
	| "malformed_tool_use_exhausted"
	| "aborted_streaming"
	| "aborted_tools"
	| "stop_hook_prevented"
	| "hook_stopped"
	| "tool_deferred"
	| "max_turns"
	| "background_requested"
	| "completed"
	| "budget_exhausted"
	| "structured_output_retry_exhausted"
	| "tool_deferred_unavailable"
	| "turn_setup_failed";

export interface SdkResultMessage {
	type: "result";
	subtype:
		| "success"
		| "error_during_execution"
		| "error_max_turns"
		| "error_max_budget_usd"
		| "error_max_structured_output_retries";
	is_error: boolean;
	num_turns: number;
	duration_ms: number;
	duration_api_ms: number;
	stop_reason: string | null;
	/** Present on subtype "success": the final text, or the error text when is_error is true. */
	result?: string;
	/** Present on the error subtypes. */
	errors?: string[];
	api_error_status?: number | null;
	total_cost_usd: number;
	/** Main loop only and per turn in streaming-input sessions. */
	usage: SdkUsage;
	/** Cumulative across the whole query() call: read the latest, never sum. */
	modelUsage: Record<string, SdkModelUsage>;
	terminal_reason?: SdkTerminalReason;
	uuid: string;
	session_id: string;
	[key: string]: unknown;
}

export interface SdkSystemMessage {
	type: "system";
	subtype: string;
	uuid?: string;
	session_id?: string;
	[key: string]: unknown;
}

export interface SdkSystemInitMessage extends SdkSystemMessage {
	subtype: "init";
	apiKeySource: string;
	claude_code_version: string;
	cwd: string;
	tools: string[];
	mcp_servers: Array<{ name: string; status: string; source?: string }>;
	model: string;
	permissionMode: string;
	capabilities?: string[];
}

export interface SdkRateLimitEvent {
	type: "rate_limit_event";
	rate_limit_info: {
		status: "allowed" | "allowed_warning" | "rejected";
		resetsAt?: number;
		rateLimitType?: string;
		utilization?: number;
		[key: string]: unknown;
	};
	uuid: string;
	session_id: string;
}

/** Message kinds Relay does not interpret yet. */
export interface SdkOtherMessage {
	type: "tool_progress" | "auth_status" | "tool_use_summary" | "prompt_suggestion" | "conversation_reset";
	[key: string]: unknown;
}

export type SdkMessage =
	| SdkAssistantMessage
	| SdkUserEchoMessage
	| SdkPartialAssistantMessage
	| SdkResultMessage
	| SdkSystemMessage
	| SdkRateLimitEvent
	| SdkOtherMessage;

export function isSystemInit(message: SdkMessage): message is SdkSystemInitMessage {
	return message.type === "system" && message.subtype === "init";
}

// ---------------------------------------------------------------------------
// In-process MCP tools (raw JSON Schema, no zod)
// ---------------------------------------------------------------------------

export interface McpContent {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

export interface McpCallToolResult {
	content: McpContent[];
	isError?: boolean;
}

export interface ToolCallContext {
	/**
	 * The model's tool_use id, read from the call's `_meta["claudecode/toolUseId"]`.
	 * Undefined if the CLI stops sending it; callers then match by order plus input.
	 */
	toolUseId: string | undefined;
	/** The raw `_meta` object of the tools/call request. */
	meta: Record<string, unknown> | undefined;
}

export interface ClaudePlanTool {
	/** The bare name; with CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1 the model sees exactly this. */
	name: string;
	description: string;
	/** A JSON Schema object, passed through verbatim. */
	inputSchema: Record<string, unknown>;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; title?: string };
	handler: (args: Record<string, unknown>, context: ToolCallContext) => Promise<McpCallToolResult>;
}

export interface ClaudePlanToolServer {
	name: string;
	tools: ClaudePlanTool[];
	/** Per-call wall-clock limit in ms (values under 1000 are ignored by the SDK). */
	timeoutMs?: number;
	/** Mark every tool `_meta["anthropic/alwaysLoad"]` so it is never deferred behind tool search. */
	alwaysLoad?: boolean;
}

/** The MCP Transport the SDK hands to `instance.connect()` (its in-process control-channel transport). */
export interface McpInProcessTransport {
	start(): Promise<void>;
	send(message: Record<string, unknown>): Promise<void>;
	close(): Promise<void>;
	onmessage?: (message: Record<string, unknown>) => void;
	onclose?: () => void;
	onerror?: (error: Error) => void;
}

export interface McpServerInstance {
	connect(transport: McpInProcessTransport): Promise<void>;
	close(): Promise<void>;
}

const MCP_PROTOCOL_VERSION = "2025-11-25";

/**
 * A minimal MCP server that speaks JSON-RPC directly over the SDK's in-process
 * transport. The SDK only calls `instance.connect(transport)`, so this replaces
 * the zod-based McpServer and passes Relay's JSON Schemas through unchanged.
 */
export function createRawMcpServerInstance(server: ClaudePlanToolServer, version = "1.0.0"): McpServerInstance {
	const transports = new Set<McpInProcessTransport>();
	const byName = new Map(server.tools.map((tool) => [tool.name, tool]));

	const handle = async (transport: McpInProcessTransport, message: Record<string, unknown>): Promise<void> => {
		const id = message.id;
		const method = typeof message.method === "string" ? message.method : undefined;
		if (method === undefined || id === undefined || id === null) return;
		const params = (message.params ?? {}) as Record<string, unknown>;
		const reply = (body: { result: unknown } | { error: { code: number; message: string } }) =>
			transport.send({ jsonrpc: "2.0", id, ...body });

		switch (method) {
			case "initialize":
				await reply({
					result: {
						protocolVersion:
							typeof params.protocolVersion === "string" ? params.protocolVersion : MCP_PROTOCOL_VERSION,
						capabilities: { tools: {} },
						serverInfo: { name: server.name, version },
					},
				});
				return;
			case "ping":
				await reply({ result: {} });
				return;
			case "tools/list":
				await reply({
					result: {
						tools: server.tools.map((tool) => ({
							name: tool.name,
							description: tool.description,
							inputSchema: tool.inputSchema,
							...(tool.annotations ? { annotations: tool.annotations } : {}),
							...(server.alwaysLoad ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
						})),
					},
				});
				return;
			case "tools/call": {
				const name = typeof params.name === "string" ? params.name : "";
				const tool = byName.get(name);
				if (!tool) {
					await reply({ error: { code: -32602, message: `Unknown tool: ${name}` } });
					return;
				}
				const meta =
					params._meta && typeof params._meta === "object" ? (params._meta as Record<string, unknown>) : undefined;
				const rawId = meta?.["claudecode/toolUseId"];
				const args =
					params.arguments && typeof params.arguments === "object"
						? (params.arguments as Record<string, unknown>)
						: {};
				let result: McpCallToolResult;
				try {
					result = await tool.handler(args, { toolUseId: typeof rawId === "string" ? rawId : undefined, meta });
				} catch (error) {
					result = {
						content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
						isError: true,
					};
				}
				await reply({ result });
				return;
			}
			default:
				await reply({ error: { code: -32601, message: `Method not found: ${method}` } });
		}
	};

	return {
		async connect(transport) {
			transports.add(transport);
			transport.onmessage = (message) => {
				handle(transport, message).catch((error: unknown) => {
					transport.onerror?.(error instanceof Error ? error : new Error(String(error)));
				});
			};
			transport.onclose = () => {
				transports.delete(transport);
			};
			await transport.start();
		},
		async close() {
			for (const transport of [...transports]) await transport.close();
			transports.clear();
		},
	};
}

// ---------------------------------------------------------------------------
// The SDK surface Relay uses (structural copy of query(), Query and Options)
// ---------------------------------------------------------------------------

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingConfig =
	| { type: "adaptive"; display?: "summarized" | "omitted" }
	| { type: "enabled"; budgetTokens?: number; display?: "summarized" | "omitted" }
	| { type: "disabled" };

export interface SdkSpawnOptions {
	command: string;
	args: string[];
	cwd?: string;
	env: Record<string, string | undefined>;
	signal: AbortSignal;
}

/** The SDK's SpawnedProcess: what a custom `spawnClaudeCodeProcess` returns. */
export interface SdkSpawnedProcess {
	stdin: NodeJS.WritableStream;
	stdout: NodeJS.ReadableStream;
	readonly killed: boolean;
	readonly exitCode: number | null;
	kill(signal: NodeJS.Signals): boolean;
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	on(event: "error", listener: (error: Error) => void): void;
	once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	once(event: "error", listener: (error: Error) => void): void;
	off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	off(event: "error", listener: (error: Error) => void): void;
}

export interface SdkMcpServerConfigWithInstance {
	type: "sdk";
	name: string;
	instance: McpServerInstance;
	timeout?: number;
}

export interface SdkHookCallbackMatcher {
	matcher?: string;
	hooks: Array<
		(
			input: Record<string, unknown>,
			toolUseId: string | undefined,
			options: { signal: AbortSignal },
		) => Promise<unknown>
	>;
	timeout?: number;
}

/** The subset of the SDK's `Options` Relay passes. */
export interface SdkQueryOptions {
	abortController?: AbortController;
	allowedTools?: string[];
	cwd?: string;
	disallowedTools?: string[];
	tools?: string[];
	env?: Record<string, string | undefined>;
	hooks?: Record<string, SdkHookCallbackMatcher[]>;
	persistSession?: boolean;
	includePartialMessages?: boolean;
	verbatimPrompts?: boolean;
	thinking?: ThinkingConfig;
	effort?: EffortLevel;
	maxTurns?: number;
	mcpServers?: Record<string, SdkMcpServerConfigWithInstance>;
	model?: string;
	pathToClaudeCodeExecutable?: string;
	permissionMode?: "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";
	resume?: string;
	sessionId?: string;
	resumeSessionAt?: string;
	resumeDropsTurn?: string;
	settingSources?: Array<"user" | "project" | "local">;
	stderr?: (data: string) => void;
	strictMcpConfig?: boolean;
	systemPrompt?: string | string[];
	debugFile?: string;
	spawnClaudeCodeProcess?: (options: SdkSpawnOptions) => SdkSpawnedProcess;
}

export interface SdkQuery extends AsyncGenerator<SdkMessage, void> {
	interrupt(): Promise<unknown>;
	setModel(model?: string): Promise<void>;
	applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
	close(): void;
}

/** The loaded SDK module, as far as Relay uses it. */
export interface ClaudeAgentSdkModule {
	query(params: { prompt: string | AsyncIterable<SdkUserMessage>; options?: SdkQueryOptions }): SdkQuery;
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/** Options common to both paths. Relay builds `env` from its allowlist; the port never reads process.env. */
export interface ClaudeRunOptions {
	model: string;
	systemPrompt: string | string[];
	cwd: string;
	env: Record<string, string>;
	thinking?: ThinkingConfig;
	effort?: EffortLevel;
	stderr?: (data: string) => void;
	/** Write the CLI's debug log to this file (diagnostics only). */
	debugFile?: string;
	/** Test seam: replaces the real child process (see test/claude-plan/fakes/fake-cli.ts). */
	spawnClaudeCodeProcess?: (options: SdkSpawnOptions) => SdkSpawnedProcess;
}

export interface ConversationOptions extends ClaudeRunOptions {
	tools?: ClaudePlanToolServer;
	/** Rules allowed without a prompt (always paired with permissionMode "dontAsk"); defaults to every hosted tool. */
	allowedTools?: string[];
	persistSession?: boolean;
	sessionId?: string;
	resume?: string;
	resumeSessionAt?: string;
	resumeDropsTurn?: string;
	hooks?: Record<string, SdkHookCallbackMatcher[]>;
}

export interface OneShotOptions extends ClaudeRunOptions {
	prompt: string | SdkUserContentBlock[];
	signal?: AbortSignal;
}

/** One live, streaming-input SDK query. */
export interface ConversationPort {
	/** Every message the CLI emits, in order. Single consumer. Ends when the query ends. */
	readonly messages: AsyncIterable<SdkMessage>;
	/** Queue a user message on the CLI's stdin. */
	send(message: SdkUserMessage): void;
	/** Abort the current turn. Parked tool handlers are not resolved by this. */
	interrupt(): Promise<void>;
	setModel(model: string | undefined): Promise<void>;
	applyFlagSettings(settings: { effortLevel?: EffortLevel; [key: string]: unknown }): Promise<void>;
	/** End stdin and close the query; the SDK kills the child after a short grace. */
	close(): void;
	readonly closed: boolean;
}

export interface ClaudeRuntime {
	startConversation(options: ConversationOptions): ConversationPort;
	/** An ephemeral query: no tools, one model turn, nothing persisted. */
	runOnce(options: OneShotOptions): AsyncIterable<SdkMessage>;
}

/** The tool name the model sees: bare under CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1 (spike-verified), else prefixed. */
export function modelToolName(serverName: string, toolName: string, env: Record<string, string>): string {
	return env.CLAUDE_AGENT_SDK_MCP_NO_PREFIX === "1" ? toolName : `mcp__${serverName}__${toolName}`;
}

/**
 * The allowedTools rule for a tool. It stays `mcp__<server>__<tool>` even under
 * MCP_NO_PREFIX: the spike showed a bare-name rule is ignored and dontAsk then
 * denies the call without invoking the handler.
 */
export function permissionRuleName(serverName: string, toolName: string): string {
	return `mcp__${serverName}__${toolName}`;
}

class InputQueue implements AsyncIterable<SdkUserMessage> {
	private readonly pending: SdkUserMessage[] = [];
	private waiter: ((result: IteratorResult<SdkUserMessage>) => void) | undefined;
	private ended = false;

	push(message: SdkUserMessage): void {
		if (this.ended) throw new Error("Claude conversation input is closed");
		if (this.waiter) {
			const waiter = this.waiter;
			this.waiter = undefined;
			waiter({ value: message, done: false });
			return;
		}
		this.pending.push(message);
	}

	end(): void {
		this.ended = true;
		if (this.waiter) {
			const waiter = this.waiter;
			this.waiter = undefined;
			waiter({ value: undefined, done: true });
		}
	}

	[Symbol.asyncIterator](): AsyncIterator<SdkUserMessage> {
		return {
			next: () => {
				const next = this.pending.shift();
				if (next) return Promise.resolve({ value: next, done: false });
				if (this.ended) return Promise.resolve({ value: undefined, done: true });
				return new Promise((resolve) => {
					this.waiter = resolve;
				});
			},
		};
	}
}

function baseOptions(options: ClaudeRunOptions): SdkQueryOptions {
	return {
		model: options.model,
		systemPrompt: options.systemPrompt,
		cwd: options.cwd,
		env: options.env,
		settingSources: [],
		tools: [],
		strictMcpConfig: true,
		verbatimPrompts: true,
		includePartialMessages: true,
		...(options.thinking ? { thinking: options.thinking } : {}),
		...(options.effort ? { effort: options.effort } : {}),
		...(options.stderr ? { stderr: options.stderr } : {}),
		...(options.debugFile ? { debugFile: options.debugFile } : {}),
		...(options.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: options.spawnClaudeCodeProcess } : {}),
	};
}

export function createClaudeRuntime(sdk: ClaudeAgentSdkModule): ClaudeRuntime {
	return {
		startConversation(options) {
			const input = new InputQueue();
			const mcpServers: Record<string, SdkMcpServerConfigWithInstance> = {};
			if (options.tools) {
				mcpServers[options.tools.name] = {
					type: "sdk",
					name: options.tools.name,
					instance: createRawMcpServerInstance(options.tools),
					...(options.tools.timeoutMs !== undefined ? { timeout: options.tools.timeoutMs } : {}),
				};
			}
			const server = options.tools;
			const allowedTools =
				options.allowedTools ??
				(server ? server.tools.map((tool) => permissionRuleName(server.name, tool.name)) : []);
			const query = sdk.query({
				prompt: input,
				options: {
					...baseOptions(options),
					mcpServers,
					allowedTools,
					permissionMode: "dontAsk",
					persistSession: options.persistSession ?? true,
					...(options.sessionId ? { sessionId: options.sessionId } : {}),
					...(options.resume ? { resume: options.resume } : {}),
					...(options.resumeSessionAt ? { resumeSessionAt: options.resumeSessionAt } : {}),
					...(options.resumeDropsTurn ? { resumeDropsTurn: options.resumeDropsTurn } : {}),
					...(options.hooks ? { hooks: options.hooks } : {}),
				},
			});
			let closed = false;
			return {
				messages: query,
				send(message) {
					input.push(message);
				},
				async interrupt() {
					await query.interrupt();
				},
				setModel(model) {
					return query.setModel(model);
				},
				applyFlagSettings(settings) {
					return query.applyFlagSettings(settings);
				},
				close() {
					if (closed) return;
					closed = true;
					input.end();
					query.close();
				},
				get closed() {
					return closed;
				},
			};
		},
		runOnce(options) {
			const abortController = new AbortController();
			if (options.signal) {
				if (options.signal.aborted) abortController.abort();
				else options.signal.addEventListener("abort", () => abortController.abort(), { once: true });
			}
			const input = new InputQueue();
			input.push({
				type: "user",
				message: { role: "user", content: options.prompt },
				parent_tool_use_id: null,
			});
			input.end();
			return sdk.query({
				prompt: input,
				options: {
					...baseOptions(options),
					abortController,
					maxTurns: 1,
					persistSession: false,
					permissionMode: "dontAsk",
				},
			});
		},
	};
}
