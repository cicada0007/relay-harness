/**
 * The one-shot path: a provider call with no tools (compaction and branch summaries, the Decider's askForJson, refine,
 * the daemon's status summarizer, unstick, the side question) runs as one ephemeral Claude Code query: no tools, no
 * MCP, one model turn, nothing persisted (port.ts runOnce). Relay's system prompt goes as is.
 *
 * A single message goes as is. A longer context (a Decider retry, a side question over the whole conversation) cannot
 * be replayed as turns in an ephemeral query, so the earlier messages are rendered as a transcript with
 * serializeConversation, the same rendering compaction uses, and sent with the last message.
 *
 * Output goes through packages/ai's Anthropic stream mapper (Claude Code forwards the raw Messages API events as
 * `stream_event` frames), so the AssistantMessage is built exactly as the anthropic provider builds it; failures go
 * through errors.ts into the same StreamFailureError shape.
 */

import {
	type AnthropicStreamEvent,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	clearAnthropicStreamScratch,
	createAssistantMessageEventStream,
	formatStreamFailureMessage,
	type Message,
	type Model,
	mapAnthropicStreamEvents,
	recordStreamFailure,
	type SimpleStreamOptions,
	StreamFailureError,
	streamFailureFromStopReason,
} from "@relay/ai";
import { serializeConversation } from "../compaction/utils.js";
import { claudeReadingFromEvent } from "../plan-usage/claude.js";
import { reportPlanReading } from "../plan-usage/store.js";
import {
	type ClaudePlanError,
	classifyClaudePlanResult,
	classifyRateLimitEvent,
	claudeCodeExitError,
	claudePlanErrorToStreamFailure,
} from "./errors.js";
import type { ClaudePlanStreamDeps } from "./live.js";
import type {
	SdkAssistantMessage,
	SdkMessage,
	SdkPartialAssistantMessage,
	SdkResultMessage,
	SdkUserContentBlock,
} from "./port.js";
import { claudePlanThinking } from "./thinking.js";

/** Wraps the earlier messages of a multi-message one-shot call. */
export const ONE_SHOT_TRANSCRIPT_TAG = "conversation_so_far";

/** A Relay user message's content as Messages API content blocks. */
function userBlocks(content: Extract<Message, { role: "user" }>["content"]): string | SdkUserContentBlock[] {
	if (typeof content === "string") return content;
	return content.map(
		(block): SdkUserContentBlock =>
			block.type === "text"
				? { type: "text", text: block.text }
				: { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } },
	);
}

/**
 * The single user message a one-shot query sends for a context. One user message goes as is; otherwise every message
 * but the last becomes a `<conversation_so_far>` transcript, followed by the last message's own blocks.
 */
export function buildOneShotPrompt(messages: readonly Message[]): string | SdkUserContentBlock[] {
	const last = messages[messages.length - 1];
	if (!last) throw new Error("A Claude plan call needs at least one message.");
	if (messages.length === 1 && last.role === "user") return userBlocks(last.content);
	const earlier = last.role === "user" ? messages.slice(0, -1) : messages;
	const transcript = `<${ONE_SHOT_TRANSCRIPT_TAG}>\n${serializeConversation([...earlier])}\n</${ONE_SHOT_TRANSCRIPT_TAG}>`;
	if (last.role !== "user") return transcript;
	const tail = userBlocks(last.content);
	if (typeof tail === "string") return `${transcript}\n\n${tail}`;
	return [{ type: "text", text: transcript }, ...tail];
}

export function emptyClaudePlanOutput(model: Model<Api>): AssistantMessage {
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
		timestamp: Date.now(),
	};
}

interface TurnState {
	result?: SdkResultMessage;
	lastAssistant?: SdkAssistantMessage;
	rateLimit?: ClaudePlanError;
}

/**
 * The raw stream events of the turn's first model request, read off the SDK messages; the rest of the turn (its
 * `assistant` frames, any `rate_limit_event`, the `result`) is recorded in `state` while the iterable is drained.
 */
async function* firstRequestEvents(
	messages: AsyncIterable<SdkMessage>,
	state: TurnState,
): AsyncGenerator<AnthropicStreamEvent> {
	let phase: "before" | "streaming" | "done" = "before";
	for await (const message of messages) {
		switch (message.type) {
			case "stream_event": {
				const partial = message as SdkPartialAssistantMessage;
				if (partial.parent_tool_use_id) break;
				if (phase === "before" && partial.event.type === "message_start") phase = "streaming";
				if (phase !== "streaming") break;
				yield partial.event as AnthropicStreamEvent;
				if (partial.event.type === "message_stop") phase = "done";
				break;
			}
			case "assistant":
				if (!(message as SdkAssistantMessage).parent_tool_use_id)
					state.lastAssistant = message as SdkAssistantMessage;
				break;
			case "rate_limit_event":
				state.rateLimit = classifyRateLimitEvent(message) ?? state.rateLimit;
				// D-107: a one-shot call on the plan keeps the plan meter current too.
				reportPlanReading(claudeReadingFromEvent(message, Date.now()));
				break;
			case "result":
				state.result = message as SdkResultMessage;
				break;
			default:
				break;
		}
	}
}

/** Thrown for a turn Claude Code ended as interrupted, so the catch reports it as aborted. */
class ClaudePlanAbortError extends Error {
	constructor() {
		super("Request was aborted");
		this.name = "ClaudePlanAbortError";
	}
}

/** The one-shot provider stream. Never throws: every failure ends the stream with an `error` event. */
export function streamClaudePlanOneShot(
	model: Model<Api>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	deps: ClaudePlanStreamDeps,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const signal = options?.signal;

	(async () => {
		const output = emptyClaudePlanOutput(model);
		const state: TurnState = {};
		try {
			const prompt = buildOneShotPrompt(context.messages);
			const { runtime } = await deps.loadRuntime(signal);
			signal?.throwIfAborted();
			const { thinking, effort, maxOutputTokens } = claudePlanThinking(model, {
				reasoning: options?.reasoning,
				thinkingBudgets: options?.thinkingBudgets,
				maxTokens: options?.maxTokens,
			});
			const messages = runtime.runOnce({
				model: model.id,
				systemPrompt: context.systemPrompt ?? "",
				cwd: deps.workspaceDir(),
				env: deps.buildEnv({ maxOutputTokens }),
				prompt,
				...(thinking ? { thinking } : {}),
				...(effort ? { effort } : {}),
				...(signal ? { signal } : {}),
				...(deps.stderr ? { stderr: deps.stderr } : {}),
			});
			stream.push({ type: "start", partial: output });

			await mapAnthropicStreamEvents(firstRequestEvents(messages, state), output, stream, model);
			if (signal?.aborted) throw new ClaudePlanAbortError();

			const failure = state.result
				? classifyClaudePlanResult(state.result, state.lastAssistant, state.rateLimit)
				: ({ kind: "unknown", message: "Claude Code ended before finishing the turn." } as ClaudePlanError);
			if (failure?.kind === "aborted") throw new ClaudePlanAbortError();
			if (failure) throw claudePlanErrorToStreamFailure(failure);
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw streamFailureFromStopReason(output.stopReasonRaw);
			}

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (thrown) {
			// Claude Code that exits at once because it is too old to run: the typed result it wrote first
			// (startup_failure_reason), or the SDK's exit error, which carries its stderr.
			const typed = state.result ? classifyClaudePlanResult(state.result, state.lastAssistant) : undefined;
			const tooOld =
				thrown instanceof StreamFailureError || thrown instanceof ClaudePlanAbortError
					? undefined
					: typed?.kind === "version_too_old"
						? typed
						: claudeCodeExitError(thrown instanceof Error ? thrown.message : String(thrown));
			const error = tooOld ? claudePlanErrorToStreamFailure(tooOld) : thrown;
			clearAnthropicStreamScratch(output);
			const aborted = signal?.aborted === true || error instanceof ClaudePlanAbortError;
			output.stopReason = aborted ? "aborted" : "error";
			output.errorMessage = aborted ? "Request was aborted" : formatStreamFailureMessage(error);
			recordStreamFailure(model, output, error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}
