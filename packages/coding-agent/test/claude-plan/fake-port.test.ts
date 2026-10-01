import { describe, expect, it } from "vitest";
import type { ClaudePlanToolServer, SdkMessage, SdkResultMessage } from "../../src/core/claude-plan/port.js";
import { FakeClaudeRuntime, type FakeConversationPort } from "./fakes/fake-port.js";
import { buildSdkTurn } from "./fakes/frames.js";

const SESSION = "00000000-0000-4000-8000-000000000001";

function collect(port: { messages: AsyncIterable<SdkMessage> }) {
	const seen: SdkMessage[] = [];
	const done = (async () => {
		for await (const message of port.messages) seen.push(message);
	})();
	return { seen, done };
}

async function until(condition: () => boolean) {
	for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
	expect(condition()).toBe(true);
}

describe("fake ConversationPort", () => {
	it("replays scripted SDK turns and parks on a tool handler until Relay resolves it", async () => {
		const toolTurn = buildSdkTurn(
			{ content: [{ type: "tool_use", id: "toolu_1", name: "ipython", input: { code: "1 + 1" } }] },
			{ sessionId: SESSION, withoutResult: true },
		);
		const finalTurn = buildSdkTurn({ content: [{ type: "text", text: "It is 2." }] }, { sessionId: SESSION });
		const runtime = new FakeClaudeRuntime({
			conversations: [
				[
					{ awaitUser: true },
					{ emit: toolTurn },
					{ callTool: { name: "ipython", input: { code: "1 + 1" }, toolUseId: "toolu_1" } },
					{ emit: finalTurn },
				],
			],
		});
		let release!: () => void;
		const tools: ClaudePlanToolServer = {
			name: "relay",
			tools: [
				{
					name: "ipython",
					description: "Run Python",
					inputSchema: { type: "object" },
					handler: async (_args, context) => {
						await new Promise<void>((resolve) => {
							release = resolve;
						});
						return { content: [{ type: "text", text: `ran ${context.toolUseId}` }] };
					},
				},
			],
		};
		const port = runtime.startConversation({ model: "m", systemPrompt: "s", cwd: "/w", env: {}, tools });
		const fake = runtime.conversations[0] as FakeConversationPort;
		const { seen, done } = collect(port);

		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(seen).toEqual([]);
		port.send({ type: "user", message: { role: "user", content: "go" }, parent_tool_use_id: null });
		await until(() => fake.toolCalls.length === 1);
		expect(seen).toEqual(toolTurn);
		expect(seen.some((m) => m.type === "result")).toBe(false);

		release();
		await done;
		expect(fake.toolCalls[0]).toMatchObject({
			name: "ipython",
			toolUseId: "toolu_1",
			result: { content: [{ type: "text", text: "ran toolu_1" }] },
		});
		const result = seen.at(-1) as SdkResultMessage;
		expect(result).toMatchObject({ type: "result", subtype: "success", result: "It is 2." });
		expect(fake.sent).toHaveLength(1);
	});

	it("records interrupts, model and effort changes, and stops replaying on close", async () => {
		const runtime = new FakeClaudeRuntime({
			conversations: [
				[
					{ awaitInterrupt: true },
					{ emit: [{ type: "system", subtype: "status" }] },
					{ awaitUser: true },
					{ emit: [{ type: "system", subtype: "never" }] },
				],
			],
		});
		const port = runtime.startConversation({ model: "m", systemPrompt: "s", cwd: "/w", env: {} });
		const fake = runtime.conversations[0] as FakeConversationPort;
		const { seen, done } = collect(port);
		await port.setModel("claude-opus-5-5");
		await port.applyFlagSettings({ effortLevel: "low" });
		await port.interrupt();
		await until(() => seen.length === 1);
		port.close();
		await done;
		await fake.done;
		expect(seen).toEqual([{ type: "system", subtype: "status" }]);
		expect(fake.interrupts).toBe(1);
		expect(fake.models).toEqual(["claude-opus-5-5"]);
		expect(fake.flagSettings).toEqual([{ effortLevel: "low" }]);
		expect(() =>
			port.send({ type: "user", message: { role: "user", content: "x" }, parent_tool_use_id: null }),
		).toThrow("closed");
	});

	it("reports an unknown tool instead of throwing, and serves one-shot scripts in order", async () => {
		const runtime = new FakeClaudeRuntime({
			conversations: [[{ callTool: { name: "Bash", input: {} } }]],
			oneShots: [[{ type: "system", subtype: "init" }], []],
		});
		const port = runtime.startConversation({ model: "m", systemPrompt: "s", cwd: "/w", env: {} });
		await (runtime.conversations[0] as FakeConversationPort).done;
		expect((runtime.conversations[0] as FakeConversationPort).toolCalls[0].error).toBe("Unknown tool: Bash");
		port.close();

		const first: SdkMessage[] = [];
		for await (const m of runtime.runOnce({ model: "m", systemPrompt: "s", cwd: "/w", env: {}, prompt: "a" })) {
			first.push(m);
		}
		const second: SdkMessage[] = [];
		for await (const m of runtime.runOnce({ model: "m", systemPrompt: "s", cwd: "/w", env: {}, prompt: "b" })) {
			second.push(m);
		}
		expect(first).toEqual([{ type: "system", subtype: "init" }]);
		expect(second).toEqual([]);
		expect(runtime.oneShots.map((o) => o.prompt)).toEqual(["a", "b"]);
	});
});
