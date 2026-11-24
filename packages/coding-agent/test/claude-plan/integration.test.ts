/**
 * S10: the Claude plan route inside the rest of Relay, on the fake port. Per-session stream settings, Claude Code's
 * overhead usage (session file, telemetry, account usage, queue ledger, never a budget), the unattended opt-in, the
 * queue's handling of a plan limit, and the provider-hook warning. Nothing here runs a real Claude Code.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type Context,
	fauxAssistantMessage,
	fauxToolCall,
	getModel,
	type Model,
	registerFauxProvider,
	Type,
	type Usage,
} from "@relay/ai";
import { QueueStore, runSupervisor } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.js";
import { addAutonomousUsage, createAutonomousRuntimeState } from "../../src/core/autonomous.js";
import type { ClaudePlanStreamDeps } from "../../src/core/claude-plan/live.js";
import {
	CLAUDE_PLAN_OVERHEAD_DIAGNOSTIC,
	ClaudePlanOverheadMeter,
	claudePlanOverheadUsage,
	SDK_OVERHEAD_USAGE_ENTRY,
} from "../../src/core/claude-plan/overhead.js";
import { ClaudePlanRuntimeError, type EnsureClaudeAgentSdkRuntimeOptions } from "../../src/core/claude-plan/runtime.js";
import type { SdkMessage, SdkRateLimitEvent, SdkResultMessage } from "../../src/core/claude-plan/sdk-types.js";
import {
	configureClaudePlanSession,
	configureClaudePlanStream,
	createClaudePlanStreamFn,
	forgetClaudePlanSession,
	streamClaudePlan,
} from "../../src/core/claude-plan/stream.js";
import {
	CLAUDE_PLAN_UNATTENDED_REFUSED,
	claudePlanExtensionHookWarning,
	claudePlanUnattendedRefusal,
} from "../../src/core/claude-plan/unattended.js";
import { goalTokenDeltaForUsage } from "../../src/core/goals.js";
import { ModelRegistry } from "../../src/core/model-registry.js";
import { AttemptSpend, CLAUDE_PLAN_SESSION_LOCKED, lastModelFailure } from "../../src/core/queue/task-runner.js";
import { toUsagePayload } from "../../src/core/relay-account/usage.js";
import { createAgentSession } from "../../src/core/sdk.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { installAgentTelemetry, type SessionUsage, type TelemetrySink } from "../../src/core/telemetry.js";
import { createHarness, getMessageText, type Harness } from "../suite/harness.js";
import { FakeClaudeRuntime } from "./fakes/fake-port.js";
import { buildResult, buildSdkTurn, type ScriptedReply } from "./fakes/frames.js";

const anthropicSonnet = getModel("anthropic", "claude-sonnet-5-5") as Model<Api>;
const MODEL: Model<Api> = { ...anthropicSonnet, provider: "claude-plan", api: "claude-agent-sdk" };
const ASK: Context = { messages: [{ role: "user", content: "q", timestamp: 0 }] };

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

describe("per-session stream settings", () => {
	let agentDir: string;
	const env = { RELAY_CLAUDE_PLAN: "1" };

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "cp-s10-"));
	});

	afterEach(() => {
		forgetClaudePlanSession("interactive");
		forgetClaudePlanSession("headless");
		configureClaudePlanStream({});
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("keeps two sessions of one process apart: each says the one-time download where its person sees it", async () => {
		const said: string[] = [];
		const ensureRuntime = vi.fn(async (options: EnsureClaudeAgentSdkRuntimeOptions) => {
			await options.consent({
				sdkVersion: "0",
				claudeCodeVersion: "0",
				platform: "darwin-arm64",
				installDir: agentDir,
				binaryBytes: 1,
			});
			throw new ClaudePlanRuntimeError("npm_failed", "offline");
		});
		configureClaudePlanSession("interactive", {
			agentDir,
			env,
			ensureRuntime,
			onInstall: (event) => said.push(`interactive ${event.phase}: ${event.line}`),
		});
		// Configured last, as a daemon worker would configure a headless session after an interactive one.
		configureClaudePlanSession("headless", {
			agentDir,
			env,
			ensureRuntime,
			onInstall: (event) => said.push(`headless ${event.phase}`),
		});
		configureClaudePlanStream({
			agentDir,
			env,
			ensureRuntime,
			onInstall: (event) => said.push(`default ${event.phase}`),
		});

		const [headless, interactive, unknown] = await Promise.all([
			streamClaudePlan(MODEL, ASK, { sessionId: "headless" }).result(),
			streamClaudePlan(MODEL, ASK, { sessionId: "interactive" }).result(),
			streamClaudePlan(MODEL, ASK, { sessionId: "never-configured" }).result(),
		]);
		const side = await streamClaudePlan(MODEL, ASK, { sessionId: "interactive#side" }).result();
		for (const result of [headless, interactive, unknown, side]) {
			expect(result.errorMessage).toMatch(/Couldn't get Claude ready/);
		}
		// Nobody was asked; each session's own listener heard its download, a side question its parent's.
		expect(said.sort()).toEqual([
			"default start",
			"headless start",
			"interactive start: Getting Claude ready (one-time, about 165 MB)…",
			"interactive start: Getting Claude ready (one-time, about 165 MB)…",
		]);

		// Disposed: the session's settings are gone and its calls fall back to the default.
		forgetClaudePlanSession("interactive");
		await streamClaudePlan(MODEL, ASK, { sessionId: "interactive" }).result();
		expect(said.filter((line) => line === "default start")).toHaveLength(2);
	});
});

describe("Claude Code overhead usage", () => {
	it("is what result.modelUsage counts beyond the streamed requests, once, across a query", () => {
		const meter = new ClaudePlanOverheadMeter();
		const first = buildSdkTurn(
			{ content: [{ type: "text", text: "a" }], usage: { input_tokens: 100, output_tokens: 10 } },
			{ sessionId: "s", withoutResult: true },
		);
		for (const frame of first) expect(meter.observe(frame)).toBeUndefined();
		const result = (modelUsage: SdkResultMessage["modelUsage"]): SdkMessage => ({
			...buildResult({ content: [] }, { sessionId: "s" }),
			modelUsage,
		});
		const usage = (input: number, output: number) => ({
			inputTokens: input,
			outputTokens: output,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			webSearchRequests: 0,
			costUSD: 0,
			contextWindow: 1_000_000,
			maxOutputTokens: 64_000,
		});
		// The streamed request plus a request Claude Code made on its own (another model).
		expect(
			meter.observe(result({ "claude-sonnet-5-5": usage(100, 10), "claude-haiku-4-5": usage(300, 40) })),
		).toEqual({ input: 300, output: 40, cacheRead: 0, cacheWrite: 0 });
		// modelUsage is cumulative: the same totals again add nothing.
		expect(
			meter.observe(result({ "claude-sonnet-5-5": usage(100, 10), "claude-haiku-4-5": usage(300, 40) })),
		).toBeUndefined();
		// A second streamed request and a little more overhead.
		for (const frame of buildSdkTurn(
			{ content: [{ type: "text", text: "b" }], usage: { input_tokens: 50, output_tokens: 5 } },
			{ sessionId: "s", withoutResult: true },
		)) {
			meter.observe(frame);
		}
		expect(
			meter.observe(result({ "claude-sonnet-5-5": usage(160, 15), "claude-haiku-4-5": usage(300, 40) })),
		).toEqual({ input: 10, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	it("rides on the call's message as a diagnostic, priced at list price, and never in its usage", async () => {
		const reply: ScriptedReply = {
			content: [{ type: "text", text: "pong" }],
			usage: { input_tokens: 1000, output_tokens: 100 },
		};
		const frames = buildSdkTurn(reply, { sessionId: "s" });
		const final = frames.at(-1) as SdkResultMessage;
		final.modelUsage = {
			...final.modelUsage,
			"claude-haiku-4-5": { ...final.modelUsage["claude-sonnet-5-5"]!, inputTokens: 2000, outputTokens: 50 },
		};
		const runtime = new FakeClaudeRuntime({ oneShots: [frames] });
		const deps: ClaudePlanStreamDeps = {
			loadRuntime: async () => ({ runtime }),
			workspaceDir: () => "/w",
			buildEnv: () => ({}),
		};
		const message = await createClaudePlanStreamFn(deps)(MODEL, ASK, { sessionId: "s" }).result();
		expect(message.stopReason).toBe("stop");
		expect(message.usage).toMatchObject({ input: 1000, output: 100 });
		const overhead = claudePlanOverheadUsage(message);
		expect(overhead).toMatchObject({ input: 2000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 2050 });
		// At Sonnet 5.5's list price, as the rest of the session's dollars are.
		const expected = (2000 * MODEL.cost.input + 50 * MODEL.cost.output) / 1_000_000;
		expect(overhead?.cost.total).toBeCloseTo(expected, 10);
		expect(message.diagnostics?.filter((d) => d.type === CLAUDE_PLAN_OVERHEAD_DIAGNOSTIC)).toHaveLength(1);
	});

	describe("in a session", () => {
		let harness: Harness;
		const overheadUsage: Usage = {
			input: 40_000,
			output: 200,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 40_200,
			cost: { input: 0.012, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.015 },
		};
		const withOverhead = (text: string): AssistantMessage => ({
			...fauxAssistantMessage(text),
			usage: { ...zeroUsage(), cost: { ...zeroUsage().cost, total: 0.01 } },
			diagnostics: [
				{ type: CLAUDE_PLAN_OVERHEAD_DIAGNOSTIC, timestamp: Date.now(), details: { usage: overheadUsage } },
			],
		});

		afterEach(() => {
			harness?.cleanup();
			vi.unstubAllEnvs();
		});

		it("is kept beside the reply, counted as spend, and left out of the goal and autonomous budgets", async () => {
			vi.stubEnv("RELAY_TELEMETRY", "1");
			vi.stubEnv("DO_NOT_TRACK", "");
			// A budget the first reply uses up, so the goal stops there (budget_limited) instead of continuing.
			harness = await createHarness({
				provider: "claude-plan",
				persistSession: true,
				initialGoal: { objective: "Ship it", tokenBudget: 1 },
			});
			const reports: SessionUsage[] = [];
			const sink: TelemetrySink = { capture: () => {}, flush: async () => {} };
			installAgentTelemetry(harness.session, {
				agentDir: harness.tempDir,
				settingsManager: harness.settingsManager,
				sink,
				onSessionUsage: (usage) => reports.push(usage),
			});
			// The reply Claude Code's overhead rides on, then the turn the goal's budget limit asks for.
			harness.setResponses([withOverhead("done"), fauxAssistantMessage("Stopping at the budget.")]);
			await harness.session.prompt("go");
			const replies = harness.session.messages.filter((m) => m.role === "assistant") as AssistantMessage[];
			const streamed = (pick: (usage: Usage) => number) => replies.reduce((sum, m) => sum + pick(m.usage), 0);

			const reply = harness.session.messages.find(
				(m) => m.role === "assistant" && claudePlanOverheadUsage(m as AssistantMessage),
			) as AssistantMessage;
			const replyTokens = goalTokenDeltaForUsage(reply.usage);
			// The session file: an sdk_overhead_usage entry beside the reply.
			const entries = harness.sessionManager.getEntries();
			const entry = entries.find((e) => e.type === "custom" && e.customType === SDK_OVERHEAD_USAGE_ENTRY);
			expect(entry).toMatchObject({ data: { provider: "claude-plan", usage: overheadUsage } });
			// Budgets read the reply's usage only: the goal's, and the autonomous one (fed the same `usage`).
			expect(harness.session.goalState).toMatchObject({ status: "budget_limited", tokensUsed: replyTokens });
			expect(replyTokens).toBeLessThan(overheadUsage.input);
			const autonomous = createAutonomousRuntimeState({ enabled: true });
			addAutonomousUsage(autonomous, reply.usage);
			expect(autonomous.tokensUsed).toBe(reply.usage.input + reply.usage.output);
			// What the session shows as spend includes it.
			const stats = harness.session.getSessionStats();
			expect(stats.cost).toBeCloseTo(streamed((u) => u.cost.total) + overheadUsage.cost.total, 10);
			expect(stats.tokens.input).toBe(streamed((u) => u.input) + overheadUsage.input);
			// The queue's ledger (an attempt's spend) includes it.
			const spend = new AttemptSpend();
			spend.add(reply);
			expect(spend.costUsd).toBeCloseTo(reply.usage.cost.total + overheadUsage.cost.total, 10);
			expect(spend.tokens.input).toBe(reply.usage.input + overheadUsage.input);

			// Telemetry and the account's usage row: counted, marked as the Claude plan, nothing naming the account.
			harness.session.dispose();
			await vi.waitFor(() => expect(reports).toHaveLength(1));
			// Claude Code's overhead adds tokens and dollars, not model calls of Relay's.
			expect(reports[0]).toMatchObject({ via: "claude-plan", modelCallCount: replies.length });
			expect(reports[0]!.costUsd).toBeCloseTo(streamed((u) => u.cost.total) + overheadUsage.cost.total, 10);
			expect(reports[0]!.inputTokens).toBe(streamed((u) => u.input) + overheadUsage.input);
			const payload = toUsagePayload(reports[0]!);
			expect(payload.via).toBe("claude-plan");
			expect(JSON.stringify(payload)).not.toMatch(/@|email/i);
		});

		it("leaves sessions on other providers exactly as they were", async () => {
			vi.stubEnv("RELAY_TELEMETRY", "1");
			vi.stubEnv("DO_NOT_TRACK", "");
			harness = await createHarness({ persistSession: true });
			const reports: SessionUsage[] = [];
			installAgentTelemetry(harness.session, {
				agentDir: harness.tempDir,
				settingsManager: harness.settingsManager,
				sink: { capture: () => {}, flush: async () => {} },
				onSessionUsage: (usage) => reports.push(usage),
			});
			harness.setResponses([fauxAssistantMessage("done")]);
			await harness.session.prompt("go");
			expect(
				harness.sessionManager
					.getEntries()
					.some((e) => e.type === "custom" && e.customType === SDK_OVERHEAD_USAGE_ENTRY),
			).toBe(false);
			harness.session.dispose();
			await vi.waitFor(() => expect(reports).toHaveLength(1));
			expect(reports[0]?.via).toBeUndefined();
			expect("via" in toUsagePayload(reports[0]!)).toBe(false);
		});
	});
});

describe("unattended use of the Claude plan", () => {
	const allow = (value: boolean) => SettingsManager.inMemory({ claude: { allowUnattended: value } });

	it("is refused in one line unless claude.allowUnattended is true, and other providers never ask", () => {
		expect(claudePlanUnattendedRefusal([MODEL], allow(false))).toBe(CLAUDE_PLAN_UNATTENDED_REFUSED);
		expect(CLAUDE_PLAN_UNATTENDED_REFUSED).not.toContain("\n");
		expect(
			claudePlanUnattendedRefusal(["anthropic/claude-opus-5", "claude-plan/claude-sonnet-5-5"], allow(false)),
		).toBe(CLAUDE_PLAN_UNATTENDED_REFUSED);
		expect(claudePlanUnattendedRefusal([MODEL], allow(true))).toBeUndefined();
		expect(claudePlanUnattendedRefusal([anthropicSonnet, "openai-codex/gpt-5.5"], allow(false))).toBeUndefined();
		// A project's settings cannot opt a person in.
		expect(SettingsManager.inMemory().getClaudeAllowUnattended()).toBe(false);
	});

	describe("in a session", () => {
		let dir: string;
		let unregister: (() => void) | undefined;

		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "cp-s10-unattended-"));
		});

		afterEach(() => {
			unregister?.();
			rmSync(dir, { recursive: true, force: true });
		});

		async function start(options: { autonomous: boolean; allowUnattended?: boolean }) {
			const faux = registerFauxProvider({ provider: "claude-plan", api: "faux-claude-plan" });
			unregister = () => faux.unregister();
			const model = faux.getModel();
			const auth = AuthStorage.inMemory();
			auth.setRuntimeApiKey("claude-plan", "faux-key");
			const registry = ModelRegistry.inMemory(auth);
			registry.registerProvider("claude-plan", {
				baseUrl: model.baseUrl,
				apiKey: "faux-key",
				api: faux.api,
				models: faux.models.map((m) => ({
					id: m.id,
					name: m.name,
					api: m.api,
					reasoning: m.reasoning,
					input: m.input,
					cost: m.cost,
					contextWindow: m.contextWindow,
					maxTokens: m.maxTokens,
					baseUrl: m.baseUrl,
				})),
			});
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				model,
				modelRegistry: registry,
				settingsManager: SettingsManager.inMemory(
					options.allowUnattended === undefined ? {} : { claude: { allowUnattended: options.allowUnattended } },
				),
				sessionManager: SessionManager.inMemory(),
				...(options.autonomous ? { autonomous: { enabled: true, maxTurns: 1, maxContinuations: 1 } } : {}),
			});
			return { session, faux };
		}

		it("refuses an autonomous turn on a Claude plan model before any request, without the opt-in", async () => {
			const { session, faux } = await start({ autonomous: true });
			faux.setResponses([fauxAssistantMessage("should not run")]);
			await session.prompt("work on it");
			const last = session.messages.filter((m) => m.role === "assistant").at(-1) as AssistantMessage;
			expect(last.stopReason).toBe("error");
			expect(last.errorMessage).toBe(CLAUDE_PLAN_UNATTENDED_REFUSED);
			expect(faux.getPendingResponseCount()).toBe(1);
			session.dispose();
		});

		it("runs it with claude.allowUnattended, and never asks an interactive turn", async () => {
			const allowed = await start({ autonomous: true, allowUnattended: true });
			allowed.faux.setResponses([fauxAssistantMessage("ran")]);
			await allowed.session.prompt("work on it");
			expect(allowed.faux.getPendingResponseCount()).toBe(0);
			allowed.session.dispose();
			unregister?.();

			const interactive = await start({ autonomous: false });
			interactive.faux.setResponses([fauxAssistantMessage("ran")]);
			await interactive.session.prompt("hello");
			expect(interactive.faux.getPendingResponseCount()).toBe(0);
			// Turning autonomous mode on is refused in the same words.
			await interactive.session.prompt("/autonomous on");
			expect(interactive.session.getAutonomousStatus().enabled).toBe(false);
			expect(interactive.session.messages.map((m) => getMessageText(m)).join("\n")).toContain(
				`Command failed: ${CLAUDE_PLAN_UNATTENDED_REFUSED}`,
			);
			interactive.session.dispose();
		});
	});
});

describe("a plan limit in the queue", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "cp-s10-queue-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function git(cwd: string, ...args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	}

	it("goes back to the queue until resetsAt without spending the attempt", async () => {
		// The frames Claude Code sends when the plan's five-hour limit rejects a request.
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;
		const rateLimit: SdkRateLimitEvent = {
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" },
			uuid: "u",
			session_id: "s",
		};
		const failure: SdkMessage[] = [
			rateLimit,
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
				api_error_status: 429,
				terminal_reason: "api_error",
				modelUsage: {},
			},
		];
		const runtime = new FakeClaudeRuntime({ oneShots: [failure] });
		const deps: ClaudePlanStreamDeps = {
			loadRuntime: async () => ({ runtime }),
			workspaceDir: () => "/w",
			buildEnv: () => ({}),
		};
		const message = await createClaudePlanStreamFn(deps)(MODEL, ASK, { sessionId: "task" }).result();
		const ended = lastModelFailure([message]);
		expect(ended?.providerLimit).toEqual({ message: message.errorMessage, retryAt: resetsAt * 1000 });

		const repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		const store = await QueueStore.init(join(root, "state"), {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "On the plan", brief: "On the plan" });
		const summary = await runSupervisor({
			repo,
			store,
			runner: { run: async () => ({ ...ended }) },
			commands: { initialize: [], maintenance: [], gates: ["true"] },
			worktreesDir: join(root, "worktrees"),
			runsAlone: () => true,
		});
		expect(summary).toMatchObject({ stopReason: "provider_limit", providerLimit: { retryAt: resetsAt * 1000 } });
		const [task] = (await store.read()).tasks;
		expect(task).toMatchObject({ status: "queued", attempts: 0 });
	});

	it("treats a session another Relay process holds as not now, not as the task failing", () => {
		const locked: AssistantMessage = {
			...fauxAssistantMessage(""),
			provider: "claude-plan",
			stopReason: "error",
			errorMessage: "This Claude plan session is open in another Relay process.",
			diagnostics: [
				{
					type: "provider_stream_failure",
					timestamp: 0,
					details: { kind: "unknown", providerErrorType: CLAUDE_PLAN_SESSION_LOCKED },
				},
			],
		};
		expect(lastModelFailure([locked])).toEqual({
			error: locked.errorMessage,
			providerLimit: {
				message: locked.errorMessage,
				what: "this task's Claude plan session is open in another Relay process",
				nextStep: "Close that Relay session, or let it finish, then run `relay queue run` again",
			},
		});
	});
});

describe("a stop at a turn boundary", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("lands before the next Claude plan request, as the queue's pause, BLOCKED.md and turn budget expect", async () => {
		harness = await createHarness({
			provider: "claude-plan",
			// The session's own work on turn_end (extensions, persistence) takes a moment, as it does in a real run.
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", async () => {
						await new Promise((resolve) => setTimeout(resolve, 50));
					});
				},
			],
			tools: [
				{
					name: "step",
					label: "step",
					description: "Does one step.",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
				},
			],
		});
		const session = harness.session;
		// What the queue's task runner does: it stops the session from its turn_end listener.
		session.subscribe((event) => {
			if (event.type === "turn_end") void session.abort();
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("step", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("a request nobody asked for"),
		]);
		await session.prompt("Take one step.");
		await session.waitForIdle();
		expect(harness.faux.state.callCount).toBe(1);
		expect(session.messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
	});
});

describe("extension provider hooks", () => {
	it("warn while a Claude plan model is active, since Claude Code sends the requests", () => {
		const hooks = (names: string[]) => ({ hasHandlers: (event: string) => names.includes(event) });
		expect(claudePlanExtensionHookWarning(MODEL, hooks(["before_provider_request"]))).toMatch(
			/before_provider_request.*through Claude Code/,
		);
		expect(
			claudePlanExtensionHookWarning(MODEL, hooks(["before_provider_request", "after_provider_response"])),
		).toContain("before_provider_request and after_provider_response");
		expect(claudePlanExtensionHookWarning(MODEL, hooks(["tool_call"]))).toBeUndefined();
		expect(claudePlanExtensionHookWarning(anthropicSonnet, hooks(["before_provider_request"]))).toBeUndefined();
	});
});
