import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	type Message,
	type Model,
	type UserMessage,
} from "@relay/ai";
import { describe, expect, it } from "vitest";
import { agentLoop, runAgentLoop } from "../src/agent-loop.js";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage, StreamFn } from "../src/types.js";

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

function createAssistantMessage(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function createUserMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

function createContext(): AgentContext {
	return { systemPrompt: "You are helpful.", messages: [], tools: [] };
}

function createConfig(streamIdleTimeoutMs?: number): AgentLoopConfig {
	return { model: createModel(), convertToLlm: identityConverter, streamIdleTimeoutMs };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runToAssistant(
	config: AgentLoopConfig,
	streamFn: StreamFn,
	signal?: AbortSignal,
): Promise<AssistantMessage> {
	const stream = agentLoop([createUserMessage("Hello")], createContext(), config, signal, streamFn);
	for await (const _event of stream) {
	}
	const assistant = (await stream.result()).find((message) => message.role === "assistant");
	if (assistant?.role !== "assistant") throw new Error("no assistant message");
	return assistant;
}

describe("agent loop stream idle timeout", () => {
	it("stops a stream that goes silent after it starts, as a retryable error, and aborts the request", async () => {
		let requestSignal: AbortSignal | undefined;
		const streamFn: StreamFn = (_model, _context, options) => {
			requestSignal = options?.signal;
			const stream = new MockAssistantStream();
			queueMicrotask(() => stream.push({ type: "start", partial: createAssistantMessage("") }));
			return stream;
		};

		const assistant = await runToAssistant(createConfig(40), streamFn);

		expect(assistant.stopReason).toBe("error");
		expect(assistant.errorMessage).toBe("The model stream sent nothing for 40 ms, so the request was stopped");
		expect(assistant.diagnostics?.map((diagnostic) => diagnostic.type)).toEqual(["stream_idle_timeout"]);
		expect(requestSignal?.aborted).toBe(true);
	});

	it("stops a request that never sends its first event", async () => {
		const streamFn: StreamFn = () => new MockAssistantStream();

		const assistant = await runToAssistant(createConfig(40), streamFn);

		expect(assistant.stopReason).toBe("error");
		expect(assistant.content).toEqual([{ type: "text", text: "" }]);
	});

	it("does not stop a slow stream that keeps sending events", async () => {
		const streamFn: StreamFn = () => {
			const stream = new MockAssistantStream();
			void (async () => {
				const partial = createAssistantMessage("");
				stream.push({ type: "start", partial });
				for (let index = 0; index < 8; index++) {
					await sleep(15);
					stream.push({ type: "text_delta", contentIndex: 0, delta: "x", partial });
				}
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("xxxxxxxx") });
			})();
			return stream;
		};

		const assistant = await runToAssistant(createConfig(40), streamFn);

		expect(assistant.stopReason).toBe("stop");
		expect(assistant.content).toEqual([{ type: "text", text: "xxxxxxxx" }]);
	});

	it("does not count time spent in event listeners as silence", async () => {
		const streamFn: StreamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
			});
			return stream;
		};
		const events: AgentEvent[] = [];

		const messages = await runAgentLoop(
			[createUserMessage("Hello")],
			createContext(),
			createConfig(40),
			async (event) => {
				events.push(event);
				if (event.type === "message_start" && event.message.role === "assistant") await sleep(120);
			},
			undefined,
			streamFn,
		);

		const assistant = messages.find((message) => message.role === "assistant");
		expect(assistant?.role === "assistant" && assistant.stopReason).toBe("stop");
	});

	it("still ends as aborted when the caller aborts", async () => {
		const controller = new AbortController();
		const streamFn: StreamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				setTimeout(() => controller.abort(), 10);
			});
			return stream;
		};

		const assistant = await runToAssistant(createConfig(10_000), streamFn, controller.signal);

		expect(assistant.stopReason).toBe("aborted");
	});

	it("waits as long as the stream takes when no idle timeout is set", async () => {
		const streamFn: StreamFn = () => {
			const stream = new MockAssistantStream();
			void (async () => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				await sleep(80);
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("late") });
			})();
			return stream;
		};

		const assistant = await runToAssistant(createConfig(), streamFn);

		expect(assistant.stopReason).toBe("stop");
	});
});
