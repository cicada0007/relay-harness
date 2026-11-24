import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentMessage } from "@relay/agent-core";
import {
	type Api,
	type AssistantMessage,
	type Context,
	getModel,
	type Model,
	registerApiProvider,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type UserMessage,
	unregisterApiProviders,
} from "@relay/ai";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { emitClaudePlanConversationEvent } from "../../src/core/claude-plan/conversation-events.js";
import type { ClaudePlanStreamDeps, StreamClaudePlanLive } from "../../src/core/claude-plan/live.js";
import { sideQuestionSessionId } from "../../src/core/claude-plan/live.js";
import { buildOneShotPrompt } from "../../src/core/claude-plan/oneshot.js";
import type { ClaudeRuntime, SdkMessage, SdkUserContentBlock } from "../../src/core/claude-plan/port.js";
import { ClaudePlanRuntimeError } from "../../src/core/claude-plan/runtime.js";
import {
	type ClaudePlanStreamFn,
	createClaudePlanStreamFn,
	createDefaultClaudePlanStreamDeps,
} from "../../src/core/claude-plan/stream.js";
import { claudePlanThinking } from "../../src/core/claude-plan/thinking.js";
import { generateBranchSummary } from "../../src/core/compaction/branch-summarization.js";
import { generateSummary } from "../../src/core/compaction/compaction.js";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../../src/core/compaction/utils.js";
import { friendlyProviderError } from "../../src/core/friendly-errors.js";
import type { ModelRegistry } from "../../src/core/model-registry.js";
import { consultDecider } from "../../src/core/queue/decider.js";
import { askViability, type ViabilityQuestion } from "../../src/core/queue/unstick.js";
import { emptyHarnessState, planRefinement, reviewAutoRefine } from "../../src/core/refinement/refinement.js";
import type { SessionEntry } from "../../src/core/session-manager.js";
import { startSideQuestion } from "../../src/core/side-question.js";
import { AGENT_STATUS_SYSTEM_PROMPT } from "../../src/modes/daemon/daemon-session-summarizer.js";
import { FakeClaudeRuntime } from "./fakes/fake-port.js";
import { buildResult, buildSdkTurn, type ScriptedReply } from "./fakes/frames.js";
import { CLAUDE_CODE_UPDATE_REFUSAL } from "./stub-claude.js";

const SOURCE = "claude-plan-oneshot-test";
const API = "claude-agent-sdk";
const WORKSPACE = "/relay-agent/claude-plan/workspace";
const SENTINEL = "<authenticated>";

const anthropicSonnet = getModel("anthropic", "claude-sonnet-5-5") as Model<Api>;
/** A claude-plan model: the anthropic catalogue entry under the claude-plan provider (S6's claudePlanModels()). */
const MODEL: Model<Api> = { ...anthropicSonnet, provider: "claude-plan", api: API };

function turn(text: string, overrides: Partial<ScriptedReply> = {}): SdkMessage[] {
	return buildSdkTurn({ content: [{ type: "text", text }], ...overrides }, { sessionId: "sdk-session" });
}

interface Harness {
	runtime: FakeClaudeRuntime;
	deps: ClaudePlanStreamDeps;
	envCalls: Array<{ maxOutputTokens?: number }>;
	streamFn: ClaudePlanStreamFn;
	/** Every call the provider stream received: what the caller sent, before any rendering. */
	calls: Array<{ context: Context; options?: SimpleStreamOptions }>;
}

function harness(oneShots: SdkMessage[][], live?: StreamClaudePlanLive): Harness {
	const runtime = new FakeClaudeRuntime({ oneShots });
	const envCalls: Array<{ maxOutputTokens?: number }> = [];
	const deps: ClaudePlanStreamDeps = {
		loadRuntime: async () => ({ runtime }),
		workspaceDir: () => WORKSPACE,
		buildEnv: (options) => {
			envCalls.push(options);
			return { HOME: "/h", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
		},
	};
	const inner = createClaudePlanStreamFn(deps, live);
	const calls: Harness["calls"] = [];
	const streamFn: ClaudePlanStreamFn = (model, context, options) => {
		calls.push({ context, ...(options ? { options } : {}) });
		return inner(model, context, options);
	};
	return { runtime, deps, envCalls, streamFn, calls };
}

let current: Harness | undefined;

/** Registers the claude-agent-sdk api the way S6 does, with this test's stream function. */
function useHarness(h: Harness): Harness {
	current = h;
	return h;
}

beforeAll(() => {
	const dispatch: ClaudePlanStreamFn = (model, context, options) => {
		if (!current) throw new Error("no harness");
		return current.streamFn(model, context, options);
	};
	registerApiProvider({ api: API, stream: dispatch, streamSimple: dispatch }, SOURCE);
});

afterAll(() => unregisterApiProviders(SOURCE));
afterEach(() => {
	current = undefined;
});

/** A ModelRegistry for callers that look the credential up: the claude-plan sentinel, as S6 stores it. */
const registry = {
	getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: SENTINEL }),
} as unknown as ModelRegistry;

function user(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: API,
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
		timestamp: 2,
	};
}

/** A short session with a tool round trip, as the main conversation holds it. */
const SESSION: AgentMessage[] = [
	user("Fix the failing test in parser.ts"),
	assistant([
		{ type: "text", text: "Looking at the test." },
		{ type: "toolCall", id: "toolu_1", name: "ipython", arguments: { code: "run_tests()" } },
	]),
	{
		role: "toolResult",
		toolCallId: "toolu_1",
		toolName: "ipython",
		content: [{ type: "text", text: "1 failed: test_parse_empty" }],
		isError: false,
		timestamp: 3,
	} satisfies ToolResultMessage,
];

function textOf(prompt: string | SdkUserContentBlock[]): string {
	return typeof prompt === "string"
		? prompt
		: prompt.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");
}

function expectOneShot(h: Harness, systemPrompt: string) {
	expect(h.calls.length).toBeGreaterThan(0);
	for (const call of h.calls) {
		expect(call.context.tools ?? []).toEqual([]);
		expect(call.context.systemPrompt).toBe(systemPrompt);
	}
	expect(h.runtime.oneShots).toHaveLength(h.calls.length);
	expect(h.runtime.conversations).toHaveLength(0);
	for (const options of h.runtime.oneShots) {
		expect(options.systemPrompt).toBe(systemPrompt);
		expect(options.model).toBe(MODEL.id);
		expect(options.cwd).toBe(WORKSPACE);
		expect(options.env).toEqual({ HOME: "/h", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
		// The sentinel credential never reaches the binary.
		expect(JSON.stringify(options)).not.toContain(SENTINEL);
	}
}

describe("dispatch", () => {
	it("takes the one-shot path when the context has no tools (empty or absent)", async () => {
		const h = harness([turn("a"), turn("b")]);
		const first = await h.streamFn(MODEL, { messages: [user("hi")] }).result();
		const second = await h.streamFn(MODEL, { messages: [user("hi")], tools: [] }).result();
		expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
		expect(h.runtime.oneShots).toHaveLength(2);
	});

	it("hands a call with tools to the live path (S8's streamClaudePlanLive), which needs a session id", async () => {
		const h = harness([]);
		const tools = [{ name: "ipython", description: "Run Python", parameters: Type.Object({ code: Type.String() }) }];
		const result = await h.streamFn(MODEL, { messages: [user("hi")], tools }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("needs a session id");
		expect(h.runtime.conversations).toHaveLength(0);
		expect(h.runtime.oneShots).toHaveLength(0);
	});

	it("passes the live path the same deps, its runtime metered for Claude Code's overhead", async () => {
		let seen: ClaudePlanStreamDeps | undefined;
		const live: StreamClaudePlanLive = (model, _context, _options, deps) => {
			seen = deps;
			return harness([turn("x")]).streamFn(model, { messages: [user("x")] });
		};
		const h = harness([], live);
		const tools = [{ name: "ipython", description: "Run Python", parameters: Type.Object({}) }];
		await h.streamFn(MODEL, { messages: [user("hi")], tools }).result();
		expect(seen?.workspaceDir).toBe(h.deps.workspaceDir);
		expect(seen?.buildEnv).toBe(h.deps.buildEnv);
		const loaded = await seen?.loadRuntime();
		expect(loaded?.runtime).not.toBe(h.runtime);
		expect(loaded?.runtime.runOnce).toBeTypeOf("function");
	});
});

describe("one-shot rendering", () => {
	it("sends a single user message as is, with the system prompt verbatim", async () => {
		const h = harness([turn("pong")]);
		const result = await h.streamFn(MODEL, { systemPrompt: "SYSTEM", messages: [user("ping")] }).result();
		expect(h.runtime.oneShots[0]?.prompt).toEqual([{ type: "text", text: "ping" }]);
		expect(h.runtime.oneShots[0]?.systemPrompt).toBe("SYSTEM");
		expect(result.content).toEqual([{ type: "text", text: "pong" }]);
	});

	it("keeps images in a single message", () => {
		const prompt = buildOneShotPrompt([
			{
				role: "user",
				content: [
					{ type: "text", text: "what is this" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
				timestamp: 1,
			},
		]);
		expect(prompt).toEqual([
			{ type: "text", text: "what is this" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
		]);
		expect(buildOneShotPrompt([{ role: "user", content: "plain", timestamp: 1 }])).toBe("plain");
	});

	it("renders earlier messages as a transcript, then the last message", () => {
		const prompt = buildOneShotPrompt([...(SESSION as UserMessage[]), user("What failed?")]);
		expect(Array.isArray(prompt)).toBe(true);
		const blocks = prompt as SdkUserContentBlock[];
		expect(blocks).toHaveLength(2);
		const transcript = blocks[0]?.type === "text" ? blocks[0].text : "";
		expect(transcript).toMatch(/^<conversation_so_far>\n\[User\]: Fix the failing test/);
		expect(transcript).toContain('[Assistant tool calls]: ipython(code="run_tests()")');
		expect(transcript).toContain("[Tool result]: 1 failed: test_parse_empty");
		expect(transcript).toMatch(/<\/conversation_so_far>$/);
		expect(blocks[1]).toEqual({ type: "text", text: "What failed?" });
	});

	it("renders a context that does not end on a user message whole", () => {
		const prompt = buildOneShotPrompt(SESSION as UserMessage[]);
		expect(typeof prompt).toBe("string");
		expect(prompt as string).toContain("[Tool result]: 1 failed");
	});
});

describe("one-shot output and failures", () => {
	it("maps usage, thinking and the stop reason through the Anthropic mapper", async () => {
		const h = harness([
			buildSdkTurn(
				{
					content: [
						{ type: "thinking", thinking: "consider", signature: "sig" },
						{ type: "text", text: "answer" },
					],
					usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 7 },
				},
				{ sessionId: "s" },
			),
		]);
		const stream = h.streamFn(MODEL, { messages: [user("q")] });
		const types: string[] = [];
		for await (const event of stream) types.push(event.type);
		const result = await stream.result();
		expect(types[0]).toBe("start");
		expect(types).toContain("thinking_end");
		expect(types).toContain("text_end");
		expect(types.at(-1)).toBe("done");
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "consider", thinkingSignature: "sig" },
			{ type: "text", text: "answer" },
		]);
		expect(result.usage).toMatchObject({ input: 100, output: 20, cacheRead: 7 });
		expect(result.usage.cost.total).toBeGreaterThan(0);
		expect(result.stopReason).toBe("stop");
	});

	it("reports max_tokens as length", async () => {
		const h = harness([turn("trunc", { stopReason: "max_tokens" })]);
		expect((await h.streamFn(MODEL, { messages: [user("q")] }).result()).stopReason).toBe("length");
	});

	it("turns a prompt_too_long result into an overflow error compaction recognises", async () => {
		const h = harness([
			[
				{
					type: "assistant",
					message: {
						id: "m",
						type: "message",
						role: "assistant",
						model: "<synthetic>",
						content: [{ type: "text", text: "Prompt is too long" }],
						stop_reason: "stop_sequence",
						stop_sequence: "",
						usage: { input_tokens: 0, output_tokens: 0 },
					},
					parent_tool_use_id: null,
					error: "invalid_request",
					uuid: "a",
					session_id: "s",
				},
				{
					...buildResult({ content: [] }, { sessionId: "s" }),
					is_error: true,
					terminal_reason: "prompt_too_long",
					api_error_status: 400,
				},
			],
		]);
		const result = await h.streamFn(MODEL, { messages: [user("q")] }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/Prompt is too long/);
		expect(result.diagnostics?.[0]).toMatchObject({
			type: "provider_stream_failure",
			details: { kind: "invalid_request", status: 400 },
		});
	});

	it("turns a usage-limit rejection into quota with retryAt", async () => {
		const resetsAt = 1_790_000_000;
		const h = harness([
			[
				{
					type: "rate_limit_event",
					rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" },
					uuid: "u",
					session_id: "s",
				},
				{
					type: "assistant",
					message: {
						id: "m",
						type: "message",
						role: "assistant",
						model: "<synthetic>",
						content: [{ type: "text", text: "You've hit your limit · resets 3pm" }],
						stop_reason: "stop_sequence",
						stop_sequence: "",
						usage: { input_tokens: 0, output_tokens: 0 },
					},
					parent_tool_use_id: null,
					error: "rate_limit",
					uuid: "a",
					session_id: "s",
				},
				{
					...buildResult({ content: [] }, { sessionId: "s" }),
					is_error: true,
					terminal_reason: "api_error",
					api_error_status: 429,
				},
			],
		]);
		const result = await h.streamFn(MODEL, { messages: [user("q")] }).result();
		expect(result.stopReason).toBe("error");
		expect(result.diagnostics?.[0]?.details).toMatchObject({ kind: "quota", status: 429, retryAt: resetsAt * 1000 });
	});

	it("fails when the turn ends without a result", async () => {
		const h = harness([turn("partial").slice(0, -1)]);
		const result = await h.streamFn(MODEL, { messages: [user("q")] }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Claude Code ended before finishing the turn.");
	});

	it("reports an aborted signal as aborted", async () => {
		const h = harness([turn("never")]);
		const controller = new AbortController();
		controller.abort();
		const result = await h.streamFn(MODEL, { messages: [user("q")] }, { signal: controller.signal }).result();
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
	});

	it("reports an interrupted turn (aborted_streaming) as aborted", async () => {
		const messages = turn("half");
		const result = messages.at(-1) as { terminal_reason?: string };
		result.terminal_reason = "aborted_streaming";
		const h = harness([messages]);
		expect((await h.streamFn(MODEL, { messages: [user("q")] }).result()).stopReason).toBe("aborted");
	});

	it("a Claude Code too old to start asks for an update: never signed out, never a retry", async () => {
		const exiting = (frames: SdkMessage[], exit: string): ClaudeRuntime => ({
			startConversation: () => {
				throw new Error("not used");
			},
			runOnce: () =>
				(async function* () {
					yield* frames;
					throw new Error(exit);
				})(),
		});
		const startupFailure = {
			...buildResult({ content: [] }, { sessionId: "s" }),
			subtype: "error_during_execution",
			is_error: true,
			errors: ["Claude Code can't start."],
			startup_failure_reason: "cli_version_too_old",
		} as SdkMessage;
		for (const runtime of [
			// The SDK's own spawn puts the CLI's stderr in its exit error.
			exiting([], `Claude Code process exited with code 1. stderr: ${CLAUDE_CODE_UPDATE_REFUSAL}`),
			// CLAUDE_CODE_STARTUP_FAILURE_RESULTS: the typed result first, then the bare exit.
			exiting([startupFailure], "Claude Code process exited with code 1"),
		]) {
			const h = harness([]);
			h.deps.loadRuntime = async () => ({ runtime });
			const result = await h.streamFn(MODEL, { messages: [user("q")] }).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe(
				"Claude needs an update. Run `relay update` to get the newer Claude this Relay uses.",
			);
			expect(result.diagnostics?.[0]?.details).toMatchObject({
				kind: "invalid_request",
				providerErrorType: "claude_code_version_too_old",
			});
			expect(result.diagnostics?.[0]?.details).not.toHaveProperty("status");
			expect(friendlyProviderError(result)).toBe(result.errorMessage);
		}
		// An exit that says nothing about the version stays what it was.
		const h = harness([]);
		h.deps.loadRuntime = async () => ({ runtime: exiting([], "Claude Code process exited with code 1") });
		const plain = await h.streamFn(MODEL, { messages: [user("q")] }).result();
		expect(plain.errorMessage).toContain("Claude Code process exited with code 1");
	});

	it("reports a runtime that cannot load as an error, in the stream", async () => {
		const h = harness([]);
		h.deps.loadRuntime = async () => {
			throw new ClaudePlanRuntimeError("not_installed", "The Claude Agent SDK runtime is not installed.");
		};
		const result = await h.streamFn(MODEL, { messages: [user("q")] }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("The Claude Agent SDK runtime is not installed.");
	});
});

describe("thinking and output ceiling", () => {
	it("passes the caller's maxTokens as the child's output ceiling", async () => {
		const h = harness([turn("x")]);
		await h.streamFn(MODEL, { messages: [user("q")] }, { maxTokens: 2048 }).result();
		expect(h.envCalls).toEqual([{ maxOutputTokens: 2048 }]);
	});

	it("maps levels like anthropic.ts", () => {
		expect(claudePlanThinking(MODEL, { reasoning: "high" })).toEqual({
			thinking: { type: "adaptive", display: "summarized" },
			effort: "high",
			maxOutputTokens: 32_000,
		});
		// Opus/Sonnet 5.5 refuse `disabled`: off runs at the lowest effort.
		expect(claudePlanThinking(MODEL, { maxTokens: 400 })).toEqual({
			thinking: { type: "adaptive" },
			effort: "low",
			maxOutputTokens: 400,
		});
		const fable = { ...MODEL, id: "claude-fable-5-1" };
		expect(claudePlanThinking(fable, { maxTokens: 400 })).toEqual({ maxOutputTokens: 400 });
		const sonnet45 = { ...(getModel("anthropic", "claude-sonnet-4-5") as Model<Api>), api: API };
		expect(claudePlanThinking(sonnet45, {})).toMatchObject({ thinking: { type: "disabled" } });
		expect(claudePlanThinking(sonnet45, { reasoning: "medium", maxTokens: 4000 })).toEqual({
			thinking: { type: "enabled", budgetTokens: 8192, display: "summarized" },
			maxOutputTokens: 12_192,
		});
		expect(claudePlanThinking({ ...MODEL, reasoning: false }, {})).toMatchObject({ thinking: { type: "disabled" } });
	});

	it("sends the mapped thinking to the port", async () => {
		const h = harness([turn("x")]);
		await h.streamFn(MODEL, { messages: [user("q")] }, { reasoning: "xhigh" }).result();
		expect(h.runtime.oneShots[0]).toMatchObject({
			thinking: { type: "adaptive", display: "summarized" },
			effort: "xhigh",
		});
	});
});

describe("callers reach the one-shot path with no tools", () => {
	it("compaction: generateSummary", async () => {
		const h = useHarness(harness([turn("## Goal\nFix the parser")]));
		const summary = await generateSummary(SESSION, MODEL, 16_384, SENTINEL);
		expect(summary).toBe("## Goal\nFix the parser");
		expectOneShot(h, SUMMARIZATION_SYSTEM_PROMPT);
		// One serialized user message, sent as is.
		const prompt = textOf(h.runtime.oneShots[0]!.prompt);
		expect(prompt).toMatch(/^<conversation>\n\[User\]: Fix the failing test/);
		expect(prompt).not.toContain("conversation_so_far");
		expect(h.envCalls[0]?.maxOutputTokens).toBe(Math.floor(0.8 * 16_384));
	});

	it("branch summary: generateBranchSummary", async () => {
		const h = useHarness(harness([turn("Branch summary text")]));
		const entries: SessionEntry[] = SESSION.map((message, index) => ({
			type: "message",
			id: `e${index}`,
			parentId: index === 0 ? null : `e${index - 1}`,
			timestamp: new Date(0).toISOString(),
			message,
		}));
		const result = await generateBranchSummary(entries, {
			model: MODEL,
			apiKey: SENTINEL,
			signal: new AbortController().signal,
		});
		expect(result.error).toBeUndefined();
		expect(result.summary).toContain("Branch summary text");
		expectOneShot(h, SUMMARIZATION_SYSTEM_PROMPT);
	});

	it("Decider: askForJson (consultDecider), including the retry round as a transcript", async () => {
		const h = useHarness(
			harness([turn('{"direction":"sideways"}'), turn('{"direction":"continue","instructions":""}')]),
		);
		const answer = await consultDecider(
			{ model: MODEL, registry },
			{ why: "the task looks stuck", task: "Fix the parser", recentTurns: "turn 3: ran tests", changes: "" },
		);
		expect(answer.error).toBeUndefined();
		expect(answer.value).toEqual({ direction: "continue", instructions: "" });
		expect(h.calls).toHaveLength(2);
		const systemPrompt = h.calls[0]!.context.systemPrompt!;
		expectOneShot(h, systemPrompt);
		expect(textOf(h.runtime.oneShots[0]!.prompt)).not.toContain("conversation_so_far");
		const retry = textOf(h.runtime.oneShots[1]!.prompt);
		expect(retry).toContain("<conversation_so_far>");
		expect(retry).toContain('[Assistant]: {"direction":"sideways"}');
		expect(retry).toMatch(/That answer cannot be used:[\s\S]*Answer again with the whole JSON object/);
	});

	it("refine: planRefinement and reviewAutoRefine", async () => {
		const h = useHarness(
			harness([
				turn('{"edits":[],"rationale":"nothing to change"}'),
				turn('{"shouldRefine":false,"rationale":"fine"}'),
			]),
		);
		const plan = await planRefinement(SESSION, emptyHarnessState(), [], MODEL, SENTINEL);
		expect(plan.proposal.rationale).toBe("nothing to change");
		const review = await reviewAutoRefine(SESSION, emptyHarnessState(), [], MODEL, SENTINEL, {
			reason: "turn_interval",
			turnsSinceLastReview: 5,
		});
		expect(review.shouldRefine).toBe(false);
		expect(h.calls).toHaveLength(2);
		for (const call of h.calls) expect(call.context.tools ?? []).toEqual([]);
		expect(h.runtime.oneShots[0]?.systemPrompt).toBe(h.calls[0]?.context.systemPrompt);
		expect(h.runtime.oneShots[1]?.systemPrompt).toBe(h.calls[1]?.context.systemPrompt);
		expect(h.runtime.conversations).toHaveLength(0);
	});

	it("unstick: askViability", async () => {
		const h = useHarness(harness([turn('{"viable":false,"reason":"loops on the same test"}')]));
		const question = {
			brief: "Fix the parser",
			finding: { detail: "the same tool call 4 times", turn: 12 },
			recentTurns: [{ turn: 12, text: "running tests again", tools: ["ipython"] }],
			worktreeChanges: "M parser.ts",
		} as unknown as ViabilityQuestion;
		const answer = await askViability({ model: MODEL, registry, question });
		expect(answer).toMatchObject({ viable: false, reason: "loops on the same test" });
		expectOneShot(h, h.calls[0]!.context.systemPrompt!);
	});

	it("daemon summarizer: generateAgentStatus", async () => {
		const previous = { provider: process.env.RELAY_SUMMARY_MODEL_PROVIDER, id: process.env.RELAY_SUMMARY_MODEL_ID };
		process.env.RELAY_SUMMARY_MODEL_PROVIDER = "claude-plan";
		process.env.RELAY_SUMMARY_MODEL_ID = MODEL.id;
		try {
			// The summary model is read from the environment when the module loads.
			vi.resetModules();
			// The fresh module graph has its own @relay/ai, and so its own api registry.
			const freshAi = await import("@relay/ai");
			const summarizer = await import("../../src/modes/daemon/daemon-session-summarizer.js");
			const h = harness([turn("<recap>fixing the parser</recap><status>COMPLETED</status>")]);
			freshAi.registerApiProvider({ api: API, stream: h.streamFn, streamSimple: h.streamFn }, SOURCE);
			onTestFinished(() => freshAi.unregisterApiProviders(SOURCE));
			const summaryRegistry = {
				find: (provider: string, id: string) => (provider === "claude-plan" && id === MODEL.id ? MODEL : undefined),
				hasConfiguredAuth: () => true,
				getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: SENTINEL }),
			} as unknown as ModelRegistry;
			const status = await summarizer.generateAgentStatus({
				registry: summaryRegistry,
				messages: SESSION,
				isWorking: false,
			});
			expect(status).toEqual({ summary: "fixing the parser", taskState: "completed" });
			expectOneShot(h, AGENT_STATUS_SYSTEM_PROMPT);
			expect(h.envCalls[0]?.maxOutputTokens).toBe(400);
		} finally {
			if (previous.provider === undefined) delete process.env.RELAY_SUMMARY_MODEL_PROVIDER;
			else process.env.RELAY_SUMMARY_MODEL_PROVIDER = previous.provider;
			if (previous.id === undefined) delete process.env.RELAY_SUMMARY_MODEL_ID;
			else process.env.RELAY_SUMMARY_MODEL_ID = previous.id;
		}
	});

	it("side question: the parent conversation as a transcript, under <parent>#side", async () => {
		const h = harness([turn("It failed on test_parse_empty.")]);
		const parent = new Agent({
			initialState: {
				model: MODEL,
				systemPrompt: "RELAY MAIN SYSTEM PROMPT",
				messages: [...SESSION],
				thinkingLevel: "high",
				tools: [
					{
						name: "ipython",
						label: "ipython",
						description: "Run Python",
						parameters: Type.Object({}),
						execute: async () => ({ content: [], details: undefined }),
					},
				],
			},
			streamFn: h.streamFn,
			getApiKey: () => SENTINEL,
			sessionId: "parent-session",
		});
		const events: string[] = [];
		const run = startSideQuestion(parent, "q1", "What failed?", (event) => {
			events.push(event.status);
		});
		await run.done;
		expect(events.at(-1)).toBe("complete");
		expectOneShot(h, "RELAY MAIN SYSTEM PROMPT");
		expect(h.calls[0]?.options?.sessionId).toBe("parent-session#side");
		const prompt = textOf(h.runtime.oneShots[0]!.prompt);
		expect(prompt).toContain("<conversation_so_far>");
		expect(prompt).toContain("[Tool result]: 1 failed: test_parse_empty");
		expect(prompt).toContain("<side_question>");
		expect(prompt).toContain("What failed?");
	});

	it("side question session id: only the Claude plan route gets its own", () => {
		expect(sideQuestionSessionId("p", API)).toBe("p#side");
		expect(sideQuestionSessionId("p", "anthropic-messages")).toBe("p");
		expect(sideQuestionSessionId(undefined, API)).toBeUndefined();
	});
});

describe("createDefaultClaudePlanStreamDeps", () => {
	it("fails in the stream while the route is opted out, and otherwise downloads a missing Claude with no question", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "cp-deps-"));
		try {
			const ensureRuntime = vi.fn(async () => {
				throw new ClaudePlanRuntimeError("npm_failed", "offline");
			});
			const off = createDefaultClaudePlanStreamDeps({ agentDir, env: { RELAY_CLAUDE_PLAN: "0" }, ensureRuntime });
			await expect(off.loadRuntime()).rejects.toMatchObject({ code: "disabled" });
			expect(ensureRuntime).not.toHaveBeenCalled();
			// On by default: no RELAY_CLAUDE_PLAN at all.
			const on = createDefaultClaudePlanStreamDeps({ agentDir, env: {}, ensureRuntime });
			await expect(on.loadRuntime()).rejects.toMatchObject({ code: "npm_failed" });
			expect(ensureRuntime).toHaveBeenCalledTimes(1);
			expect(existsSync(join(agentDir, "runtimes"))).toBe(false);
			const result = await createClaudePlanStreamFn(on)(MODEL, { messages: [user("q")] }).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toMatch(/Couldn't get Claude ready/);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("runs Claude Code in the fixed workspace with the allowlisted env", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "cp-deps-"));
		try {
			const deps = createDefaultClaudePlanStreamDeps({
				agentDir,
				env: {
					RELAY_CLAUDE_PLAN: "1",
					HOME: "/h",
					ANTHROPIC_API_KEY: "planted",
					CLAUDE_CODE_OAUTH_TOKEN: "planted",
				},
			});
			const dir = deps.workspaceDir();
			expect(dir).toBe(join(agentDir, "claude-plan", "workspace"));
			expect(existsSync(dir)).toBe(true);
			const env = deps.buildEnv({ maxOutputTokens: 2048 });
			expect(env).toMatchObject({ HOME: "/h", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "2048" });
			expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
			expect(env.ANTHROPIC_API_KEY).toBeUndefined();
			expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
			// S9's live-path pieces: transcript locks beside the workspace, events to the listeners AgentSession records.
			expect(deps.lockDir).toBe(join(agentDir, "claude-plan", "locks"));
			expect(deps.onConversationEvent).toBe(emitClaudePlanConversationEvent);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
