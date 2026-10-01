import { afterEach, describe, expect, it } from "vitest";
import { buildApiMessage, buildStreamEvents, decodeSse, type ScriptedReply } from "./fakes/frames.js";
import { type MockMessagesServer, startMockMessagesServer } from "./fakes/mock-messages-server.js";

const servers: MockMessagesServer[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
});

async function start(...args: Parameters<typeof startMockMessagesServer>) {
	const server = await startMockMessagesServer(...args);
	servers.push(server);
	return server;
}

const toolReply: ScriptedReply = {
	id: "msg_test_1",
	content: [
		{ type: "thinking", thinking: "Let me think about it.", signature: "sig_abc" },
		{ type: "text", text: "Running a cell." },
		{ type: "tool_use", id: "toolu_1", name: "ipython", input: { code: "1 + 1" } },
	],
	usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 7 },
	chunkSize: 5,
};

function post(server: MockMessagesServer, body: unknown, headers: Record<string, string> = {}) {
	return fetch(`${server.url}/v1/messages?beta=true`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-api-key": "fake-key", ...headers },
		body: JSON.stringify(body),
	});
}

describe("mock Messages API server", () => {
	it("streams the scripted reply as Messages API SSE: thinking with signature, text, tool_use and usage", async () => {
		const server = await start({ replies: [toolReply] });
		const res = await post(server, { model: "claude-sonnet-5-5", stream: true, messages: [] });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		const events = decodeSse(await res.text());
		expect(events).toEqual(buildStreamEvents(toolReply, "claude-sonnet-5-5"));

		expect(events[0]).toMatchObject({
			type: "message_start",
			message: {
				id: "msg_test_1",
				model: "claude-sonnet-5-5",
				usage: { input_tokens: 100, cache_read_input_tokens: 7 },
			},
		});
		const deltas = events
			.filter((e) => e.type === "content_block_delta")
			.map((e) => (e as { delta: Record<string, unknown> }).delta);
		expect(
			deltas
				.filter((d) => d.type === "thinking_delta")
				.map((d) => d.thinking as string)
				.join(""),
		).toBe("Let me think about it.");
		expect(deltas).toContainEqual({ type: "signature_delta", signature: "sig_abc" });
		expect(
			deltas
				.filter((d) => d.type === "text_delta")
				.map((d) => d.text as string)
				.join(""),
		).toBe("Running a cell.");
		expect(
			JSON.parse(
				deltas
					.filter((d) => d.type === "input_json_delta")
					.map((d) => d.partial_json as string)
					.join(""),
			),
		).toEqual({ code: "1 + 1" });
		expect(events.at(-2)).toEqual({
			type: "message_delta",
			delta: { stop_reason: "tool_use", stop_sequence: null },
			usage: { output_tokens: 20 },
		});
		expect(events.at(-1)).toEqual({ type: "message_stop" });
	});

	it("answers a non-streaming request with the final Message", async () => {
		const server = await start({ replies: [{ content: [{ type: "text", text: "hi" }] }] });
		const res = await post(server, { model: "claude-haiku-4-5", stream: false, messages: [] });
		const message = await res.json();
		expect(message).toMatchObject({
			type: "message",
			role: "assistant",
			model: "claude-haiku-4-5",
			content: [{ type: "text", text: "hi" }],
			stop_reason: "end_turn",
		});
		expect(buildApiMessage({ content: [{ type: "text", text: "hi" }] }, "m").stop_reason).toBe("end_turn");
	});

	it("answers the CLI's HEAD /api/hello probe and records every request with headers and body", async () => {
		const server = await start({ replies: [{ content: [{ type: "text", text: "ok" }] }] });
		const hello = await fetch(`${server.url}/api/hello`, { method: "HEAD" });
		expect(hello.status).toBe(200);
		await (await post(server, { model: "m", stream: true, system: "S" }, { "anthropic-beta": "b1,b2" })).text();
		await (await fetch(`${server.url}/v1/other`)).text();

		expect(server.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"HEAD /api/hello",
			"POST /v1/messages",
			"GET /v1/other",
		]);
		const [request] = server.messageRequests();
		expect(request.url).toBe("/v1/messages?beta=true");
		expect(request.headers["anthropic-beta"]).toBe("b1,b2");
		expect(request.headers["x-api-key"]).toBe("fake-key");
		expect(request.body).toEqual({ model: "m", stream: true, system: "S" });
		expect(server.unknownRequests().map((r) => r.path)).toEqual(["/v1/other"]);
	});

	it("serves scripted API errors and reports an exhausted script as a 500", async () => {
		const server = await start({
			replies: [
				{ error: { status: 429, type: "rate_limit_error", message: "slow down", headers: { "retry-after": "3" } } },
			],
		});
		const limited = await post(server, { model: "m", stream: true });
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("3");
		expect(await limited.json()).toEqual({
			type: "error",
			error: { type: "rate_limit_error", message: "slow down" },
		});

		const exhausted = await post(server, { model: "m", stream: true });
		expect(exhausted.status).toBe(500);
	});

	it("uses a responder over the queue and can hold a stream before message_stop", async () => {
		const server = await start();
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		server.setResponder((request) => {
			const body = request.body as { system?: string };
			return { reply: { content: [{ type: "text", text: `echo ${body.system}` }] }, holdBeforeStop: hold };
		});
		const res = await post(server, { model: "m", stream: true, system: "X" });
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let text = "";
		while (!text.includes("message_delta")) text += decoder.decode((await reader.read()).value);
		expect(text).not.toContain("message_stop");
		release();
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += decoder.decode(chunk.value);
		}
		const events = decodeSse(text);
		expect(events.at(-1)).toEqual({ type: "message_stop" });
		expect(events).toContainEqual({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "echo X" },
		});
	});
});
