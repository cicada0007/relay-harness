import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.js";
import { streamAnthropic } from "../src/providers/anthropic.js";
import {
	type AnthropicStreamEvent,
	clearAnthropicStreamScratch,
	mapAnthropicStopReason,
	mapAnthropicStreamEvents,
} from "../src/providers/anthropic-stream-events.js";
import type { AssistantMessage, AssistantMessageEvent, ToolCall } from "../src/types.js";
import type { AssistantMessageEventStream } from "../src/utils/event-stream.js";

const model = getModel("anthropic", "claude-haiku-4-5");

function newOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

/** Records pushes synchronously; the mapper never ends the stream itself. */
function recordingStream(): { stream: AssistantMessageEventStream; events: AssistantMessageEvent[] } {
	const events: AssistantMessageEvent[] = [];
	const stream = {
		push: (event: AssistantMessageEvent) => events.push(event),
		end: () => {
			throw new Error("mapper must not end the stream");
		},
	} as unknown as AssistantMessageEventStream;
	return { stream, events };
}

/** Raw event literals as the API sends them; the SDK types demand fields the wire often omits. */
function raw(events: object[]): AnthropicStreamEvent[] {
	return events as AnthropicStreamEvent[];
}

async function* iterate(events: AnthropicStreamEvent[]): AsyncGenerator<AnthropicStreamEvent> {
	for (const event of events) {
		yield event;
	}
}

function messageStart(usage: Record<string, unknown> = {}): object {
	return {
		type: "message_start",
		message: {
			id: "msg_mapper",
			usage: {
				input_tokens: 10,
				output_tokens: 1,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
				...usage,
			},
		},
	};
}

function messageDelta(stopReason: string | null, usage: Record<string, unknown> = {}): object {
	return {
		type: "message_delta",
		delta: { stop_reason: stopReason },
		usage: {
			input_tokens: 10,
			output_tokens: 7,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			...usage,
		},
	};
}

const blockStart = (index: number, content_block: object) => ({ type: "content_block_start", index, content_block });
const blockDelta = (index: number, delta: object) => ({ type: "content_block_delta", index, delta });
const blockStop = (index: number) => ({ type: "content_block_stop", index });
const messageStop = { type: "message_stop" };

async function run(events: object[], options?: Parameters<typeof mapAnthropicStreamEvents>[4]) {
	const output = newOutput();
	const { stream, events: pushed } = recordingStream();
	await mapAnthropicStreamEvents(iterate(raw(events)), output, stream, model, options);
	return { output, pushed };
}

function types(events: AssistantMessageEvent[]): string[] {
	return events.map((event) => ("contentIndex" in event ? `${event.type}:${event.contentIndex}` : event.type));
}

function hasScratch(output: AssistantMessage): boolean {
	return output.content.some((block) => "index" in block || "partialJson" in block);
}

describe("mapAnthropicStreamEvents", () => {
	it("maps a text block and end_turn", async () => {
		const { output, pushed } = await run([
			messageStart(),
			blockStart(0, { type: "text", text: "" }),
			blockDelta(0, { type: "text_delta", text: "Hel" }),
			blockDelta(0, { type: "text_delta", text: "lo" }),
			blockStop(0),
			messageDelta("end_turn"),
			messageStop,
		]);

		expect(output.responseId).toBe("msg_mapper");
		expect(output.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(output.stopReason).toBe("stop");
		expect(output.stopReasonRaw).toBeUndefined();
		expect(types(pushed)).toEqual(["text_start:0", "text_delta:0", "text_delta:0", "text_end:0"]);
		expect(pushed[3]).toMatchObject({ type: "text_end", content: "Hello" });
		expect(pushed.map((event) => event.type)).not.toContain("start");
		expect(pushed.map((event) => event.type)).not.toContain("done");
	});

	it("accumulates thinking and its signature deltas", async () => {
		const { output, pushed } = await run([
			messageStart(),
			blockStart(0, { type: "thinking", thinking: "", signature: "" }),
			blockDelta(0, { type: "thinking_delta", thinking: "Let me " }),
			blockDelta(0, { type: "thinking_delta", thinking: "think." }),
			blockDelta(0, { type: "signature_delta", signature: "sig-part-1" }),
			blockDelta(0, { type: "signature_delta", signature: "+part-2" }),
			blockStop(0),
			blockStart(1, { type: "text", text: "" }),
			blockDelta(1, { type: "text_delta", text: "Answer" }),
			blockStop(1),
			messageDelta("end_turn"),
			messageStop,
		]);

		expect(output.content).toEqual([
			{ type: "thinking", thinking: "Let me think.", thinkingSignature: "sig-part-1+part-2" },
			{ type: "text", text: "Answer" },
		]);
		// Signature deltas update the block silently.
		expect(types(pushed)).toEqual([
			"thinking_start:0",
			"thinking_delta:0",
			"thinking_delta:0",
			"thinking_end:0",
			"text_start:1",
			"text_delta:1",
			"text_end:1",
		]);
		expect(pushed[3]).toMatchObject({ type: "thinking_end", content: "Let me think." });
	});

	it("keeps redacted thinking opaque", async () => {
		const { output, pushed } = await run([
			messageStart(),
			blockStart(0, { type: "redacted_thinking", data: "opaque-encrypted-blob" }),
			blockStop(0),
			messageDelta("end_turn"),
			messageStop,
		]);

		expect(output.content).toEqual([
			{
				type: "thinking",
				thinking: "[Reasoning redacted]",
				thinkingSignature: "opaque-encrypted-blob",
				redacted: true,
			},
		]);
		expect(types(pushed)).toEqual(["thinking_start:0", "thinking_end:0"]);
	});

	it("streams interleaved tool_use blocks with partial JSON split across deltas", async () => {
		const argumentsSeen: unknown[] = [];
		const output = newOutput();
		const { stream, events: pushed } = recordingStream();
		const originalPush = stream.push.bind(stream);
		stream.push = (event: AssistantMessageEvent) => {
			if (event.type === "toolcall_delta") {
				const call = event.partial.content[event.contentIndex] as ToolCall;
				argumentsSeen.push(structuredClone(call.arguments));
			}
			originalPush(event);
		};

		await mapAnthropicStreamEvents(
			iterate(
				raw([
					messageStart(),
					blockStart(0, { type: "text", text: "" }),
					blockDelta(0, { type: "text_delta", text: "Running two tools." }),
					blockStop(0),
					blockStart(1, { type: "tool_use", id: "toolu_a", name: "read", input: {} }),
					blockDelta(1, { type: "input_json_delta", partial_json: '{"pa' }),
					blockStart(2, { type: "tool_use", id: "toolu_b", name: "bash", input: {} }),
					blockDelta(2, { type: "input_json_delta", partial_json: '{"command":"ls' }),
					blockDelta(1, { type: "input_json_delta", partial_json: 'th":"a.ts"}' }),
					blockStop(1),
					blockDelta(2, { type: "input_json_delta", partial_json: ' -la","timeout":5}' }),
					blockStop(2),
					messageDelta("tool_use"),
					messageStop,
				]),
			),
			output,
			stream,
			model,
		);

		expect(output.stopReason).toBe("toolUse");
		expect(output.content).toEqual([
			{ type: "text", text: "Running two tools." },
			{ type: "toolCall", id: "toolu_a", name: "read", arguments: { path: "a.ts" } },
			{ type: "toolCall", id: "toolu_b", name: "bash", arguments: { command: "ls -la", timeout: 5 } },
		]);
		expect(hasScratch(output)).toBe(false);
		expect(types(pushed)).toEqual([
			"text_start:0",
			"text_delta:0",
			"text_end:0",
			"toolcall_start:1",
			"toolcall_delta:1",
			"toolcall_start:2",
			"toolcall_delta:2",
			"toolcall_delta:1",
			"toolcall_end:1",
			"toolcall_delta:2",
			"toolcall_end:2",
		]);
		// Partial JSON is parsed as it arrives.
		expect(argumentsSeen).toEqual([{}, { command: "ls" }, { path: "a.ts" }, { command: "ls -la", timeout: 5 }]);
		const ends = pushed.filter((event) => event.type === "toolcall_end");
		expect(ends.map((event) => event.toolCall.id)).toEqual(["toolu_a", "toolu_b"]);
	});

	it("renames streamed tool names through mapToolName", async () => {
		const { output } = await run(
			[
				messageStart(),
				blockStart(0, { type: "tool_use", id: "toolu_1", name: "Read", input: {} }),
				blockDelta(0, { type: "input_json_delta", partial_json: '{"path":"x"}' }),
				blockStop(0),
				messageDelta("tool_use"),
				messageStop,
			],
			{ mapToolName: (name) => name.toLowerCase() },
		);
		expect(output.content).toEqual([{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "x" } }]);
	});

	it("accounts usage including cache reads and writes", async () => {
		const { output } = await run([
			messageStart({
				input_tokens: 100,
				output_tokens: 1,
				cache_read_input_tokens: 400,
				cache_creation_input_tokens: 1000,
				cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
			}),
			// A proxy that omits input/cache counts in message_delta must not zero them.
			messageDelta("end_turn", {
				input_tokens: null,
				output_tokens: 50,
				cache_read_input_tokens: null,
				cache_creation_input_tokens: null,
			}),
			messageStop,
		]);

		expect(output.usage).toMatchObject({
			input: 100,
			output: 50,
			cacheRead: 400,
			cacheWrite: 1000,
			totalTokens: 1550,
		});
		// No cacheWriteTtl: the catalogue cacheWrite rate applies.
		expect(output.usage.cost.cacheWrite).toBeCloseTo((1000 * model.cost.cacheWrite) / 1_000_000);
		expect(output.usage.cost.cacheRead).toBeCloseTo((400 * model.cost.cacheRead) / 1_000_000);
		expect(output.usage.cost.input).toBeCloseTo((100 * model.cost.input) / 1_000_000);
		expect(output.usage.cost.output).toBeCloseTo((50 * model.cost.output) / 1_000_000);
		const { input, output: out, cacheRead, cacheWrite, total } = output.usage.cost;
		expect(total).toBeCloseTo(input + out + cacheRead + cacheWrite);
	});

	it("prices cache writes from the cache_creation breakdown when cacheWriteTtl is set", async () => {
		const events = [
			messageStart({
				cache_creation_input_tokens: 1000,
				cache_creation: { ephemeral_5m_input_tokens: 250, ephemeral_1h_input_tokens: 750 },
			}),
			messageDelta("end_turn", { cache_creation_input_tokens: 1000 }),
			messageStop,
		];
		const { output } = await run(events, { cacheWriteTtl: "1h" });
		// 250 at 1.25x and 750 at 2x the $1/M input rate.
		expect(output.usage.cost.cacheWrite).toBeCloseTo(0.0018125);

		// Without a breakdown, the TTL's flat rate applies.
		const flat = await run(
			[
				messageStart({ cache_creation_input_tokens: 1000 }),
				messageDelta("end_turn", { cache_creation_input_tokens: 1000 }),
			],
			{ cacheWriteTtl: "1h" },
		);
		expect(flat.output.usage.cost.cacheWrite).toBeCloseTo(0.002);
	});

	it.each([
		{ reason: "end_turn", expected: "stop" },
		{ reason: "tool_use", expected: "toolUse" },
		{ reason: "max_tokens", expected: "length" },
		{ reason: "pause_turn", expected: "stop" },
		{ reason: "stop_sequence", expected: "stop" },
		{ reason: "refusal", expected: "error" },
		{ reason: "sensitive", expected: "error" },
	])("maps stop_reason $reason to $expected", async ({ reason, expected }) => {
		expect(mapAnthropicStopReason(reason)).toBe(expected);
		const { output } = await run([messageStart(), messageDelta(reason), messageStop]);
		expect(output.stopReason).toBe(expected);
		// The raw reason is kept only when it maps to an error, for the failure message.
		expect(output.stopReasonRaw).toBe(expected === "error" ? reason : undefined);
	});

	it("leaves the stop reason alone when message_delta carries none", async () => {
		const { output } = await run([messageStart(), messageDelta(null), messageStop]);
		expect(output.stopReason).toBe("stop");
	});

	it("throws on an unknown stop reason", async () => {
		expect(() => mapAnthropicStopReason("brand_new_reason")).toThrow("Unhandled stop reason: brand_new_reason");
		await expect(run([messageStart(), messageDelta("brand_new_reason")])).rejects.toThrow(
			"Unhandled stop reason: brand_new_reason",
		);
	});

	it("ignores block types and deltas it does not render", async () => {
		const { output, pushed } = await run([
			messageStart(),
			blockStart(0, { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }),
			blockDelta(0, { type: "input_json_delta", partial_json: '{"query":"x"}' }),
			blockStop(0),
			blockStart(1, { type: "text", text: "" }),
			blockDelta(1, { type: "citations_delta", citation: {} }),
			blockDelta(1, { type: "text_delta", text: "ok" }),
			blockStop(1),
			messageDelta("end_turn"),
			messageStop,
		]);
		expect(output.content).toEqual([{ type: "text", text: "ok" }]);
		expect(types(pushed)).toEqual(["text_start:0", "text_delta:0", "text_end:0"]);
	});

	it("propagates an error thrown mid-stream and leaves a partial message the caller can clean", async () => {
		const failure = new Error("overloaded_error: Overloaded");
		async function* failing(): AsyncGenerator<AnthropicStreamEvent> {
			yield* iterate(
				raw([
					messageStart(),
					blockStart(0, { type: "text", text: "" }),
					blockDelta(0, { type: "text_delta", text: "partial" }),
					blockStart(1, { type: "tool_use", id: "toolu_x", name: "read", input: {} }),
					blockDelta(1, { type: "input_json_delta", partial_json: '{"path":"a' }),
				]),
			);
			throw failure;
		}

		const output = newOutput();
		const { stream, events: pushed } = recordingStream();
		await expect(mapAnthropicStreamEvents(failing(), output, stream, model)).rejects.toBe(failure);

		expect(output.stopReason).toBe("stop");
		expect(types(pushed)).toEqual(["text_start:0", "text_delta:0", "toolcall_start:1", "toolcall_delta:1"]);
		expect(hasScratch(output)).toBe(true);

		clearAnthropicStreamScratch(output);
		expect(hasScratch(output)).toBe(false);
		expect(output.content).toEqual([
			{ type: "text", text: "partial" },
			{ type: "toolCall", id: "toolu_x", name: "read", arguments: { path: "a" } },
		]);
	});

	it("consumes events unwrapped from Claude Agent SDK stream_event messages", async () => {
		const sdkMessages = raw([
			messageStart(),
			blockStart(0, { type: "text", text: "" }),
			blockDelta(0, { type: "text_delta", text: "from the SDK" }),
			blockStop(0),
			messageDelta("end_turn"),
			messageStop,
		]).map((event) => ({
			type: "stream_event" as const,
			event,
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000000",
			session_id: "session",
		}));
		async function* unwrap(): AsyncGenerator<AnthropicStreamEvent> {
			for (const message of sdkMessages) {
				if (message.type === "stream_event") yield message.event;
			}
		}

		const output = newOutput();
		const { stream } = recordingStream();
		await mapAnthropicStreamEvents(unwrap(), output, stream, model);
		expect(output.content).toEqual([{ type: "text", text: "from the SDK" }]);
		expect(output.stopReason).toBe("stop");
	});

	it("produces the same message as streamAnthropic for the same events", async () => {
		const events = [
			messageStart({
				input_tokens: 30,
				cache_read_input_tokens: 5,
				cache_creation_input_tokens: 1000,
				cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 },
			}),
			blockStart(0, { type: "thinking", thinking: "", signature: "" }),
			blockDelta(0, { type: "thinking_delta", thinking: "Plan." }),
			blockDelta(0, { type: "signature_delta", signature: "sig" }),
			blockStop(0),
			blockStart(1, { type: "tool_use", id: "toolu_1", name: "read", input: {} }),
			blockDelta(1, { type: "input_json_delta", partial_json: '{"path":' }),
			blockDelta(1, { type: "input_json_delta", partial_json: '"a.ts"}' }),
			blockStop(1),
			messageDelta("tool_use", { input_tokens: 30, output_tokens: 20, cache_creation_input_tokens: 1000 }),
			messageStop,
		];
		const body = events.map(
			(event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n`,
		);
		const response = new Response(body.join("\n"), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const client = { messages: { create: () => ({ asResponse: async () => response }) } } as unknown as Anthropic;

		const viaProvider = streamAnthropic(
			model,
			{ messages: [{ role: "user", content: "Read a.ts", timestamp: 0 }] },
			{ client },
		);
		const providerEvents: AssistantMessageEvent[] = [];
		for await (const event of viaProvider) providerEvents.push(event);
		const providerMessage = await viaProvider.result();

		// streamAnthropic's default "short" retention sends a 5m cache_control on a standard-priced Claude.
		const { output, pushed } = await run(events, { cacheWriteTtl: "5m" });

		expect(output.content).toEqual(providerMessage.content);
		expect(output.usage).toEqual(providerMessage.usage);
		expect(output.stopReason).toBe(providerMessage.stopReason);
		expect(output.responseId).toBe(providerMessage.responseId);
		expect(["start", ...types(pushed), "done"]).toEqual(types(providerEvents));
	});
});
