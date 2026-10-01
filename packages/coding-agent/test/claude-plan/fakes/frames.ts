import { randomUUID } from "node:crypto";
import type {
	SdkApiMessage,
	SdkAssistantContentBlock,
	SdkAssistantMessage,
	SdkMessage,
	SdkPartialAssistantMessage,
	SdkRawStreamEvent,
	SdkResultMessage,
	SdkUsage,
} from "../../../src/core/claude-plan/port.js";

/** One content block of a scripted model reply. */
export type ScriptedBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string; signature: string }
	| { type: "redacted_thinking"; data: string }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

export interface ScriptedReply {
	content: ScriptedBlock[];
	/** Defaults to "tool_use" when any block is a tool_use, else "end_turn". */
	stopReason?: string;
	id?: string;
	model?: string;
	usage?: Partial<SdkUsage>;
	/** Split text, thinking and tool input into deltas of at most this many characters. */
	chunkSize?: number;
}

const DEFAULT_USAGE = {
	input_tokens: 12,
	output_tokens: 5,
	cache_creation_input_tokens: 0,
	cache_read_input_tokens: 0,
};

function chunks(text: string, size: number | undefined): string[] {
	if (!size || size <= 0 || text.length <= size) return [text];
	const out: string[] = [];
	for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
	return out;
}

export function stopReasonOf(reply: ScriptedReply): string {
	return reply.stopReason ?? (reply.content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn");
}

export function replyUsage(reply: ScriptedReply): SdkUsage {
	return { ...DEFAULT_USAGE, ...reply.usage } as SdkUsage;
}

/** The final Message object for a reply (what a non-streaming request returns). */
export function buildApiMessage(reply: ScriptedReply, fallbackModel: string): SdkApiMessage {
	return {
		id: reply.id ?? `msg_mock_${randomUUID().slice(0, 8)}`,
		type: "message",
		role: "assistant",
		model: reply.model ?? fallbackModel,
		content: reply.content.map((block) => ({ ...block })) as SdkAssistantContentBlock[],
		stop_reason: stopReasonOf(reply),
		stop_sequence: null,
		usage: replyUsage(reply),
	};
}

/** The exact Messages API streaming event sequence for a reply. */
export function buildStreamEvents(reply: ScriptedReply, fallbackModel: string): SdkRawStreamEvent[] {
	const usage = replyUsage(reply);
	const message = buildApiMessage(reply, fallbackModel);
	const events: SdkRawStreamEvent[] = [
		{
			type: "message_start",
			message: {
				...message,
				content: [],
				stop_reason: null,
				usage: { ...usage, output_tokens: 1 },
			},
		},
	];
	reply.content.forEach((block, index) => {
		switch (block.type) {
			case "text":
				events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
				for (const text of chunks(block.text, reply.chunkSize)) {
					events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
				}
				break;
			case "thinking":
				events.push({
					type: "content_block_start",
					index,
					content_block: { type: "thinking", thinking: "", signature: "" },
				});
				for (const thinking of chunks(block.thinking, reply.chunkSize)) {
					events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } });
				}
				events.push({
					type: "content_block_delta",
					index,
					delta: { type: "signature_delta", signature: block.signature },
				});
				break;
			case "redacted_thinking":
				events.push({
					type: "content_block_start",
					index,
					content_block: { type: "redacted_thinking", data: block.data },
				});
				break;
			case "tool_use":
				events.push({
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
				});
				for (const partial_json of chunks(JSON.stringify(block.input), reply.chunkSize)) {
					events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
				}
				break;
		}
		events.push({ type: "content_block_stop", index });
	});
	events.push({
		type: "message_delta",
		delta: { stop_reason: stopReasonOf(reply), stop_sequence: null },
		usage: { output_tokens: usage.output_tokens },
	});
	events.push({ type: "message_stop" });
	return events;
}

/** Server-sent-event wire text for a list of events. */
export function encodeSse(events: SdkRawStreamEvent[]): string {
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

/** Parse SSE wire text back into events (used by tests). */
export function decodeSse(text: string): SdkRawStreamEvent[] {
	const events: SdkRawStreamEvent[] = [];
	for (const frame of text.split("\n\n")) {
		const data = frame
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => line.slice(6))
			.join("\n");
		if (data) events.push(JSON.parse(data) as SdkRawStreamEvent);
	}
	return events;
}

export interface SdkTurnOptions {
	sessionId: string;
	model?: string;
	includePartialMessages?: boolean;
	/** Omit the trailing result message (a turn that stops on tool_use mid-loop). */
	withoutResult?: boolean;
	numTurns?: number;
}

/**
 * The SDK messages the CLI emits for one model request, in the order the spike
 * recorded from CLI 2.1.286: stream_event frames, with one `assistant` frame
 * per content block emitted just before that block's `content_block_stop`,
 * then (unless the turn continues) a `result`. The CLI's extra system frames
 * (status, thinking_tokens) are left out.
 */
export function buildSdkTurn(reply: ScriptedReply, options: SdkTurnOptions): SdkMessage[] {
	const model = options.model ?? "claude-sonnet-5-5";
	const message = buildApiMessage(reply, model);
	const out: SdkMessage[] = [];
	const partial = (event: SdkRawStreamEvent): SdkPartialAssistantMessage => ({
		type: "stream_event",
		event,
		parent_tool_use_id: null,
		uuid: randomUUID(),
		session_id: options.sessionId,
	});
	for (const event of buildStreamEvents(reply, model)) {
		if (event.type === "content_block_stop") {
			const block = message.content[event.index];
			const assistant: SdkAssistantMessage = {
				type: "assistant",
				message: { ...message, content: [block], stop_reason: null },
				parent_tool_use_id: null,
				uuid: randomUUID(),
				session_id: options.sessionId,
			};
			out.push(assistant);
		}
		if (options.includePartialMessages !== false) out.push(partial(event));
	}
	if (!options.withoutResult) out.push(buildResult(reply, options));
	return out;
}

export function buildResult(reply: ScriptedReply, options: SdkTurnOptions): SdkResultMessage {
	const model = options.model ?? "claude-sonnet-5-5";
	const usage = replyUsage(reply);
	const text = reply.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
	return {
		type: "result",
		subtype: "success",
		is_error: false,
		num_turns: options.numTurns ?? 1,
		duration_ms: 1,
		duration_api_ms: 1,
		stop_reason: stopReasonOf(reply),
		result: text,
		total_cost_usd: 0,
		usage,
		modelUsage: {
			[model]: {
				inputTokens: usage.input_tokens,
				outputTokens: usage.output_tokens,
				cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
				cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
				webSearchRequests: 0,
				costUSD: 0,
				contextWindow: 1_000_000,
				maxOutputTokens: 128_000,
			},
		},
		terminal_reason: "completed",
		uuid: randomUUID(),
		session_id: options.sessionId,
	};
}
