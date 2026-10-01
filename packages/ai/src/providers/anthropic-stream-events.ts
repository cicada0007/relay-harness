/**
 * Maps raw Anthropic Messages API stream events onto an AssistantMessage and
 * the AssistantMessageEventStream protocol.
 *
 * The input is the sequence of already-parsed stream events
 * (`message_start`, `content_block_start|delta|stop`, `message_delta`,
 * `message_stop`) exactly as `@anthropic-ai/sdk` yields them. This is shared by
 * the `anthropic-messages` provider (which decodes the SSE body itself) and by
 * anything that receives the same events from elsewhere, e.g. the `.event`
 * field of a Claude Agent SDK `stream_event` message.
 */
import type { BetaRawMessageStreamEvent } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages.js";
import { type AnthropicCacheDuration, getAnthropicCacheWriteCost } from "../cache-pricing.js";
import { calculateCost } from "../models.js";
import type { AssistantMessage, Model, StopReason, TextContent, ThinkingContent, ToolCall } from "../types.js";
import type { AssistantMessageEventStream } from "../utils/event-stream.js";
import { parseStreamingJson } from "../utils/json-parse.js";

/** One parsed Messages API stream event (standard or beta shape). */
export type AnthropicStreamEvent = RawMessageStreamEvent | BetaRawMessageStreamEvent;

export interface AnthropicStreamEventsOptions {
	/**
	 * Rename a streamed `tool_use` block's name before it is stored on the tool
	 * call (the OAuth path maps Claude Code tool casing back to the caller's
	 * tool names). Defaults to the name as streamed.
	 */
	mapToolName?: (name: string) => string;
	/**
	 * Prompt-cache TTL the request was sent with. Set it only when the model uses
	 * Anthropic's standard cache pricing; cache writes are then costed at the
	 * TTL's rate, refined by `message_start`'s `cache_creation` breakdown.
	 * When omitted, `calculateCost` uses the model's catalogue cacheWrite rate.
	 */
	cacheWriteTtl?: AnthropicCacheDuration;
}

/** Content blocks carry the event `index` (and tool calls a JSON scratch buffer) while streaming. */
type StreamingBlock = (ThinkingContent | TextContent | (ToolCall & { partialJson: string })) & { index: number };

/** Map an Anthropic `stop_reason` to Relay's StopReason. Throws on unknown values. */
export function mapAnthropicStopReason(reason: string): StopReason {
	switch (reason) {
		case "end_turn":
			return "stop";
		case "max_tokens":
			return "length";
		case "tool_use":
			return "toolUse";
		case "refusal":
			return "error";
		case "pause_turn": // Stop is good enough -> resubmit
			return "stop";
		case "stop_sequence":
			return "stop"; // We don't supply stop sequences, so this should never happen
		case "sensitive": // Content flagged by safety filters (not yet in SDK types)
			return "error";
		default:
			// Handle unknown stop reasons gracefully (API may add new values)
			throw new Error(`Unhandled stop reason: ${reason}`);
	}
}

/**
 * Remove the streaming-only fields (`index`, `partialJson`) from every block.
 * Call it when a stream fails part-way, so a partial message never persists them.
 */
export function clearAnthropicStreamScratch(output: AssistantMessage): void {
	for (const block of output.content) {
		delete (block as { index?: number }).index;
		// partialJson is only a streaming scratch buffer; never persist it.
		delete (block as { partialJson?: string }).partialJson;
	}
}

/**
 * Consume `events`, filling `output` (content, usage, cost, responseId,
 * stopReason/stopReasonRaw) and pushing the matching *_start/_delta/_end events
 * to `stream`. It does not push `start`, `done` or `error` and does not end the
 * stream: the caller owns the message lifecycle. Errors thrown by the iterable
 * (or by an unknown stop reason) propagate unchanged, leaving `output` partial;
 * pair it with {@link clearAnthropicStreamScratch} in the caller's catch.
 */
export async function mapAnthropicStreamEvents(
	events: AsyncIterable<AnthropicStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<any>,
	options: AnthropicStreamEventsOptions = {},
): Promise<void> {
	const { mapToolName, cacheWriteTtl } = options;
	let cacheWriteCost = cacheWriteTtl ? getAnthropicCacheWriteCost(model.cost.input, cacheWriteTtl) : undefined;
	const blocks = output.content as StreamingBlock[];

	for await (const event of events) {
		if (event.type === "message_start") {
			output.responseId = event.message.id;
			// Capture initial token usage from message_start event
			// This ensures we have input token counts even if the stream is aborted early
			output.usage.input = event.message.usage.input_tokens || 0;
			output.usage.output = event.message.usage.output_tokens || 0;
			output.usage.cacheRead = event.message.usage.cache_read_input_tokens || 0;
			output.usage.cacheWrite = event.message.usage.cache_creation_input_tokens || 0;
			output.usage.totalTokens =
				output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
			if (cacheWriteTtl) {
				cacheWriteCost = getAnthropicCacheWriteCost(
					model.cost.input,
					cacheWriteTtl,
					event.message.usage.cache_creation,
				);
			}
			calculateCost(model, output.usage, cacheWriteCost === undefined ? undefined : { cacheWrite: cacheWriteCost });
		} else if (event.type === "content_block_start") {
			if (event.content_block.type === "text") {
				const block: StreamingBlock = {
					type: "text",
					text: "",
					index: event.index,
				};
				output.content.push(block);
				stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
			} else if (event.content_block.type === "thinking") {
				const block: StreamingBlock = {
					type: "thinking",
					thinking: "",
					thinkingSignature: "",
					index: event.index,
				};
				output.content.push(block);
				stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
			} else if (event.content_block.type === "redacted_thinking") {
				const block: StreamingBlock = {
					type: "thinking",
					thinking: "[Reasoning redacted]",
					thinkingSignature: event.content_block.data,
					redacted: true,
					index: event.index,
				};
				output.content.push(block);
				stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
			} else if (event.content_block.type === "tool_use") {
				const block: StreamingBlock = {
					type: "toolCall",
					id: event.content_block.id,
					name: mapToolName ? mapToolName(event.content_block.name) : event.content_block.name,
					arguments: (event.content_block.input as Record<string, any>) ?? {},
					partialJson: "",
					index: event.index,
				};
				output.content.push(block);
				stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
			}
		} else if (event.type === "content_block_delta") {
			if (event.delta.type === "text_delta") {
				const index = blocks.findIndex((b) => b.index === event.index);
				const block = blocks[index];
				if (block && block.type === "text") {
					block.text += event.delta.text;
					stream.push({
						type: "text_delta",
						contentIndex: index,
						delta: event.delta.text,
						partial: output,
					});
				}
			} else if (event.delta.type === "thinking_delta") {
				const index = blocks.findIndex((b) => b.index === event.index);
				const block = blocks[index];
				if (block && block.type === "thinking") {
					block.thinking += event.delta.thinking;
					stream.push({
						type: "thinking_delta",
						contentIndex: index,
						delta: event.delta.thinking,
						partial: output,
					});
				}
			} else if (event.delta.type === "input_json_delta") {
				const index = blocks.findIndex((b) => b.index === event.index);
				const block = blocks[index];
				if (block && block.type === "toolCall") {
					block.partialJson += event.delta.partial_json;
					block.arguments = parseStreamingJson(block.partialJson);
					stream.push({
						type: "toolcall_delta",
						contentIndex: index,
						delta: event.delta.partial_json,
						partial: output,
					});
				}
			} else if (event.delta.type === "signature_delta") {
				const index = blocks.findIndex((b) => b.index === event.index);
				const block = blocks[index];
				if (block && block.type === "thinking") {
					block.thinkingSignature = block.thinkingSignature || "";
					block.thinkingSignature += event.delta.signature;
				}
			}
		} else if (event.type === "content_block_stop") {
			const index = blocks.findIndex((b) => b.index === event.index);
			const block = blocks[index];
			if (block) {
				delete (block as any).index;
				if (block.type === "text") {
					stream.push({
						type: "text_end",
						contentIndex: index,
						content: block.text,
						partial: output,
					});
				} else if (block.type === "thinking") {
					stream.push({
						type: "thinking_end",
						contentIndex: index,
						content: block.thinking,
						partial: output,
					});
				} else if (block.type === "toolCall") {
					block.arguments = parseStreamingJson(block.partialJson);
					// Finalize in-place and strip the scratch buffer so replay only
					// carries parsed arguments.
					delete (block as { partialJson?: string }).partialJson;
					stream.push({
						type: "toolcall_end",
						contentIndex: index,
						toolCall: block,
						partial: output,
					});
				}
			}
		} else if (event.type === "message_delta") {
			if (event.delta.stop_reason) {
				output.stopReason = mapAnthropicStopReason(event.delta.stop_reason);
				if (output.stopReason === "error") {
					output.stopReasonRaw = event.delta.stop_reason;
				}
			}
			// Only update usage fields if present (not null).
			// Preserves input_tokens from message_start when proxies omit it in message_delta.
			if (event.usage.input_tokens != null) {
				output.usage.input = event.usage.input_tokens;
			}
			if (event.usage.output_tokens != null) {
				output.usage.output = event.usage.output_tokens;
			}
			if (event.usage.cache_read_input_tokens != null) {
				output.usage.cacheRead = event.usage.cache_read_input_tokens;
			}
			if (event.usage.cache_creation_input_tokens != null) {
				output.usage.cacheWrite = event.usage.cache_creation_input_tokens;
			}
			output.usage.totalTokens =
				output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
			calculateCost(model, output.usage, cacheWriteCost === undefined ? undefined : { cacheWrite: cacheWriteCost });
		}
	}
}
