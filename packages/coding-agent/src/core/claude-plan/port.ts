/**
 * The only seam between Relay and @anthropic-ai/claude-agent-sdk.
 *
 * The SDK is never imported statically: it is installed lazily and loaded at
 * runtime, then handed to `createClaudeRuntime`. Everything else in
 * claude-plan/ talks to `ClaudeRuntime` and `ConversationPort`, so tests can
 * swap in the fakes under test/claude-plan/fakes/.
 *
 * The SDK's own types are mirrored once, in sdk-types.ts; this module imports
 * them and re-exports them for existing callers. Facts the spike verified are
 * recorded in docs/claude-plan-spike.md.
 */
import type {
	ClaudeAgentSdkModule,
	SdkEffortLevel,
	SdkHookCallbackMatcher,
	SdkMcpServerConfigWithInstance,
	SdkMessage,
	SdkQueryOptions,
	SdkSpawnedProcess,
	SdkSpawnOptions,
	SdkThinkingConfig,
	SdkUserContentBlock,
	SdkUserMessage,
} from "./sdk-types.js";

export type * from "./sdk-types.js";
export { isSystemInit } from "./sdk-types.js";

export type EffortLevel = SdkEffortLevel;
export type ThinkingConfig = SdkThinkingConfig;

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
	/** The Claude Code binary to run (resolveClaudeCodeExecutable); the SDK's bundled one when unset. */
	pathToClaudeCodeExecutable?: string;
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
		...(options.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable } : {}),
		...(options.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: options.spawnClaudeCodeProcess } : {}),
	};
}

export function createClaudeRuntime(sdk: Pick<ClaudeAgentSdkModule, "query">): ClaudeRuntime {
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
					// Not recorded in the transcript: CLI 2.1.286 otherwise sends the first launch's prompt on every resume
					// and ignores a new one, so a refine or date-rollover restart could not change it (S9 probe).
					systemPrompt: { type: "custom", prompt: options.systemPrompt, snapshot: false },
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
