/**
 * Claude Code's own model use on the Claude plan route: what a query's `result.modelUsage` counts beyond the requests
 * Relay streamed (the CLI's internal calls, requests it answered itself). It is metered here, per query, from the raw
 * frames, and attached to the next AssistantMessage of the same call path as a `claude_plan_sdk_overhead` diagnostic.
 * It is never added to the message's own `usage`, so goal and autonomous budgets (which read `usage`) leave it out,
 * while the session file (`sdk_overhead_usage`), telemetry, account usage and the queue's spend read the diagnostic.
 */
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	appendAssistantMessageDiagnostic,
	calculateCost,
	createAssistantMessageEventStream,
	type Model,
	type Usage,
} from "@relay/ai";
import type { ClaudeRuntime, ConversationPort } from "./port.js";
import type { SdkMessage, SdkModelUsage, SdkPartialAssistantMessage, SdkResultMessage, SdkUsage } from "./sdk-types.js";

/** The AssistantMessage diagnostic that carries a call's overhead usage. */
export const CLAUDE_PLAN_OVERHEAD_DIAGNOSTIC = "claude_plan_sdk_overhead";
/** The session-file custom entry AgentSession writes for it. */
export const SDK_OVERHEAD_USAGE_ENTRY = "sdk_overhead_usage";

export interface OverheadTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

const ZERO = (): OverheadTokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const BUCKETS = ["input", "output", "cacheRead", "cacheWrite"] as const;

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isEmpty(tokens: OverheadTokens): boolean {
	return BUCKETS.every((bucket) => tokens[bucket] === 0);
}

/** Overhead not yet attached to a message. */
export class ClaudePlanOverheadAccumulator {
	private pending = ZERO();

	add(tokens: OverheadTokens): void {
		for (const bucket of BUCKETS) this.pending[bucket] += tokens[bucket];
	}

	/** What has accrued since the last drain, or undefined when nothing has. */
	drain(): OverheadTokens | undefined {
		if (isEmpty(this.pending)) return undefined;
		const drained = this.pending;
		this.pending = ZERO();
		return drained;
	}
}

/**
 * Meters one query: the main-loop requests it streamed (stream_event frames with no parent tool use, sized as
 * mapAnthropicStreamEvents sizes them), against `result.modelUsage`, which is cumulative over the query.
 */
export class ClaudePlanOverheadMeter {
	private streamed = ZERO();
	private inFlight: OverheadTokens | undefined;
	private reported = ZERO();

	/** Feeds one frame; returns the overhead a `result` frame adds since the last one, if any. */
	observe(message: SdkMessage): OverheadTokens | undefined {
		if (message.type === "stream_event") {
			const partial = message as SdkPartialAssistantMessage;
			if (partial.parent_tool_use_id) return undefined;
			const event = partial.event;
			if (event.type === "message_start") {
				this.settle();
				const usage: Partial<SdkUsage> = event.message?.usage ?? {};
				this.inFlight = {
					input: count(usage.input_tokens),
					output: count(usage.output_tokens),
					cacheRead: count(usage.cache_read_input_tokens),
					cacheWrite: count(usage.cache_creation_input_tokens),
				};
			} else if (event.type === "message_delta" && this.inFlight) {
				const usage = event.usage ?? {};
				if (usage.input_tokens != null) this.inFlight.input = count(usage.input_tokens);
				if (usage.output_tokens != null) this.inFlight.output = count(usage.output_tokens);
				if (usage.cache_read_input_tokens != null) this.inFlight.cacheRead = count(usage.cache_read_input_tokens);
				if (usage.cache_creation_input_tokens != null) {
					this.inFlight.cacheWrite = count(usage.cache_creation_input_tokens);
				}
			} else if (event.type === "message_stop") {
				this.settle();
			}
			return undefined;
		}
		if (message.type !== "result") return undefined;
		this.settle();
		const total = ZERO();
		const modelUsage = (message as SdkResultMessage).modelUsage;
		for (const usage of Object.values(modelUsage ?? {}) as Partial<SdkModelUsage>[]) {
			total.input += count(usage.inputTokens);
			total.output += count(usage.outputTokens);
			total.cacheRead += count(usage.cacheReadInputTokens);
			total.cacheWrite += count(usage.cacheCreationInputTokens);
		}
		const delta = ZERO();
		for (const bucket of BUCKETS) {
			const overhead = Math.max(0, total[bucket] - this.streamed[bucket]);
			delta[bucket] = Math.max(0, overhead - this.reported[bucket]);
			this.reported[bucket] += delta[bucket];
		}
		return isEmpty(delta) ? undefined : delta;
	}

	private settle(): void {
		if (!this.inFlight) return;
		for (const bucket of BUCKETS) this.streamed[bucket] += this.inFlight[bucket];
		this.inFlight = undefined;
	}
}

async function* metered(
	messages: AsyncIterable<SdkMessage>,
	sink: ClaudePlanOverheadAccumulator,
): AsyncGenerator<SdkMessage> {
	const meter = new ClaudePlanOverheadMeter();
	for await (const message of messages) {
		const overhead = meter.observe(message);
		if (overhead) sink.add(overhead);
		yield message;
	}
}

/** Where a tapped runtime's overhead goes: the live conversation's, and a one-shot call's. */
export interface ClaudePlanOverheadSinks {
	conversation: ClaudePlanOverheadAccumulator;
	oneShot: ClaudePlanOverheadAccumulator;
}

/** The runtime with every query's frames metered into `sinks`. */
export function tapClaudePlanOverhead(runtime: ClaudeRuntime, sinks: ClaudePlanOverheadSinks): ClaudeRuntime {
	return {
		startConversation(options) {
			const port = runtime.startConversation(options);
			const messages = metered(port.messages, sinks.conversation);
			const tapped: ConversationPort = {
				messages,
				send: (message) => port.send(message),
				interrupt: () => port.interrupt(),
				setModel: (model) => port.setModel(model),
				applyFlagSettings: (settings) => port.applyFlagSettings(settings),
				close: () => port.close(),
				get closed() {
					return port.closed;
				},
			};
			return tapped;
		},
		runOnce(options) {
			return metered(runtime.runOnce(options), sinks.oneShot);
		},
	};
}

/** The overhead tokens as a priced Usage, at `model`'s list price. */
export function overheadUsage(model: Model<any>, tokens: OverheadTokens): Usage {
	const usage: Usage = {
		...tokens,
		totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

/**
 * Passes `inner` through, attaching what `sink` accrued by the time the call ends to its final message. Overhead that
 * accrues after (a parked turn's `result` arrives in a later call) goes on the next call's message.
 */
export function attachClaudePlanOverhead(
	inner: AssistantMessageEventStream,
	model: Model<any>,
	sink: ClaudePlanOverheadAccumulator,
): AssistantMessageEventStream {
	const outer = createAssistantMessageEventStream();
	const attach = (message: AssistantMessage) => {
		const tokens = sink.drain();
		if (!tokens) return;
		appendAssistantMessageDiagnostic(message, {
			type: CLAUDE_PLAN_OVERHEAD_DIAGNOSTIC,
			timestamp: Date.now(),
			details: { usage: overheadUsage(model, tokens) },
		});
	};
	void (async () => {
		for await (const event of inner) {
			if (event.type === "done") attach(event.message);
			else if (event.type === "error") attach(event.error);
			outer.push(event);
		}
		outer.end();
	})();
	return outer;
}

function isUsage(value: unknown): value is Usage {
	if (!value || typeof value !== "object") return false;
	const usage = value as Partial<Usage>;
	return (
		typeof usage.input === "number" &&
		typeof usage.output === "number" &&
		typeof usage.cacheRead === "number" &&
		typeof usage.cacheWrite === "number" &&
		typeof usage.cost?.total === "number"
	);
}

/** The Claude Code overhead a message carries, or undefined. */
export function claudePlanOverheadUsage(message: Pick<AssistantMessage, "diagnostics">): Usage | undefined {
	const usage = message.diagnostics?.find((diagnostic) => diagnostic.type === CLAUDE_PLAN_OVERHEAD_DIAGNOSTIC)?.details
		?.usage;
	return isUsage(usage) ? usage : undefined;
}
