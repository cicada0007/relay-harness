/**
 * The part of @anthropic-ai/claude-agent-sdk's API the Claude-plan route uses, typed by hand from the pinned release's
 * sdk.d.ts (0.3.286). Relay does not depend on the SDK package at build time: it is installed per user, with consent,
 * and loaded at runtime (runtime.ts). Names and shapes here match the SDK's; extend this file, checking sdk.d.ts of the
 * pinned version, when a later slice needs more of it.
 */
import type { Readable, Writable } from "node:stream";

/** SDKUserMessage: one user turn pushed into a streaming-input query. */
export interface SdkUserMessage {
	type: "user";
	/** An Anthropic Messages API MessageParam with role "user". */
	message: { role: "user"; content: string | readonly unknown[] };
	parent_tool_use_id: string | null;
	isSynthetic?: boolean;
	priority?: "now" | "next" | "later";
	uuid?: string;
	session_id?: string;
}

/** SDKMessage: every frame the query yields. Narrow on `type` (and `subtype`); see sdk.d.ts for the variants. */
export interface SdkMessage {
	type: string;
	subtype?: string;
	session_id?: string;
	uuid?: string;
	[field: string]: unknown;
}

/** Query: the async generator `query()` returns, plus the control requests Relay uses. */
export interface SdkQuery extends AsyncGenerator<SdkMessage, void> {
	interrupt(): Promise<unknown>;
	setModel(model?: string): Promise<void>;
	streamInput(stream: AsyncIterable<SdkUserMessage>): Promise<void>;
	accountInfo(): Promise<SdkAccountInfo>;
	/** The CLI's answer to the SDK's `initialize` request: account and models, with no model call. */
	initializationResult(): Promise<SdkInitializationResult>;
	supportedModels(): Promise<SdkModelInfo[]>;
	close(): void;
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

/** AccountInfo: who the binary is signed in as and which credential it uses. */
export interface SdkAccountInfo {
	email?: string;
	organization?: string;
	subscriptionType?: string;
	tokenSource?: string;
	apiKeySource?: string;
	/** "firstParty" for Anthropic itself; "bedrock", "vertex", "foundry", ..., or "gateway" otherwise. */
	apiProvider?: string;
	[field: string]: unknown;
}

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
 * on it, so any object with an MCP-server `connect` works, including one that serves raw JSON Schemas.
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

/** The Options fields the Claude-plan route sets. All optional, as in the SDK. */
export interface SdkQueryOptions {
	abortController?: AbortController;
	allowedTools?: string[];
	disallowedTools?: string[];
	cwd?: string;
	effort?: SdkEffortLevel;
	/** Replaces the child's environment entirely; build it with buildClaudePlanEnv (env.ts). */
	env?: { [name: string]: string | undefined };
	extraArgs?: Record<string, string | null>;
	forkSession?: boolean;
	includePartialMessages?: boolean;
	maxTurns?: number;
	mcpServers?: Record<string, SdkMcpServerConfigWithInstance>;
	model?: string;
	fallbackModel?: string;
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
	systemPrompt?: string | string[];
	thinking?: SdkThinkingConfig;
	tools?: string[];
	verbatimPrompts?: boolean;
}

/** The SDK module exports the Claude-plan route uses. */
export interface ClaudeAgentSdkModule {
	query(params: { prompt: string | AsyncIterable<SdkUserMessage>; options?: SdkQueryOptions }): SdkQuery;
	createSdkMcpServer(options: SdkCreateMcpServerOptions): SdkMcpServerConfigWithInstance;
	deleteSession(sessionId: string, options?: { dir?: string }): Promise<void>;
	AbortError: new (message?: string) => Error;
}
