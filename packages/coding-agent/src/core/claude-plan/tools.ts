/**
 * Relay's tools as Claude Code sees them: one in-process MCP server named `relay`, serving Relay's own JSON Schemas
 * verbatim (port.ts createRawMcpServerInstance). Relay keeps its own agent loop, so a handler never runs the tool: it
 * parks until Relay's loop has executed that tool call and handed the result back on the next turn (the ToolBroker).
 *
 * Facts this relies on (S5 spike, CLI 2.1.286): `_meta["claudecode/toolUseId"]` equals the model's tool_use id; calls
 * of tools without `readOnlyHint` run one at a time, in model order; a parked handler holds for at least 11 minutes,
 * and the per-server timeout is set explicitly here rather than relying on the default; an interrupt does not settle a
 * parked handler and a later resolution is dropped.
 */
import type { ImageContent, TextContent, Tool, ToolResultMessage } from "@relay/ai";
import { type ClaudePlanToolServer, type McpCallToolResult, permissionRuleName, type ToolCallContext } from "./port.js";

/** The MCP server name. With CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1 the model sees bare tool names. */
export const RELAY_TOOL_SERVER_NAME = "relay";

/** How long one parked tool call may wait for Relay to run it: a long agent tool (an rlm child, a test run) can take hours. */
export const DEFAULT_CLAUDE_PLAN_TOOL_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** A tool call the CLI is waiting on. */
export interface ParkedToolCall {
	/** Order in which the CLI invoked the handlers in this conversation. */
	readonly seq: number;
	readonly name: string;
	readonly input: Record<string, unknown>;
	/** From `_meta["claudecode/toolUseId"]`; undefined if the CLI stops sending it. */
	readonly toolUseId: string | undefined;
}

interface ParkedEntry extends Omit<ParkedToolCall, "toolUseId"> {
	toolUseId: string | undefined;
	resolve(result: McpCallToolResult): void;
}

/** A tool call Relay announced (from the assistant message) and whose result Relay may deliver. */
export interface ExpectedToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/**
 * Parks Claude Code's tool calls until Relay delivers results.
 *
 * - Handlers are matched to Relay's tool calls by the verified `_meta` tool_use id, and by order plus name and input
 *   when the id is missing.
 * - Results may arrive before the handler (Claude Code calls them one at a time, Relay runs them all first); a result
 *   delivered early resolves the handler the moment it is invoked.
 * - discard() settles every parked handler with an error. Claude Code drops a resolution that arrives after an
 *   interrupt, so this only releases Relay's side; it must never be used to end a turn (that would let the CLI make a
 *   model call Relay did not ask for).
 */
export class ToolBroker {
	private seq = 0;
	private readonly parked: ParkedEntry[] = [];
	/** Results delivered for tool_use ids whose handler has not been invoked yet. */
	private readonly ready = new Map<string, McpCallToolResult>();
	/** Relay's announced calls not yet matched to a handler, for the order-plus-input fallback. */
	private expected: ExpectedToolCall[] = [];
	private readonly parkListeners = new Set<(call: ParkedToolCall) => void>();
	private discardedReason: string | undefined;

	/** Called when a handler parks (not when it resolves at once from an early result). */
	onPark(listener: (call: ParkedToolCall) => void): () => void {
		this.parkListeners.add(listener);
		return () => this.parkListeners.delete(listener);
	}

	/** The calls currently parked, in invocation order. */
	get parkedCalls(): readonly ParkedToolCall[] {
		return this.parked;
	}

	get parkedCount(): number {
		return this.parked.length;
	}

	/** Records the tool calls of the assistant turn Relay is about to run (for matching handlers without an id). */
	expect(calls: readonly ExpectedToolCall[]): void {
		this.expected = [...calls];
		this.discardedReason = undefined;
		// A handler that parked without an id (the CLI stopped sending _meta) is bound by order plus input now.
		for (const entry of this.parked) {
			if (entry.toolUseId !== undefined) continue;
			entry.toolUseId = this.matchExpected(entry.name, entry.input);
			if (entry.toolUseId) this.expected = this.expected.filter((call) => call.id !== entry.toolUseId);
		}
	}

	/** The MCP handler body for a Relay tool. */
	park(name: string, input: Record<string, unknown>, context: ToolCallContext): Promise<McpCallToolResult> {
		const toolUseId = context.toolUseId ?? this.matchExpected(name, input);
		if (toolUseId) this.expected = this.expected.filter((call) => call.id !== toolUseId);
		if (toolUseId && this.ready.has(toolUseId)) {
			const result = this.ready.get(toolUseId)!;
			this.ready.delete(toolUseId);
			return Promise.resolve(result);
		}
		if (this.discardedReason !== undefined) {
			return Promise.resolve(errorResult(this.discardedReason));
		}
		return new Promise<McpCallToolResult>((resolve) => {
			const entry: ParkedEntry = { seq: this.seq++, name, input, toolUseId, resolve };
			this.parked.push(entry);
			for (const listener of this.parkListeners) listener(entry);
		});
	}

	private matchExpected(name: string, input: Record<string, unknown>): string | undefined {
		const key = stableJson(input);
		return (
			this.expected.find((call) => call.name === name && stableJson(call.input) === key)?.id ??
			this.expected.find((call) => call.name === name)?.id
		);
	}

	/**
	 * Hands Relay's results to the handlers, in the order given. A result for a parked handler resolves it; a result for
	 * a call Claude Code has not invoked yet is kept until it does. Results for ids Claude Code never asks for (a tool it
	 * answered itself) are simply never read.
	 */
	deliver(results: ReadonlyArray<{ toolCallId: string; result: McpCallToolResult }>): void {
		this.discardedReason = undefined;
		for (const { toolCallId, result } of results) {
			const index = this.parked.findIndex((entry) => entry.toolUseId === toolCallId);
			if (index >= 0) {
				const [entry] = this.parked.splice(index, 1);
				entry.resolve(result);
			} else {
				this.ready.set(toolCallId, result);
			}
		}
	}

	/** Resolves parked handlers no delivered result matched, so none is left waiting forever. */
	resolveUnmatched(result: McpCallToolResult): void {
		for (const entry of this.parked.splice(0)) entry.resolve(result);
	}

	/**
	 * Settles every parked handler with an error and forgets early results. Use only after the CLI has given up on them
	 * (an interrupt's `result`) or when the process is gone.
	 */
	discard(reason: string): void {
		this.discardedReason = reason;
		this.ready.clear();
		this.expected = [];
		for (const entry of this.parked.splice(0)) entry.resolve(errorResult(reason));
	}
}

export function errorResult(text: string): McpCallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

/** A Relay tool result as an MCP tools/call result: text and images in order, isError preserved. */
export function toolResultToMcp(message: Pick<ToolResultMessage, "content" | "isError">): McpCallToolResult {
	const content = message.content.map((block: TextContent | ImageContent) =>
		block.type === "image"
			? { type: "image" as const, data: block.data, mimeType: block.mimeType }
			: { type: "text" as const, text: block.text },
	);
	return { content: content.length > 0 ? content : [{ type: "text", text: "" }], isError: message.isError };
}

/** Relay's TypeBox parameters as a plain JSON Schema object (drops TypeBox's symbol keys). */
function jsonSchemaOf(tool: Tool): Record<string, unknown> {
	const schema = JSON.parse(JSON.stringify(tool.parameters ?? {})) as Record<string, unknown>;
	return schema.type === undefined ? { type: "object", properties: {}, ...schema } : schema;
}

/** The `relay` MCP server for Relay's current tools. Every handler parks on the broker. */
export function buildRelayToolServer(
	tools: readonly Tool[],
	broker: ToolBroker,
	options: { timeoutMs?: number } = {},
): ClaudePlanToolServer {
	return {
		name: RELAY_TOOL_SERVER_NAME,
		timeoutMs: options.timeoutMs ?? DEFAULT_CLAUDE_PLAN_TOOL_TIMEOUT_MS,
		alwaysLoad: true,
		tools: tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: jsonSchemaOf(tool),
			handler: (args, context) => broker.park(tool.name, args, context),
		})),
	};
}

/** The allowedTools rules for Relay's tools: `mcp__relay__<name>` (a bare name is ignored under dontAsk). */
export function relayToolPermissionRules(tools: readonly Pick<Tool, "name">[]): string[] {
	return tools.map((tool) => permissionRuleName(RELAY_TOOL_SERVER_NAME, tool.name));
}

/** Identifies a tool set for "did the tools change": names, descriptions and schemas. */
export function toolSetSignature(tools: readonly Tool[] | undefined): string {
	return stableJson((tools ?? []).map((tool) => [tool.name, tool.description, jsonSchemaOf(tool)]));
}
