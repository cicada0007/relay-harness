import { describe, expect, it } from "vitest";
import {
	type ClaudeAgentSdkModule,
	type ClaudePlanToolServer,
	createClaudeRuntime,
	createRawMcpServerInstance,
	type McpInProcessTransport,
	modelToolName,
	permissionRuleName,
	type SdkMessage,
	type SdkQuery,
	type SdkQueryOptions,
	type SdkUserMessage,
} from "../../src/core/claude-plan/port.js";

/** The SDK's in-process transport, as Query.connectSdkMcpServer builds it. */
function fakeTransport() {
	const sent: Array<Record<string, unknown>> = [];
	const transport: McpInProcessTransport & { sent: typeof sent; closed: boolean } = {
		sent,
		closed: false,
		start: async () => {},
		send: async (message) => {
			sent.push(message);
		},
		close: async () => {
			transport.closed = true;
			transport.onclose?.();
		},
	};
	return transport;
}

async function settle() {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

const ipythonSchema = {
	type: "object",
	properties: { code: { type: "string" } },
	required: ["code"],
	additionalProperties: false,
};

function server(handler: ClaudePlanToolServer["tools"][number]["handler"]): ClaudePlanToolServer {
	return {
		name: "relay",
		alwaysLoad: true,
		tools: [
			{ name: "ipython", description: "Run Python", inputSchema: ipythonSchema, handler },
			{
				name: "read_note",
				description: "Read",
				inputSchema: { type: "object" },
				annotations: { readOnlyHint: true },
				handler,
			},
		],
	};
}

describe("createRawMcpServerInstance", () => {
	it("speaks MCP initialize and tools/list with the raw JSON Schemas passed through", async () => {
		const instance = createRawMcpServerInstance(server(async () => ({ content: [] })));
		const transport = fakeTransport();
		await instance.connect(transport);
		transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
		transport.onmessage!({ jsonrpc: "2.0", method: "notifications/initialized" });
		transport.onmessage!({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		await settle();
		expect(transport.sent[0]).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: {
				protocolVersion: "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "relay", version: "1.0.0" },
			},
		});
		expect(transport.sent).toHaveLength(2);
		expect(transport.sent[1]).toEqual({
			jsonrpc: "2.0",
			id: 2,
			result: {
				tools: [
					{
						name: "ipython",
						description: "Run Python",
						inputSchema: ipythonSchema,
						_meta: { "anthropic/alwaysLoad": true },
					},
					{
						name: "read_note",
						description: "Read",
						inputSchema: { type: "object" },
						annotations: { readOnlyHint: true },
						_meta: { "anthropic/alwaysLoad": true },
					},
				],
			},
		});
	});

	it("passes the tool_use id from _meta to a handler that can park until Relay resolves it", async () => {
		let release!: () => void;
		const seen: Array<{ args: unknown; toolUseId: string | undefined }> = [];
		const instance = createRawMcpServerInstance(
			server(async (args, context) => {
				seen.push({ args, toolUseId: context.toolUseId });
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return { content: [{ type: "text", text: "2" }] };
			}),
		);
		const transport = fakeTransport();
		await instance.connect(transport);
		transport.onmessage!({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: {
				name: "ipython",
				arguments: { code: "1 + 1" },
				_meta: { "claudecode/toolUseId": "toolu_abc", progressToken: 7 },
			},
		});
		await settle();
		expect(seen).toEqual([{ args: { code: "1 + 1" }, toolUseId: "toolu_abc" }]);
		expect(transport.sent).toEqual([]);
		release();
		await settle();
		expect(transport.sent).toEqual([{ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "2" }] } }]);
	});

	it("turns a thrown handler into an isError result and an unknown tool into a JSON-RPC error", async () => {
		const instance = createRawMcpServerInstance(
			server(async () => {
				throw new Error("kernel died");
			}),
		);
		const transport = fakeTransport();
		await instance.connect(transport);
		transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ipython", arguments: {} } });
		transport.onmessage!({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope" } });
		transport.onmessage!({ jsonrpc: "2.0", id: 3, method: "resources/list" });
		await settle();
		expect(transport.sent).toContainEqual({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: "kernel died" }], isError: true },
		});
		expect(transport.sent).toContainEqual({
			jsonrpc: "2.0",
			id: 2,
			error: { code: -32602, message: "Unknown tool: nope" },
		});
		expect(transport.sent).toContainEqual({
			jsonrpc: "2.0",
			id: 3,
			error: { code: -32601, message: "Method not found: resources/list" },
		});
		await instance.close();
		expect(transport.closed).toBe(true);
	});
});

describe("tool naming", () => {
	it("shows the bare name to the model under MCP_NO_PREFIX but keeps the prefixed permission rule", () => {
		expect(modelToolName("relay", "ipython", { CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" })).toBe("ipython");
		expect(modelToolName("relay", "ipython", {})).toBe("mcp__relay__ipython");
		expect(permissionRuleName("relay", "ipython")).toBe("mcp__relay__ipython");
	});
});

function fakeSdk() {
	const calls: Array<{ prompt: string | AsyncIterable<SdkUserMessage>; options?: SdkQueryOptions }> = [];
	const control: string[] = [];
	const sdk: Pick<ClaudeAgentSdkModule, "query"> = {
		query(params) {
			calls.push(params);
			const messages: SdkMessage[] = [{ type: "system", subtype: "init" }];
			const generator = (async function* () {
				yield* messages;
			})() as SdkQuery;
			generator.interrupt = async () => {
				control.push("interrupt");
			};
			generator.setModel = async (model) => {
				control.push(`setModel:${model}`);
			};
			generator.applyFlagSettings = async (settings) => {
				control.push(`flags:${JSON.stringify(settings)}`);
			};
			generator.close = () => {
				control.push("close");
			};
			return generator;
		},
	};
	return { sdk, calls, control };
}

async function take(iterable: AsyncIterable<SdkUserMessage>, count: number) {
	const out: SdkUserMessage[] = [];
	const iterator = iterable[Symbol.asyncIterator]();
	for (let i = 0; i < count; i++) {
		const next = await iterator.next();
		if (next.done) break;
		out.push(next.value);
	}
	return { out, iterator };
}

describe("createClaudeRuntime", () => {
	const base = {
		model: "claude-opus-5-5",
		systemPrompt: "You are Relay.",
		cwd: "/agent/claude-plan/workspace",
		env: { CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" },
	};

	it("starts a streaming-input query with no built-in tools, no settings, dontAsk and the hosted tools allowed", async () => {
		const { sdk, calls, control } = fakeSdk();
		const runtime = createClaudeRuntime(sdk);
		const port = runtime.startConversation({
			...base,
			tools: server(async () => ({ content: [] })),
			thinking: { type: "adaptive", display: "summarized" },
			effort: "high",
		});
		const options = calls[0].options!;
		expect(options).toMatchObject({
			model: "claude-opus-5-5",
			systemPrompt: { type: "custom", prompt: "You are Relay.", snapshot: false },
			cwd: "/agent/claude-plan/workspace",
			env: { CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" },
			tools: [],
			settingSources: [],
			strictMcpConfig: true,
			verbatimPrompts: true,
			includePartialMessages: true,
			permissionMode: "dontAsk",
			allowedTools: ["mcp__relay__ipython", "mcp__relay__read_note"],
			persistSession: true,
			thinking: { type: "adaptive", display: "summarized" },
			effort: "high",
		});
		expect(options.mcpServers?.relay).toMatchObject({ type: "sdk", name: "relay" });
		expect(typeof options.mcpServers?.relay.instance.connect).toBe("function");

		port.send({ type: "user", message: { role: "user", content: "hi" }, parent_tool_use_id: null });
		port.send({
			type: "user",
			message: { role: "user", content: "steer" },
			parent_tool_use_id: null,
			priority: "next",
		});
		const { out, iterator } = await take(calls[0].prompt as AsyncIterable<SdkUserMessage>, 2);
		expect(out.map((m) => m.message.content)).toEqual(["hi", "steer"]);
		expect(out[1].priority).toBe("next");

		await port.interrupt();
		await port.setModel("claude-sonnet-5-5");
		await port.applyFlagSettings({ effortLevel: "low" });
		port.close();
		port.close();
		expect(port.closed).toBe(true);
		expect(control).toEqual(["interrupt", "setModel:claude-sonnet-5-5", 'flags:{"effortLevel":"low"}', "close"]);
		expect(await iterator.next()).toEqual({ value: undefined, done: true });
		expect(() =>
			port.send({ type: "user", message: { role: "user", content: "late" }, parent_tool_use_id: null }),
		).toThrow("closed");

		const messages: SdkMessage[] = [];
		for await (const message of port.messages) messages.push(message);
		expect(messages).toEqual([{ type: "system", subtype: "init" }]);
	});

	it("forwards resume options only when set", () => {
		const { sdk, calls } = fakeSdk();
		const runtime = createClaudeRuntime(sdk);
		runtime.startConversation({ ...base });
		runtime.startConversation({
			...base,
			resume: "s1",
			resumeSessionAt: "a1",
			resumeDropsTurn: "u2",
			persistSession: false,
		});
		expect(calls[0].options).not.toHaveProperty("resume");
		expect(calls[0].options?.mcpServers).toEqual({});
		expect(calls[0].options?.allowedTools).toEqual([]);
		expect(calls[1].options).toMatchObject({
			resume: "s1",
			resumeSessionAt: "a1",
			resumeDropsTurn: "u2",
			persistSession: false,
		});
	});

	it("runs a one-shot query: one turn, nothing persisted, input closed after the prompt", async () => {
		const { sdk, calls } = fakeSdk();
		const runtime = createClaudeRuntime(sdk);
		const abort = new AbortController();
		const messages: SdkMessage[] = [];
		for await (const message of runtime.runOnce({ ...base, prompt: "summarise", signal: abort.signal })) {
			messages.push(message);
		}
		expect(messages).toHaveLength(1);
		const options = calls[0].options!;
		expect(options).toMatchObject({ maxTurns: 1, persistSession: false, tools: [], settingSources: [] });
		expect(options.mcpServers).toBeUndefined();
		const { out, iterator } = await take(calls[0].prompt as AsyncIterable<SdkUserMessage>, 1);
		expect(out[0].message.content).toBe("summarise");
		expect(await iterator.next()).toEqual({ value: undefined, done: true });
		abort.abort();
		expect(options.abortController?.signal.aborted).toBe(true);
	});
});
