/**
 * The part of @anthropic-ai/claude-agent-sdk's API the Claude-plan route uses, typed by hand from the pinned release's
 * sdk.d.ts (0.3.286, bundled CLI 2.1.286). Relay does not depend on the SDK package at build time: it is installed per
 * user, with consent, and loaded at runtime (runtime.ts). Names and shapes here match the SDK's; extend this file,
 * checking sdk.d.ts of the pinned version, when a later slice needs more of it.
 *
 * This is the only copy of these types: port.ts, runtime.ts and the claude-plan modules import them from here. Only the
 * fields Relay reads or writes are mirrored, and every message type keeps an index signature so newer fields survive the
 * round trip. Facts the S5 spike verified are recorded in docs/claude-plan-spike.md.
 */
import type { Readable, Writable } from "node:stream";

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

/** SDKUserMessage: one user turn Relay writes into a streaming-input query's stdin. */
export interface SdkUserMessage {
	type: "user";
	/** An Anthropic Messages API MessageParam with role "user". */
	message: { role: "user"; content: string | SdkUserContentBlock[] };
	parent_tool_use_id: string | null;
	isSynthetic?: boolean;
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
	/**
	 * Why Claude Code refused to start (CLI 2.1.286 and later): set on the zeroed error_during_execution result a
	 * stream-json run writes before it exits, when the host sets CLAUDE_CODE_STARTUP_FAILURE_RESULTS. "cli_version_too_old"
	 * is a binary below the minimum version Anthropic requires; `errors` carries the same text as stderr.
	 */
	startup_failure_reason?: string;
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
// The SDK surface Relay uses (structural copy of query(), Query and Options)
// ---------------------------------------------------------------------------

/** SpawnOptions: what the SDK asks a custom `spawnClaudeCodeProcess` to start. */
export interface SdkSpawnOptions {
	command: string;
	args: string[];
	cwd?: string;
	env: { [name: string]: string | undefined };
	signal: AbortSignal;
}

/** SpawnedProcess: what a custom `spawnClaudeCodeProcess` returns (a ChildProcess satisfies it). */
export interface SdkSpawnedProcess {
	stdin: Writable;
	stdout: Readable;
	readonly killed: boolean;
	readonly exitCode: number | null;
	readonly signalCode?: NodeJS.Signals | null;
	kill(signal: NodeJS.Signals): boolean;
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	on(event: "error", listener: (error: Error) => void): void;
	once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	once(event: "error", listener: (error: Error) => void): void;
	off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	off(event: "error", listener: (error: Error) => void): void;
}

/**
 * The `instance` of an in-process MCP server (McpSdkServerConfigWithInstance). The SDK only calls `connect(transport)`
 * on it, so any object with an MCP-server `connect` works, including one that serves raw JSON Schemas (port.ts).
 */
export interface SdkMcpServerInstance {
	connect(transport: unknown): Promise<void>;
	close?(): Promise<void>;
}

/** McpSdkServerConfigWithInstance. */
export interface SdkMcpServerConfigWithInstance {
	type: "sdk";
	name: string;
	/** Per-server tool-call timeout in milliseconds (overrides MCP_TOOL_TIMEOUT). */
	timeout?: number;
	instance: SdkMcpServerInstance;
}

/** CreateSdkMcpServerOptions. Tool definitions are built with the SDK's `tool()`, whose schemas are zod shapes. */
export interface SdkCreateMcpServerOptions {
	name: string;
	version?: string;
	instructions?: string;
	tools?: unknown[];
	alwaysLoad?: boolean;
	timeout?: number;
}

export type SdkThinkingConfig =
	| { type: "adaptive"; display?: "summarized" | "omitted" }
	| { type: "enabled"; budgetTokens?: number; display?: "summarized" | "omitted" }
	| { type: "disabled" };

export type SdkEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type SdkPermissionMode = "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";

/** HookCallbackMatcher: in-process hook callbacks, keyed by hook event name in Options.hooks. */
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

/** The Options fields the Claude-plan route sets. All optional, as in the SDK. */
export interface SdkQueryOptions {
	abortController?: AbortController;
	allowedTools?: string[];
	disallowedTools?: string[];
	cwd?: string;
	debugFile?: string;
	effort?: SdkEffortLevel;
	/** Replaces the child's environment entirely; build it with buildClaudePlanEnv (env.ts). */
	env?: { [name: string]: string | undefined };
	extraArgs?: Record<string, string | null>;
	fallbackModel?: string;
	forkSession?: boolean;
	hooks?: Record<string, SdkHookCallbackMatcher[]>;
	includePartialMessages?: boolean;
	maxTurns?: number;
	mcpServers?: Record<string, SdkMcpServerConfigWithInstance>;
	model?: string;
	pathToClaudeCodeExecutable?: string;
	permissionMode?: SdkPermissionMode;
	persistSession?: boolean;
	resume?: string;
	resumeSessionAt?: string;
	resumeDropsTurn?: string;
	sessionId?: string;
	settingSources?: Array<"user" | "project" | "local">;
	spawnClaudeCodeProcess?: (options: SdkSpawnOptions) => SdkSpawnedProcess;
	stderr?: (data: string) => void;
	strictMcpConfig?: boolean;
	/** A custom prompt; `snapshot: false` renders it fresh on every request instead of recording it in the transcript. */
	systemPrompt?: string | string[] | { type: "custom"; prompt: string | string[]; snapshot?: boolean };
	thinking?: SdkThinkingConfig;
	tools?: string[];
	verbatimPrompts?: boolean;
}

/** AccountInfo: who the binary is signed in as and which credential it uses. */
export interface SdkAccountInfo {
	email?: string;
	organization?: string;
	subscriptionType?: string;
	/**
	 * Absent for a real claude.ai login (observed with Claude Code 2.1.283 and 2.1.286: that answer is {email,
	 * organization, subscriptionType: "Claude Max", apiProvider}); "none" when signed out. Never required.
	 */
	tokenSource?: string;
	/** Set when a key is in play; "none" (or absent) is no key. */
	apiKeySource?: string;
	/** "firstParty" for Anthropic itself; "bedrock", "vertex", "foundry", ..., or "gateway" otherwise. */
	apiProvider?: string;
	[field: string]: unknown;
}

/** ModelInfo: one row of the CLI's model list. */
export interface SdkModelInfo {
	value: string;
	/** The wire model id an alias row resolves to (`sonnet` -> `claude-sonnet-5-5`). */
	resolvedModel?: string;
	displayName: string;
	description: string;
	[field: string]: unknown;
}

/** SDKControlInitializeResponse, the fields Relay reads. */
export interface SdkInitializationResult {
	models: SdkModelInfo[];
	account: SdkAccountInfo;
	[field: string]: unknown;
}

/** Query: the async generator `query()` returns, plus the control requests Relay uses. */
export interface SdkQuery extends AsyncGenerator<SdkMessage, void> {
	interrupt(): Promise<unknown>;
	setModel(model?: string): Promise<void>;
	applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
	streamInput(stream: AsyncIterable<SdkUserMessage>): Promise<void>;
	accountInfo(): Promise<SdkAccountInfo>;
	/** The CLI's answer to the SDK's `initialize` request: account and models, with no model call. */
	initializationResult(): Promise<SdkInitializationResult>;
	supportedModels(): Promise<SdkModelInfo[]>;
	close(): void;
}

/** The SDK module exports the Claude-plan route uses. */
export interface ClaudeAgentSdkModule {
	query(params: { prompt: string | AsyncIterable<SdkUserMessage>; options?: SdkQueryOptions }): SdkQuery;
	createSdkMcpServer(options: SdkCreateMcpServerOptions): SdkMcpServerConfigWithInstance;
	deleteSession(sessionId: string, options?: { dir?: string }): Promise<void>;
	AbortError: new (message?: string) => Error;
}
