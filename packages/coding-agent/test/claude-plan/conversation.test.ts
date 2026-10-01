import { spawn } from "node:child_process";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	isContextOverflow,
	type Model,
	type SimpleStreamOptions,
	type ToolResultMessage,
	Type,
	type UserMessage,
} from "@relay/ai";
import { describe, expect, it } from "vitest";
import { STEER_STOP_REASON } from "../../src/core/claude-plan/conversation.js";
import {
	classifyClaudePlanResult,
	classifyRateLimitEvent,
	claudePlanErrorToStopReason,
} from "../../src/core/claude-plan/errors.js";
import {
	type ClaudePlanLiveDeps,
	claudePlanThinkingFor,
	planLiveTurn,
	streamClaudePlanLive,
} from "../../src/core/claude-plan/live.js";
import {
	killProcessTree,
	spawnClaudeProcessGroup,
	trackClaudeProcess,
} from "../../src/core/claude-plan/process-tree.js";
import {
	ClaudePlanConversationRegistry,
	closeClaudePlanConversation,
	getClaudePlanConversationRegistry,
} from "../../src/core/claude-plan/registry.js";
import type {
	SdkAssistantMessage,
	SdkMessage,
	SdkRateLimitEvent,
	SdkResultMessage,
} from "../../src/core/claude-plan/sdk-types.js";
import { FakeClaudeRuntime, type FakeConversationPort, type FakeStep } from "./fakes/fake-port.js";
import { buildResult, buildSdkTurn, type ScriptedReply } from "./fakes/frames.js";

const SESSION = "relay-session-1";
const SYSTEM = "You are Relay's agent. Use ipython.";

const MODEL: Model<any> = {
	id: "claude-sonnet-5-5",
	name: "Claude Sonnet 5.5 (Claude plan)",
	api: "claude-agent-sdk",
	provider: "claude-plan",
	baseUrl: "",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 1_000_000,
	maxTokens: 64_000,
};

const IPYTHON = {
	name: "ipython",
	description: "Run a Python cell in Relay's kernel.",
	parameters: Type.Object({ code: Type.String() }, { additionalProperties: false }),
};
const READ = { name: "read", description: "Read a file.", parameters: Type.Object({ path: Type.String() }) };

function user(text: string, image = false): UserMessage {
	return {
		role: "user",
		content: image
			? [
					{ type: "text", text },
					{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
				]
			: text,
		timestamp: Date.now(),
	};
}

function toolResult(toolCallId: string, text: string, options: { isError?: boolean; image?: boolean } = {}) {
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName: "ipython",
		content: [
			{ type: "text", text },
			...(options.image ? [{ type: "image" as const, data: "cG5n", mimeType: "image/png" }] : []),
		],
		isError: options.isError ?? false,
		timestamp: Date.now(),
	};
	return message;
}

const toolUse = (id: string, code: string, name = "ipython") => ({
	type: "tool_use" as const,
	id,
	name,
	input: name === "read" ? { path: code } : { code },
});
const text = (value: string): ScriptedReply => ({ content: [{ type: "text", text: value }] });

/** The frames of one request that stops on tool_use, in CLI 2.1.286's order: the first hosted handler is invoked
 * right after its `assistant` frame, before message_stop; later ones one at a time after the previous resolves. */
function toolRequest(reply: ScriptedReply, hosted: ReadonlySet<string> = new Set(["ipython", "read"])): FakeStep[] {
	const frames = buildSdkTurn(reply, { sessionId: SESSION, withoutResult: true });
	const uses = reply.content.filter(
		(block): block is ReturnType<typeof toolUse> => block.type === "tool_use" && hosted.has(block.name),
	);
	const [first, ...rest] = uses;
	const cut =
		frames.findIndex(
			(frame) =>
				frame.type === "assistant" && (frame.message.content[0] as { id?: string } | undefined)?.id === first.id,
		) + 1;
	const steps: FakeStep[] = [
		{ emit: frames.slice(0, cut) },
		{ callTool: { name: first.name, input: first.input, toolUseId: first.id, detach: true } },
		{ emit: frames.slice(cut) },
		{ awaitTools: true },
	];
	for (const use of rest) {
		steps.push(
			{ callTool: { name: use.name, input: use.input, toolUseId: use.id, detach: true } },
			{ awaitTools: true },
		);
	}
	return steps;
}

function finalRequest(reply: ScriptedReply, numTurns = 1): FakeStep {
	return { emit: buildSdkTurn(reply, { sessionId: SESSION, numTurns }) };
}

function resultFrame(overrides: Partial<SdkResultMessage>): SdkResultMessage {
	return { ...buildResult(text(""), { sessionId: SESSION }), ...overrides };
}

function apiErrorFrames(
	errorKind: SdkAssistantMessage["error"],
	message: string,
	status: number,
	terminal = "api_error",
) {
	const assistant: SdkAssistantMessage = {
		type: "assistant",
		message: {
			id: "msg_err",
			type: "message",
			role: "assistant",
			model: "<synthetic>",
			content: [{ type: "text", text: message }],
			stop_reason: "stop_sequence",
			stop_sequence: "",
			usage: { input_tokens: 0, output_tokens: 0 },
		},
		parent_tool_use_id: null,
		error: errorKind,
		uuid: "u-err",
		session_id: SESSION,
	};
	return [
		assistant,
		resultFrame({
			is_error: true,
			result: message,
			api_error_status: status,
			terminal_reason: terminal as SdkResultMessage["terminal_reason"],
		}),
	] satisfies SdkMessage[];
}

interface Harness {
	runtime: FakeClaudeRuntime;
	registry: ClaudePlanConversationRegistry;
	deps: ClaudePlanLiveDeps;
	port(index?: number): FakeConversationPort;
	turn(
		context: Context,
		options?: Partial<SimpleStreamOptions> & { onEvent?: (event: AssistantMessageEvent) => void; model?: Model<any> },
	): Promise<AssistantMessage>;
}

function harness(conversations: FakeStep[][], deps: Partial<ClaudePlanLiveDeps> = {}): Harness {
	const runtime = new FakeClaudeRuntime({ conversations });
	const registry = deps.registry ?? new ClaudePlanConversationRegistry();
	const fullDeps: ClaudePlanLiveDeps = {
		runtime: { runtime },
		childEnv: { CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" },
		cwd: "/tmp/rl-q/claude-plan-workspace",
		registry,
		...deps,
	};
	return {
		runtime,
		registry,
		deps: fullDeps,
		port: (index = 0) => runtime.conversations[index] as FakeConversationPort,
		async turn(context, options = {}) {
			const { onEvent, model, ...streamOptions } = options;
			const stream = streamClaudePlanLive(
				model ?? MODEL,
				context,
				{ sessionId: SESSION, ...streamOptions },
				fullDeps,
			);
			for await (const event of stream) onEvent?.(event);
			return stream.result();
		},
	};
}

function context(...messages: Context["messages"]): Context {
	return { systemPrompt: SYSTEM, tools: [IPYTHON], messages };
}

async function until(condition: () => boolean, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
	expect(condition()).toBe(true);
}

describe("claude-plan live conversation (turn pump)", () => {
	it("runs one tool call through Relay's loop: the handler parks until Relay delivers the result", async () => {
		const h = harness([
			[
				{ awaitUser: true },
				...toolRequest({ content: [{ type: "text", text: "Running." }, toolUse("toolu_1", "1 + 1")] }),
				{ postToolBatch: { onContinue: [finalRequest(text("It is 2."), 2)] } },
				{ awaitUser: true },
			],
		]);
		const ctx = context(user("What is 1 + 1?"));
		const first = await h.turn(ctx);

		expect(first.stopReason).toBe("toolUse");
		expect(first.api).toBe("claude-agent-sdk");
		expect(first.provider).toBe("claude-plan");
		expect(first.content.map((block) => block.type)).toEqual(["text", "toolCall"]);
		expect(first.content[1]).toMatchObject({ id: "toolu_1", name: "ipython", arguments: { code: "1 + 1" } });
		expect(h.registry.get(SESSION)?.state).toBe("parked");
		const port = h.port();
		expect(port.toolCalls).toHaveLength(1);
		expect(port.toolCalls[0].result).toBeUndefined();

		// What the port was started with: Relay's prompt and tools only, mcp__relay__* rules, an explicit long timeout.
		expect(port.options.systemPrompt).toBe(SYSTEM);
		expect(port.options.tools?.name).toBe("relay");
		expect(port.options.tools?.tools.map((tool) => tool.name)).toEqual(["ipython"]);
		expect(port.options.tools?.timeoutMs).toBeGreaterThanOrEqual(60 * 60 * 1000);
		expect(port.options.allowedTools).toEqual(["mcp__relay__ipython"]);
		expect(port.options.persistSession).toBe(false);
		expect(port.options.cwd).toBe("/tmp/rl-q/claude-plan-workspace");
		expect(port.sent).toHaveLength(1);
		expect(port.sent[0].message.content).toEqual([{ type: "text", text: "What is 1 + 1?" }]);

		ctx.messages.push(first, toolResult("toolu_1", "2", { isError: true, image: true }));
		const second = await h.turn(ctx);
		expect(port.toolCalls[0].result).toEqual({
			content: [
				{ type: "text", text: "2" },
				{ type: "image", data: "cG5n", mimeType: "image/png" },
			],
			isError: true,
		});
		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([{ type: "text", text: "It is 2." }]);
		expect(h.registry.get(SESSION)?.state).toBe("idle");
		expect(port.sent).toHaveLength(1);
		await h.registry.closeAll();
	});

	it("runs parallel tool calls: one Relay turn, results handed back in order to sequential handlers", async () => {
		const h = harness([
			[
				{ awaitUser: true },
				...toolRequest({ content: [toolUse("toolu_a", "a = 1"), toolUse("toolu_b", "README.md", "read")] }),
				{ postToolBatch: { onContinue: [finalRequest(text("Both ran."), 2)] } },
				{ awaitUser: true },
			],
		]);
		const ctx = { ...context(user("Do two things.")), tools: [IPYTHON, READ] };
		const first = await h.turn(ctx);
		expect(first.stopReason).toBe("toolUse");
		expect(first.content.filter((block) => block.type === "toolCall").map((block) => block.id)).toEqual([
			"toolu_a",
			"toolu_b",
		]);
		const port = h.port();
		expect(port.toolCalls).toHaveLength(1);

		ctx.messages.push(first, toolResult("toolu_a", "ok a"), {
			...toolResult("toolu_b", "# readme"),
			toolName: "read",
		});
		const second = await h.turn(ctx);
		expect(port.toolCalls.map((call) => [call.toolUseId, call.result?.content[0]])).toEqual([
			["toolu_a", { type: "text", text: "ok a" }],
			["toolu_b", { type: "text", text: "# readme" }],
		]);
		expect(second.content).toEqual([{ type: "text", text: "Both ran." }]);
		await h.registry.closeAll();
	});

	it("matches a handler without a tool-use id by name and input", async () => {
		const reply: ScriptedReply = { content: [toolUse("toolu_x", "print(1)")] };
		const frames = buildSdkTurn(reply, { sessionId: SESSION, withoutResult: true });
		const h = harness([
			[
				{ awaitUser: true },
				{ emit: frames },
				// The CLI stopped sending _meta: the broker falls back to order plus input.
				{ callTool: { name: "ipython", input: { code: "print(1)" }, detach: true } },
				{ awaitTools: true },
				{ postToolBatch: { onContinue: [finalRequest(text("Printed."), 2)] } },
				{ awaitUser: true },
			],
		]);
		const ctx = context(user("print 1"));
		const first = await h.turn(ctx);
		expect(first.stopReason).toBe("toolUse");
		ctx.messages.push(first, toolResult("toolu_x", "1"));
		const second = await h.turn(ctx);
		expect(h.port().toolCalls[0].result?.content).toEqual([{ type: "text", text: "1" }]);
		expect(second.content).toEqual([{ type: "text", text: "Printed." }]);
		await h.registry.closeAll();
	});

	it("delivers a steer that arrives while tools are parked as a real user turn (PostToolBatch stop, then a prompt)", async () => {
		const h = harness([
			[
				{ awaitUser: true },
				...toolRequest({ content: [toolUse("toolu_1", "long()")] }),
				{
					postToolBatch: {
						onStop: [{ emit: [resultFrame({ terminal_reason: "hook_stopped", num_turns: 1 })] }],
						onContinue: [finalRequest(text("WRONG: continued without the steer"))],
					},
				},
				{ awaitUser: true },
				finalRequest(text("Switching to the new plan.")),
				{ awaitUser: true },
			],
		]);
		const ctx = context(user("Run long()."));
		const first = await h.turn(ctx);
		ctx.messages.push(first, toolResult("toolu_1", "done"), user("Actually, use the new plan.", true));
		const second = await h.turn(ctx);

		const port = h.port();
		expect(port.hookOutputs).toEqual([{ continue: false, stopReason: STEER_STOP_REASON }]);
		expect(port.toolCalls[0].result?.content).toEqual([{ type: "text", text: "done" }]);
		expect(port.sent).toHaveLength(2);
		expect(port.sent[1].priority).toBeUndefined();
		expect(port.sent[1].message.content).toEqual([
			{ type: "text", text: "Actually, use the new plan." },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
		]);
		expect(second.content).toEqual([{ type: "text", text: "Switching to the new plan." }]);
		expect(h.registry.get(SESSION)?.state).toBe("idle");
		await h.registry.closeAll();
	});

	it("can deliver a steer mid-turn with priority 'next' instead", async () => {
		const h = harness(
			[
				[
					{ awaitUser: true },
					...toolRequest({ content: [toolUse("toolu_1", "long()")] }),
					{ postToolBatch: { onContinue: [finalRequest(text("Noted the steer."), 2)] } },
					{ awaitUser: true },
				],
			],
			{ steerDelivery: "mid-turn-system" },
		);
		const ctx = context(user("Run long()."));
		const first = await h.turn(ctx);
		ctx.messages.push(first, toolResult("toolu_1", "done"), user("Also print the time."));
		const second = await h.turn(ctx);
		const port = h.port();
		expect(port.sent[1]).toMatchObject({ priority: "next" });
		expect(port.hookOutputs).toEqual([{}]);
		expect(second.content).toEqual([{ type: "text", text: "Noted the steer." }]);
		await h.registry.closeAll();
	});

	it("aborts while streaming: interrupt, drain to the result, keep the conversation", async () => {
		const frames = buildSdkTurn(
			{ content: [{ type: "text", text: "A long answer" }], chunkSize: 4 },
			{
				sessionId: SESSION,
				withoutResult: true,
			},
		);
		const firstDelta = frames.findIndex(
			(frame) => frame.type === "stream_event" && frame.event.type === "content_block_delta",
		);
		const h = harness([
			[
				{ awaitUser: true },
				{ emit: frames.slice(0, firstDelta + 1) },
				{ awaitInterrupt: true },
				{
					emit: [resultFrame({ subtype: "success", is_error: false, terminal_reason: "aborted_streaming" })],
				},
				{ awaitUser: true },
				finalRequest(text("Fresh start.")),
				{ awaitUser: true },
			],
		]);
		const controller = new AbortController();
		const ctx = context(user("Write a lot."));
		const aborted = await h.turn(ctx, {
			signal: controller.signal,
			onEvent: (event) => {
				if (event.type === "text_delta") controller.abort();
			},
		});
		expect(aborted.stopReason).toBe("aborted");
		expect(aborted.content).toEqual([{ type: "text", text: "A lo" }]);
		const port = h.port();
		expect(port.interrupts).toBe(1);
		expect(port.closed).toBe(false);
		expect(h.registry.get(SESSION)?.state).toBe("idle");

		ctx.messages.push(aborted, user("Short, please."));
		const next = await h.turn(ctx);
		expect(next.content).toEqual([{ type: "text", text: "Fresh start." }]);
		await h.registry.closeAll();
	});

	it("aborts while a handler is parked: never resolves it to end the turn, discards it after the CLI gives up", async () => {
		const reply: ScriptedReply = { content: [toolUse("toolu_1", "sleep()")] };
		const steps = toolRequest(reply);
		const h = harness([
			[
				{ awaitUser: true },
				steps[0],
				steps[1],
				// message_stop is still in flight when Relay aborts.
				{ awaitInterrupt: true },
				{
					emit: [
						resultFrame({
							subtype: "error_during_execution",
							is_error: true,
							terminal_reason: "aborted_tools",
						}),
					],
				},
				{ awaitUser: true },
			],
		]);
		const controller = new AbortController();
		const pending = h.turn(context(user("sleep")), { signal: controller.signal });
		await until(() => (h.port()?.toolCalls.length ?? 0) === 1);
		expect(h.port().toolCalls[0].result).toBeUndefined();
		controller.abort();
		const aborted = await pending;
		expect(aborted.stopReason).toBe("aborted");
		const port = h.port();
		expect(port.interrupts).toBe(1);
		// Settled only after the interrupt's result, with an error the CLI drops.
		await until(() => port.toolCalls[0].result !== undefined);
		expect(port.toolCalls[0].result?.isError).toBe(true);
		expect(h.registry.get(SESSION)?.state).toBe("idle");
		expect(port.closed).toBe(false);
		await h.registry.closeAll();
	});

	it("closes the conversation when an interrupted turn does not end within the drain timeout", async () => {
		const frames = buildSdkTurn(text("stuck"), { sessionId: SESSION, withoutResult: true });
		const h = harness(
			[[{ awaitUser: true }, { emit: frames.slice(0, 3) }, { awaitInterrupt: true }, { awaitUser: true }]],
			{
				drainTimeoutMs: 50,
			},
		);
		const controller = new AbortController();
		const pending = h.turn(context(user("go")), { signal: controller.signal });
		await until(() => h.port()?.sent.length === 1);
		controller.abort();
		const aborted = await pending;
		expect(aborted.stopReason).toBe("aborted");
		expect(h.port().closed).toBe(true);
		expect(h.registry.get(SESSION)).toBeUndefined();
	});

	it("folds a tool the CLI answers itself into one AssistantMessage and never asks Relay to run it", async () => {
		const unknown: ScriptedReply = {
			content: [{ type: "text", text: "Let me use Bash." }, toolUse("toolu_bash", "ls", "Bash")],
			usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 },
		};
		const h = harness([
			[
				{ awaitUser: true },
				// No handler call: Bash is not Relay's, the CLI answers "No such tool available" and asks again.
				{ emit: buildSdkTurn(unknown, { sessionId: SESSION, withoutResult: true }) },
				finalRequest({ content: [{ type: "text", text: "No Bash here; done." }] }, 2),
				{ awaitUser: true },
			],
		]);
		const message = await h.turn(context(user("list files")));
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "text", text: "Let me use Bash." },
			{ type: "text", text: "No Bash here; done." },
		]);
		expect(h.port().toolCalls).toHaveLength(0);
		expect(message.usage).toMatchObject({ input: 112, output: 25, cacheRead: 7, cacheWrite: 3, totalTokens: 147 });
		expect(message.usage.cost.total).toBeGreaterThan(0);
		expect(message.diagnostics).toEqual([
			expect.objectContaining({
				type: "claude_plan_folded_turn",
				details: { requests: 2, cliAnsweredToolCalls: ["Bash"] },
			}),
		]);
		expect(h.registry.get(SESSION)?.foldedRequests).toBe(1);
		await h.registry.closeAll();
	});

	it("folds a max_tokens recovery request: summed usage, the served model as responseModel", async () => {
		const h = harness([
			[
				{ awaitUser: true },
				{
					emit: buildSdkTurn(
						{
							content: [{ type: "text", text: "Part one" }],
							stopReason: "max_tokens",
							model: "claude-sonnet-5-5-20260901",
						},
						{ sessionId: SESSION, withoutResult: true },
					),
				},
				finalRequest({ content: [{ type: "text", text: ", part two." }], model: "claude-sonnet-5-5-20260901" }, 2),
				{ awaitUser: true },
			],
		]);
		const message = await h.turn(context(user("Write it all.")));
		expect(message.stopReason).toBe("stop");
		expect(message.content.map((block) => (block.type === "text" ? block.text : ""))).toEqual([
			"Part one",
			", part two.",
		]);
		expect(message.responseModel).toBe("claude-sonnet-5-5-20260901");
		expect(message.usage).toMatchObject({ input: 24, output: 10 });
		await h.registry.closeAll();
	});

	it("maps CLI errors onto Relay's retry and quota signals", async () => {
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;
		const rateLimit: SdkRateLimitEvent = {
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" },
			uuid: "rl",
			session_id: SESSION,
		};
		const h = harness([
			[
				{ awaitUser: true },
				{
					emit: [
						rateLimit,
						...apiErrorFrames("rate_limit", "API Error: Request rejected (429) · rate limited", 429),
					],
				},
				{ awaitUser: true },
				{ emit: apiErrorFrames("invalid_request", "Prompt is too long", 400, "prompt_too_long") },
				{ awaitUser: true },
			],
		]);
		const ctx = context(user("hi"));
		const quota = await h.turn(ctx);
		expect(quota.stopReason).toBe("error");
		expect(quota.errorMessage).toContain("usage limit");
		expect(quota.errorMessage).toContain("rate limited");
		const failure = quota.diagnostics?.find((diagnostic) => diagnostic.type === "provider_stream_failure");
		expect(failure?.details).toMatchObject({ kind: "quota", status: 429, retryAt: resetsAt * 1000 });

		ctx.messages.push(quota, user("again"));
		const tooLong = await h.turn(ctx);
		expect(tooLong.stopReason).toBe("error");
		expect(isContextOverflow(tooLong, MODEL.contextWindow)).toBe(true);
		expect(tooLong.diagnostics?.find((d) => d.type === "provider_stream_failure")?.details).toMatchObject({
			kind: "invalid_request",
			status: 400,
		});
		expect(h.registry.get(SESSION)?.state).toBe("idle");
		await h.registry.closeAll();
	});

	it("applies a model or effort change to the next request with setModel and applyFlagSettings", async () => {
		const h = harness([
			[
				{ awaitUser: true },
				finalRequest(text("one")),
				{ awaitUser: true },
				finalRequest(text("two"), 1),
				{ awaitUser: true },
			],
		]);
		const ctx = context(user("first"));
		const first = await h.turn(ctx, { reasoning: "high" });
		const port = h.port();
		expect(port.options.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(port.options.effort).toBe("high");
		ctx.messages.push(first, user("second"));
		await h.turn(ctx, { reasoning: "low", model: { ...MODEL, id: "claude-opus-5-5" } });
		expect(port.models).toEqual(["claude-opus-5-5"]);
		expect(port.flagSettings).toEqual([{ effortLevel: "low" }]);
		expect(h.runtime.conversations).toHaveLength(1);
		await h.registry.closeAll();
	});

	it("caps streaming conversations without deadlocking a nested rlm tree, and LRU-closes idle ones", async () => {
		const registry = new ClaudePlanConversationRegistry({ maxStreaming: 1, softCap: 3 });
		const runtime = new FakeClaudeRuntime({
			conversations: [
				// parent: parks on its tool (an rlm child run)
				[{ awaitUser: true }, ...toolRequest({ content: [toolUse("toolu_rlm", "rlm()")] }), { awaitUser: true }],
				// child 1: streams until the test opens the gate
				[
					{ awaitUser: true },
					{ emit: buildSdkTurn(text("child one"), { sessionId: "c1", withoutResult: true }).slice(0, 2) },
					{ awaitUser: true },
					{
						emit: [
							...buildSdkTurn(text("child one"), { sessionId: "c1", withoutResult: true }).slice(2),
							resultFrame({}),
						],
					},
					{ awaitUser: true },
				],
				// child 2 (once child 1 is idle)
				[{ awaitUser: true }, finalRequest(text("child two")), { awaitUser: true }],
				// child 3: starting it evicts the least recently used idle conversation
				[{ awaitUser: true }, finalRequest(text("child three")), { awaitUser: true }],
			],
		});
		const deps: ClaudePlanLiveDeps = { runtime: { runtime }, childEnv: {}, cwd: "/tmp/rl-q/ws", registry };
		const run = async (sessionId: string, prompt: string) => {
			const stream = streamClaudePlanLive(MODEL, context(user(prompt)), { sessionId }, deps);
			return stream.result();
		};

		const parent = await run("parent", "spawn a child");
		expect(parent.stopReason).toBe("toolUse");
		expect(registry.get("parent")?.state).toBe("parked");

		// The parked parent does not count: its child may stream.
		const child1 = run("child-1", "child work");
		await until(() => registry.get("child-1")?.state === "streaming");

		// At the ceiling a sibling fails at once with an error its parent's tool sees, instead of waiting.
		const startedAt = Date.now();
		const refused = await run("child-2", "sibling work");
		expect(Date.now() - startedAt).toBeLessThan(1000);
		expect(refused.stopReason).toBe("error");
		expect(refused.errorMessage).toContain("limit 1");
		expect(runtime.conversations).toHaveLength(2);

		runtime.conversations[1].send({
			type: "user",
			message: { role: "user", content: "gate" },
			parent_tool_use_id: null,
		});
		expect((await child1).content).toEqual([{ type: "text", text: "child one" }]);
		expect(registry.get("child-1")?.state).toBe("idle");

		expect((await run("child-2", "sibling work")).content).toEqual([{ type: "text", text: "child two" }]);
		expect(registry.liveCount()).toBe(3);

		await run("child-3", "third");
		expect(runtime.conversations[1].closed).toBe(true);
		expect(runtime.conversations[0].closed).toBe(false);
		expect(registry.get("child-1")).toBeUndefined();
		expect(registry.get("parent")?.state).toBe("parked");
		await registry.closeAll();
		expect(runtime.conversations.every((port) => port.closed)).toBe(true);
	});

	it("closeClaudePlanConversation closes a session's conversation in the process-wide registry", async () => {
		const h = harness([[{ awaitUser: true }, finalRequest(text("hi")), { awaitUser: true }]], {
			registry: getClaudePlanConversationRegistry(),
		});
		await h.turn(context(user("hello")));
		expect(h.port().closed).toBe(false);
		await closeClaudePlanConversation(SESSION);
		expect(h.port().closed).toBe(true);
		expect(getClaudePlanConversationRegistry().get(SESSION)).toBeUndefined();
		await closeClaudePlanConversation("never-started");
	});

	it("fails clearly without a session id", async () => {
		const h = harness([]);
		const stream = streamClaudePlanLive(MODEL, context(user("hi")), {}, h.deps);
		const message = await stream.result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("session id");
		expect(h.runtime.conversations).toHaveLength(0);
	});
});

describe("claude-plan context sync (S8 scope)", () => {
	const assistant = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "toolCall", id: "toolu_1", name: "ipython", arguments: { code: "x" } }],
		api: "claude-agent-sdk",
		provider: "claude-plan",
		model: MODEL.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 42,
		responseId: "msg_1",
		...overrides,
	});
	const record = { timestamp: 42, responseId: "msg_1", stopReason: "toolUse" as const, parked: true, toolCalls: [] };

	it("starts a fresh conversation from user messages only", () => {
		expect(planLiveTurn(context(user("a"), user("b")), undefined)).toMatchObject({ kind: "start" });
	});

	it("extends when the context continues the conversation's last turn", () => {
		const plan = planLiveTurn(context(user("a"), assistant(), toolResult("toolu_1", "ok"), user("steer")), record);
		expect(plan.kind).toBe("extend");
		if (plan.kind !== "extend") return;
		expect(plan.toolResults.map((m) => m.toolCallId)).toEqual(["toolu_1"]);
		expect(plan.userMessages).toHaveLength(1);
	});

	it("replays history as text with 'already ran' framing when it cannot extend (TODO(S9): lossless resume)", () => {
		const plan = planLiveTurn(
			context(user("a"), assistant({ timestamp: 1 }), toolResult("toolu_1", "ok"), user("next")),
			record,
		);
		expect(plan.kind).toBe("reseed");
		if (plan.kind !== "reseed") return;
		const replay = plan.userMessages[0].content as string;
		expect(replay).toContain("already ran");
		expect(replay).toContain('Assistant called ipython with {"code":"x"}');
		expect(replay).toContain("Tool result (ipython): ok");
		expect(plan.userMessages[1]).toMatchObject({ content: "next" });
	});

	it("maps Relay's reasoning level to the SDK's thinking and effort", () => {
		expect(claudePlanThinkingFor(MODEL, "off")).toEqual({ thinking: { type: "disabled" } });
		expect(claudePlanThinkingFor(MODEL, "minimal")).toEqual({
			thinking: { type: "adaptive", display: "summarized" },
			effort: "low",
		});
		expect(claudePlanThinkingFor({ ...MODEL, reasoning: false }, "high")).toEqual({});
	});
});

describe("claude-plan error map", () => {
	const result = (overrides: Partial<SdkResultMessage>) => resultFrame(overrides);
	const assistantError = (error: SdkAssistantMessage["error"], message: string) =>
		apiErrorFrames(error, message, 0)[0] as SdkAssistantMessage;

	it("classifies the results the S5 spike recorded", () => {
		const cases: Array<[Partial<SdkResultMessage>, SdkAssistantMessage | undefined, string]> = [
			[
				{ is_error: true, api_error_status: 400, terminal_reason: "prompt_too_long" },
				assistantError("invalid_request", "Prompt is too long"),
				"prompt_too_long",
			],
			[
				{ is_error: true, api_error_status: 400 },
				assistantError("unknown", "API Error: 400 third-party apps are not allowed"),
				"invalid_request",
			],
			[
				{ is_error: true, api_error_status: 401 },
				assistantError("authentication_failed", "Invalid API key · Fix external API key"),
				"auth",
			],
			[
				{ is_error: true },
				assistantError("authentication_failed", "Not logged in · Please run /login"),
				"not_logged_in",
			],
			[
				{ is_error: true, api_error_status: 429 },
				assistantError("rate_limit", "API Error: Request rejected (429) · rate limited"),
				"rate_limit",
			],
			[
				{ is_error: true, api_error_status: 529 },
				assistantError("server_error", "API Error: 529 Overloaded."),
				"overloaded",
			],
			[
				{ is_error: true, api_error_status: 400 },
				assistantError("invalid_request", "claude_code_version_too_old: update Claude Code"),
				"version_too_old",
			],
			[{ stop_reason: "refusal" }, undefined, "refusal"],
			[
				{ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" },
				undefined,
				"aborted",
			],
		];
		for (const [overrides, assistant, kind] of cases) {
			expect(classifyClaudePlanResult(result(overrides), assistant)?.kind).toBe(kind);
		}
		expect(classifyClaudePlanResult(result({}))).toBeUndefined();
	});

	it("keeps the CLI's text verbatim in the error message", () => {
		const error = classifyClaudePlanResult(
			result({ is_error: true, api_error_status: 400 }),
			assistantError("unknown", "API Error: 400 This request is not allowed"),
		)!;
		expect(claudePlanErrorToStopReason(error)).toEqual({
			stopReason: "error",
			errorMessage: "Provider rejected the request (400): API Error: 400 This request is not allowed",
		});
		expect(claudePlanErrorToStopReason({ kind: "aborted", message: "x" }).stopReason).toBe("aborted");
	});

	it("reads a rejected rate_limit_event as a quota with its reset time", () => {
		const event = {
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000, rateLimitType: "seven_day" },
			uuid: "u",
			session_id: SESSION,
		} satisfies SdkRateLimitEvent;
		expect(classifyRateLimitEvent(event)).toMatchObject({ kind: "quota", retryAt: 1_800_000_000_000 });
		expect(
			classifyRateLimitEvent({ ...event, rate_limit_info: { status: "allowed_warning", utilization: 0.9 } }),
		).toBeUndefined();
	});
});

describe.skipIf(process.platform === "win32")("claude-plan process tree", () => {
	it("kills the child's whole process group on dispose", async () => {
		const child = spawnClaudeProcessGroup({
			command: "/bin/sh",
			args: ["-c", "sleep 30 & echo $!; wait"],
			env: { PATH: "/usr/bin:/bin" },
			signal: new AbortController().signal,
		});
		const grandchild = await new Promise<number>((resolve) => {
			child.stdout.once("data", (chunk: Buffer) => resolve(Number.parseInt(chunk.toString().trim(), 10)));
		});
		const handle = trackClaudeProcess(child);
		expect(handle.pid).toBeGreaterThan(0);
		handle.killTree("SIGKILL");
		await handle.exited();
		await until(() => {
			try {
				process.kill(grandchild, 0);
				return false;
			} catch {
				return true;
			}
		});
		killProcessTree(handle.pid);
	});

	it("does not leave a spawned helper running after its group is killed by pid", async () => {
		const helper = spawn("/bin/sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
		killProcessTree(helper.pid);
		await new Promise<void>((resolve) => helper.once("exit", () => resolve()));
		expect(helper.signalCode).toBe("SIGKILL");
	});
});
