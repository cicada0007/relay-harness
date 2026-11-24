import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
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
import { deleteClaudePlanTranscripts } from "../../src/core/claude-plan/cleanup.js";
import { type ClaudePlanLiveDeps, streamClaudePlanLive } from "../../src/core/claude-plan/conversation.js";
import type { ClaudePlanConversationEvent } from "../../src/core/claude-plan/conversation-events.js";
import { lineageHashOf, lineageStep, readClaudePlanState } from "../../src/core/claude-plan/lineage.js";
import type { ClaudeRuntime, ConversationPort } from "../../src/core/claude-plan/port.js";
import {
	type ClaudeProcessSpawner,
	killProcessTree,
	spawnClaudeProcessGroup,
	trackClaudeProcess,
} from "../../src/core/claude-plan/process-tree.js";
import {
	ClaudePlanConversationRegistry,
	closeClaudePlanConversation,
	getClaudePlanConversationRegistry,
} from "../../src/core/claude-plan/registry.js";
import { STEER_STOP_REASON } from "../../src/core/claude-plan/sdk-conversation.js";
import type {
	SdkAssistantMessage,
	SdkMessage,
	SdkRateLimitEvent,
	SdkResultMessage,
} from "../../src/core/claude-plan/sdk-types.js";
import { claudeTranscriptHasEntry, findClaudeTranscript } from "../../src/core/claude-plan/transcripts.js";
import { friendlyProviderError } from "../../src/core/friendly-errors.js";
import { COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX } from "../../src/core/messages.js";
import { deleteSessionFile } from "../../src/core/session-file-actions.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { FakeClaudeRuntime, type FakeConversationPort, type FakeStep } from "./fakes/fake-port.js";
import { buildResult, buildSdkTurn, type ScriptedReply } from "./fakes/frames.js";
import { CLAUDE_CODE_UPDATE_REFUSAL } from "./stub-claude.js";

const require = createRequire(import.meta.url);
const SESSION = "relay-session-1";
const LOCK_DIR = mkdtempSync(join(tmpdir(), "cp-locks-"));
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
		loadRuntime: async () => ({ runtime }),
		workspaceDir: () => "/tmp/rl-q/claude-plan-workspace",
		buildEnv: () => ({ CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" }),
		registry,
		lockDir: LOCK_DIR,
		hasTranscript: () => true,
		onConversationEvent: () => undefined,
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
		expect(port.options.persistSession).toBe(true);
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
		const deps: ClaudePlanLiveDeps = {
			loadRuntime: async () => ({ runtime }),
			workspaceDir: () => "/tmp/rl-q/ws",
			buildEnv: () => ({}),
			registry,
		};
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

	it("kills Claude Code before closing a conversation with a parked call, so it never answers the call itself", async () => {
		const order: string[] = [];
		const child = Object.assign(new EventEmitter(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
			killed: false,
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill(signal: NodeJS.Signals) {
				order.push(`kill ${signal}`);
				child.signalCode = signal;
				setImmediate(() => child.emit("exit", null, signal));
				return true;
			},
		});
		class SpawningRuntime extends FakeClaudeRuntime {
			override startConversation(options: Parameters<FakeClaudeRuntime["startConversation"]>[0]) {
				options.spawnClaudeCodeProcess?.({
					command: "claude",
					args: [],
					env: {},
					signal: new AbortController().signal,
				});
				const port = super.startConversation(options) as FakeConversationPort;
				const close = port.close.bind(port);
				port.close = () => {
					order.push(`close input (parked call settled: ${port.toolCalls[0]?.result !== undefined})`);
					close();
				};
				return port;
			}
		}
		const runtime = new SpawningRuntime({
			conversations: [
				[
					{ awaitUser: true },
					...toolRequest({ content: [toolUse("toolu_close", "slow()")] }),
					{ postToolBatch: { onContinue: [finalRequest(text("a request Relay never asked for"), 2)] } },
					{ awaitUser: true },
				],
			],
		});
		const registry = new ClaudePlanConversationRegistry();
		const deps: ClaudePlanLiveDeps = {
			loadRuntime: async () => ({ runtime }),
			workspaceDir: () => "/tmp/rl-q/claude-plan-workspace",
			buildEnv: () => ({ CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" }),
			registry,
			lockDir: LOCK_DIR,
			hasTranscript: () => true,
			onConversationEvent: () => undefined,
			spawnClaudeCodeProcess: () => child as unknown as ReturnType<ClaudeProcessSpawner>,
		};
		const first = await streamClaudePlanLive(
			MODEL,
			context(user("Run slow()")),
			{ sessionId: SESSION },
			deps,
		).result();
		expect(first.stopReason).toBe("toolUse");
		expect(registry.get(SESSION)?.state).toBe("parked");

		await registry.close(SESSION);
		expect(order).toEqual(["kill SIGKILL", "close input (parked call settled: false)"]);
	});

	it("a Claude Code too old to start asks for an update, from its stderr or its typed result: never signed out", async () => {
		/** A child that prints the refusal to stderr and exits 1, the way Claude Code below the minimum does. */
		function refusingRuntime(frames: SdkMessage[], printed: string): ClaudeRuntime {
			return {
				runOnce: () => {
					throw new Error("not used");
				},
				startConversation(options): ConversationPort {
					// The conversation spawns its child through its own spawner (`spawner` below), as the SDK would.
					options.spawnClaudeCodeProcess?.({
						command: "claude",
						args: [],
						env: {},
						signal: new AbortController().signal,
					});
					let closed = false;
					return {
						messages: (async function* () {
							yield* frames;
							// What the spawned child printed arrives on its stderr; the SDK's exit error says no more.
							spawned.stderr.end(printed);
							throw new Error("Claude Code process exited with code 1");
						})(),
						send: () => undefined,
						interrupt: async () => undefined,
						setModel: async () => undefined,
						applyFlagSettings: async () => undefined,
						close: () => {
							closed = true;
						},
						get closed() {
							return closed;
						},
					};
				},
			};
		}
		let spawned = { stderr: new PassThrough() };
		const spawner = () => {
			const stderr = new PassThrough();
			spawned = { stderr };
			return Object.assign(new EventEmitter(), {
				stdin: new PassThrough(),
				stdout: new PassThrough(),
				stderr,
				killed: false,
				exitCode: 1 as number | null,
				signalCode: null as NodeJS.Signals | null,
				kill: () => true,
			}) as unknown as ReturnType<ClaudeProcessSpawner>;
		};
		const startupFailure = resultFrame({
			subtype: "error_during_execution",
			errors: ["Claude Code can't start."],
			startup_failure_reason: "cli_version_too_old",
			terminal_reason: undefined,
		});
		for (const runtime of [refusingRuntime([], CLAUDE_CODE_UPDATE_REFUSAL), refusingRuntime([startupFailure], "")]) {
			const registry = new ClaudePlanConversationRegistry();
			const message = await streamClaudePlanLive(
				MODEL,
				context(user("hi")),
				{ sessionId: SESSION },
				{
					loadRuntime: async () => ({ runtime }),
					workspaceDir: () => "/tmp/rl-q/claude-plan-workspace",
					buildEnv: () => ({ CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" }),
					registry,
					lockDir: LOCK_DIR,
					hasTranscript: () => true,
					onConversationEvent: () => undefined,
					spawnClaudeCodeProcess: spawner,
				},
			).result();
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toBe(
				"Claude needs an update. Run `relay update` to get the newer Claude this Relay uses.",
			);
			const details = message.diagnostics?.find((each) => each.type === "provider_stream_failure")?.details;
			expect(details).toMatchObject({ kind: "invalid_request", providerErrorType: "claude_code_version_too_old" });
			expect(details).not.toHaveProperty("status");
			expect(friendlyProviderError(message)).toBe(message.errorMessage);
			await registry.closeAll();
		}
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

describe("claude-plan lineage outcomes (S9)", () => {
	function withEvents(conversations: FakeStep[][], deps: Partial<ClaudePlanLiveDeps> = {}) {
		const events: ClaudePlanConversationEvent[] = [];
		const h = harness(conversations, { onConversationEvent: (event) => events.push(event), ...deps });
		return { h, events };
	}
	const sentText = (port: FakeConversationPort, index: number) => JSON.stringify(port.sent[index].message.content);
	const leafOf = (message: AssistantMessage) => readClaudePlanState(message)?.leafUuid;

	it("stamps providerState on each turn: the transcript, the entry it ended on, and the lineage", async () => {
		const { h, events } = withEvents([
			[
				{ awaitUser: true },
				...toolRequest({ content: [toolUse("toolu_1", "1 + 1")] }),
				{ postToolBatch: { onContinue: [finalRequest(text("It is 2."), 2)] } },
				{ awaitUser: true },
			],
		]);
		const ctx = context(user("What is 1 + 1?"));
		const first = await h.turn(ctx);
		const port = h.port();
		const state = readClaudePlanState(first);
		expect(state).toMatchObject({ kind: "claude-plan", sdkSessionId: port.options.sessionId });
		expect(state?.lineageHash).toBe(lineageStep(lineageHashOf(ctx.messages), first));
		expect(port.options.persistSession).toBe(true);
		expect(port.options.resume).toBeUndefined();
		expect(events).toMatchObject([{ action: "start", relaySessionId: SESSION, sdkSessionId: state?.sdkSessionId }]);

		ctx.messages.push(first, toolResult("toolu_1", "2"));
		const second = await h.turn(ctx);
		expect(readClaudePlanState(second)?.sdkSessionId).toBe(state?.sdkSessionId);
		expect(leafOf(second)).not.toBe(state?.leafUuid);
		// Persisted with the message and restored with it.
		expect(readClaudePlanState(JSON.parse(JSON.stringify(second)))).toEqual(readClaudePlanState(second));
		await h.registry.closeAll();
	});

	it("resumes the transcript at the leaf after the conversation closed, with Relay's results as tool_result blocks", async () => {
		const { h, events } = withEvents([
			[{ awaitUser: true }, ...toolRequest({ content: [toolUse("toolu_1", "hang()")] })],
			[{ awaitUser: true }, finalRequest(text("Resumed."))],
		]);
		const ctx = context(user("Run it."));
		const first = await h.turn(ctx);
		await h.registry.close(SESSION); // an LRU close, a crash, or a Relay restart
		ctx.messages.push(first, toolResult("toolu_1", "done", { isError: true }), user("and summarize"));
		const second = await h.turn(ctx);
		expect(second.content).toEqual([{ type: "text", text: "Resumed." }]);
		const resumed = h.port(1);
		expect(resumed.options).toMatchObject({
			resume: readClaudePlanState(first)?.sdkSessionId,
			resumeSessionAt: leafOf(first),
			persistSession: true,
		});
		expect(resumed.options.sessionId).toBeUndefined();
		expect(resumed.options.resumeDropsTurn).toBeUndefined();
		expect(resumed.sent[0].message.content).toEqual([
			{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "done" }], is_error: true },
			{ type: "text", text: "and summarize" },
		]);
		expect(events.map((event) => [event.action, event.reason])).toEqual([
			["start", "new conversation"],
			["resume", "extend"],
		]);
		expect(events[1]).toMatchObject({ resumeAt: leafOf(first) });
		await h.registry.closeAll();
	});

	it("re-issues after the retry drop: resume at the previous leaf, dropping the failed prompt", async () => {
		const { h, events } = withEvents([
			[
				{ awaitUser: true },
				finalRequest(text("one")),
				{ awaitUser: true },
				{ emit: apiErrorFrames("rate_limit", "API Error: Request rejected (429) · rate limited", 429) },
				{ awaitUser: true },
			],
			[{ awaitUser: true }, finalRequest(text("two"))],
		]);
		const ctx = context(user("first"));
		const one = await h.turn(ctx);
		ctx.messages.push(one, user("second"));
		const failed = await h.turn(ctx);
		expect(failed.stopReason).toBe("error");
		expect(failed.providerState).toBeUndefined();
		// agent-session's retry drops the error reply and asks again with the same context.
		const retried = await h.turn(ctx);
		expect(retried.content).toEqual([{ type: "text", text: "two" }]);
		expect(h.port(1).options).toMatchObject({
			resumeSessionAt: leafOf(one),
			resumeDropsTurn: h.port(0).sent[1].uuid,
		});
		expect(sentText(h.port(1), 0)).toContain("second");
		expect(events.at(-1)).toMatchObject({ action: "resume", reason: "reissue", dropsTurn: h.port(0).sent[1].uuid });
		await h.registry.closeAll();
	});

	it("continues the live conversation when the failed reply is kept and a new prompt follows", async () => {
		const { h } = withEvents([
			[
				{ awaitUser: true },
				finalRequest(text("one")),
				{ awaitUser: true },
				{ emit: apiErrorFrames("rate_limit", "API Error: Request rejected (429) · rate limited", 429) },
				{ awaitUser: true },
				finalRequest(text("three")),
			],
		]);
		const ctx = context(user("first"));
		const one = await h.turn(ctx);
		ctx.messages.push(one, user("second"));
		const failed = await h.turn(ctx);
		ctx.messages.push(failed, user("third"));
		const three = await h.turn(ctx);
		expect(three.content).toEqual([{ type: "text", text: "three" }]);
		expect(h.runtime.conversations).toHaveLength(1);
		expect(sentText(h.port(), 2)).toContain("third");
		expect(sentText(h.port(), 2)).not.toContain("second");
		await h.registry.closeAll();
	});

	it("rewinds a cancelled turn with resumeDropsTurn, and reseeds on the same stream when the CLI rejects it", async () => {
		const { h, events } = withEvents([
			[
				{ awaitUser: true },
				finalRequest(text("one")),
				{ awaitUser: true },
				finalRequest(text("cancelled work")),
				{ awaitUser: true },
			],
			[
				{ awaitUser: true },
				{
					emit: [
						resultFrame({
							subtype: "error_during_execution",
							is_error: true,
							errors: ["Resume rejected by --resume-drops-turn: a queued message is in the dropped range"],
						}),
					],
				},
				{ awaitUser: true },
			],
			[{ awaitUser: true }, finalRequest(text("fresh start"))],
		]);
		const ctx = context(user("first"));
		const one = await h.turn(ctx);
		const cancelledCtx = context(...ctx.messages, one, user("cancel me"));
		await h.turn(cancelledCtx);
		// The cancelled turn's messages are filtered out of Relay's context; a new prompt follows.
		ctx.messages.push(one, user("do this instead"));
		const starts: string[] = [];
		const result = await h.turn(ctx, { onEvent: (event) => starts.push(event.type) });
		expect(h.port(1).options).toMatchObject({
			resumeSessionAt: leafOf(one),
			resumeDropsTurn: h.port(0).sent[1].uuid,
		});
		expect(result.content).toEqual([{ type: "text", text: "fresh start" }]);
		expect(starts.filter((type) => type === "start")).toHaveLength(1);
		const reseeded = h.port(2);
		expect(reseeded.options.resume).toBeUndefined();
		expect(reseeded.options.sessionId).not.toBe(h.port(0).options.sessionId);
		expect(sentText(reseeded, 0)).toContain(
			"Relay restarted this conversation (rewind rejected). Tool calls below already ran; do not repeat them.",
		);
		expect(sentText(reseeded, 0)).toContain("do this instead");
		expect(readClaudePlanState(result)?.sdkSessionId).toBe(reseeded.options.sessionId);
		expect(events.map((event) => [event.action, event.reason.split(":")[0]])).toEqual([
			["start", "new conversation"],
			["resume", "rewind"],
			["reseed", "rewind-rejected"],
		]);
		await h.registry.closeAll();
	});

	it("restarts with the new system prompt at the same leaf (refine, the date rollover)", async () => {
		const { h, events } = withEvents([
			[{ awaitUser: true }, finalRequest(text("one")), { awaitUser: true }],
			[{ awaitUser: true }, finalRequest(text("two"))],
		]);
		const ctx = context(user("first"));
		const one = await h.turn(ctx);
		const next: Context = {
			...ctx,
			systemPrompt: `${SYSTEM}\nCurrent date: 2026-10-02`,
			messages: [...ctx.messages, one, user("second")],
		};
		await h.turn(next);
		expect(h.port(0).closed).toBe(true);
		expect(h.port(1).options).toMatchObject({
			systemPrompt: next.systemPrompt,
			resume: h.port(0).options.sessionId,
			resumeSessionAt: leafOf(one),
		});
		expect(events.at(-1)).toMatchObject({ action: "resume", reason: "restart: system-prompt" });
		await h.registry.closeAll();
	});

	it("reseeds a new transcript after compaction", async () => {
		const { h, events } = withEvents([
			[{ awaitUser: true }, finalRequest(text("one")), { awaitUser: true }],
			[{ awaitUser: true }, finalRequest(text("after compaction"))],
		]);
		const ctx = context(user("first"));
		const one = await h.turn(ctx);
		const summary = user(`${COMPACTION_SUMMARY_PREFIX}They said first.${COMPACTION_SUMMARY_SUFFIX}`);
		await h.turn(context(summary, one, user("second")));
		const reseeded = h.port(1);
		expect(reseeded.options.resume).toBeUndefined();
		expect(sentText(reseeded, 0)).toContain("Relay restarted this conversation (compaction).");
		expect(events.at(-1)).toMatchObject({
			action: "reseed",
			previousSdkSessionId: h.port(0).options.sessionId,
			sdkSessionId: reseeded.options.sessionId,
		});
		await h.registry.closeAll();
	});

	it("refuses a transcript another Relay process holds", async () => {
		const lockDir = mkdtempSync(join(tmpdir(), "cp-lock2-"));
		const { h } = withEvents([[{ awaitUser: true }, finalRequest(text("one")), { awaitUser: true }]], { lockDir });
		const ctx = context(user("first"));
		const one = await h.turn(ctx);
		const sdkSessionId = readClaudePlanState(one)!.sdkSessionId;
		await h.registry.close(SESSION);
		ctx.messages.push(one, user("second"));

		// Another Relay process holds the transcript's lock.
		const lockfilePath = require.resolve("proper-lockfile");
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`require(${JSON.stringify(lockfilePath)}).lock(${JSON.stringify(join(lockDir, sdkSessionId))}, {lockfilePath: ${JSON.stringify(join(lockDir, `${sdkSessionId}.lock`))}, realpath: false, stale: 10000, update: 5000}).then(() => { console.log("locked"); setInterval(() => {}, 1000); });`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		await new Promise<void>((resolve) => holder.stdout!.once("data", () => resolve()));
		try {
			const refused = await h.turn(ctx);
			expect(refused.stopReason).toBe("error");
			expect(refused.errorMessage).toContain("open in another Relay process");
			expect(refused.diagnostics?.find((d) => d.type === "provider_stream_failure")?.details).toMatchObject({
				providerErrorType: "claude_plan_session_locked",
			});
			expect(h.runtime.conversations).toHaveLength(1);
		} finally {
			holder.kill("SIGKILL");
			await new Promise((resolve) => holder.once("exit", resolve));
		}
		await h.registry.closeAll();
	}, 30_000);

	it("gives a forked Relay session its own transcript while another session here holds the original", async () => {
		const { h } = withEvents([
			[
				{ awaitUser: true },
				finalRequest(text("one")),
				{ awaitUser: true },
				finalRequest(text("two")),
				{ awaitUser: true },
			],
			[{ awaitUser: true }, finalRequest(text("forked"))],
		]);
		const ctx = context(user("first"));
		const one = await h.turn(ctx);
		ctx.messages.push(one, user("second"));
		await h.turn(ctx); // SESSION's live conversation keeps the transcript (and its lock)
		const forked = await h.turn(context(user("first"), one, user("in the fork")), { sessionId: "forked-session" });
		expect(forked.content).toEqual([{ type: "text", text: "forked" }]);
		expect(h.port(1).options.resume).toBeUndefined();
		expect(sentText(h.port(1), 0)).toContain("(the transcript is open in another Relay session)");
		await h.registry.closeAll();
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

describe("deleting a session whose /fork copy still resumes its Claude Code transcript", () => {
	it.each([
		["in the same sessions folder", false],
		["in another cwd's sessions folder", true],
	])(
		"keeps the transcript a fork %s names, removes the rest, and the fork resumes losslessly",
		async (_where, otherCwd) => {
			const root = mkdtempSync(join(tmpdir(), "cp-fork-"));
			const configDir = join(root, "claude-config");
			const sessionsRoot = join(root, "sessions");
			const sessionsDir = otherCwd ? join(sessionsRoot, "project-a") : sessionsRoot;
			const forkDir = otherCwd ? join(sessionsRoot, "project-b") : sessionsRoot;
			const events: ClaudePlanConversationEvent[] = [];
			const h = harness(
				[
					[{ awaitUser: true }, finalRequest(text("First."))],
					[{ awaitUser: true }, finalRequest(text("Resumed."))],
				],
				{
					// The real transcript check, on a scratch Claude config dir.
					hasTranscript: (state) => claudeTranscriptHasEntry(configDir, state.sdkSessionId, state.leafUuid),
					onConversationEvent: (event) => events.push(event),
				},
			);
			try {
				const prompt = user("Hello.");
				const first = await h.turn(context(prompt));
				const state = readClaudePlanState(first)!;
				expect(state).toBeDefined();
				// What Claude Code wrote for that turn: the transcript, holding the entry the fork resumes at.
				const transcripts = join(configDir, "projects", "workspace");
				mkdirSync(transcripts, { recursive: true });
				writeFileSync(join(transcripts, `${state.sdkSessionId}.jsonl`), `{"uuid":"${state.leafUuid}"}\n`);
				const onlyOriginal = "0d4b7c1e-2f3a-4b5c-8d6e-7f8091a2b3c4";
				writeFileSync(join(transcripts, `${onlyOriginal}.jsonl`), "{}\n");

				const original = SessionManager.create(join(root, "project"), sessionsDir);
				original.appendMessage(prompt);
				original.appendMessage(first);
				const fork = SessionManager.forkFrom(
					original.getSessionFile()!,
					join(root, otherCwd ? "project-b" : "project"),
					forkDir,
				);
				const forkFile = fork.getSessionFile()!;
				// After the fork the original went on and reseeded: a transcript only it used, which goes with it.
				original.appendCustomEntry("claude_plan_conversation", { action: "reseed", sdkSessionId: onlyOriginal });

				const asked: string[][] = [];
				const result = await deleteSessionFile(original.getSessionFile()!, {
					sessionsRoot,
					deleteClaudePlanTranscripts: async (ids) => {
						asked.push(ids);
						return deleteClaudePlanTranscripts(ids, {
							configDir,
							loadDeleteSession: async () => async (id) => rmSync(findClaudeTranscript(configDir, id)!),
						});
					},
				});
				expect(result.ok).toBe(true);
				expect(asked).toEqual([[onlyOriginal]]);
				expect(findClaudeTranscript(configDir, onlyOriginal)).toBeUndefined();
				expect(claudeTranscriptHasEntry(configDir, state.sdkSessionId, state.leafUuid)).toBe(true);

				// The fork, after a restart: no live conversation, so it resumes the transcript at the leaf.
				await h.registry.closeAll();
				const restored = SessionManager.open(forkFile, forkDir).buildSessionContext().messages;
				const next = user("And then?");
				const second = await h.turn(context(...(restored as Context["messages"]), next));
				expect(second.content).toEqual([{ type: "text", text: "Resumed." }]);
				expect(h.port(1).options).toMatchObject({ resume: state.sdkSessionId, resumeSessionAt: state.leafUuid });
				// Lossless: only the new prompt is sent, no replay of the history.
				expect(h.port(1).sent).toHaveLength(1);
				expect(JSON.stringify(h.port(1).sent[0].message.content)).toContain("And then?");
				expect(JSON.stringify(h.port(1).sent[0].message.content)).not.toContain("Hello.");
				expect(events.map((event) => event.action)).toEqual(["start", "resume"]);
				expect(existsSync(forkFile)).toBe(true);
			} finally {
				await h.registry.closeAll();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
