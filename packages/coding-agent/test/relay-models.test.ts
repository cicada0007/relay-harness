/**
 * Relay models (D-117): the account's roster and when they are offered, the registry's models, sign-in and headers,
 * auto's picks and their rules, learning, the router's plan on Relay models, the reviewer of another family, the run's
 * combination line and what a gateway error does to a queue task. No paid call: the fake gateway answers on 127.0.0.1.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
	relayModelsErrorFrom,
	setBedrockProviderModule,
	streamSimple,
} from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bedrockProviderModule } from "../../ai/src/bedrock-provider.js";
import { startFakeGateway } from "../../ai/test/relay-gateway-fake.js";
import { relayArch } from "../src/core/arch/arch.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { Usability } from "../src/core/meta/router/harnesses.js";
import { planRoute } from "../src/core/meta/router/route.js";
import { routerRules } from "../src/core/meta/router/table.js";
import type { ArmOutcome, HarnessId, MetaTask, TaskDifficulty, TaskKind, TaskProfile } from "../src/core/meta/types.js";
import { VerifyBudget } from "../src/core/meta/verify/budget.js";
import type { VerifyContext } from "../src/core/meta/verify/context.js";
import { crossReview } from "../src/core/meta/verify/review.js";
import { verifyRules } from "../src/core/meta/verify/switch.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { findInitialModel } from "../src/core/model-resolver.js";
import { askForJson } from "../src/core/queue/decider.js";
import { lastModelFailure } from "../src/core/queue/task-runner.js";
import { parsePlan, writePlanCache } from "../src/core/relay-account/plan.js";
import { saveRelayAccount } from "../src/core/relay-account/store.js";
import { RelayCombination } from "../src/core/relay-models/combination.js";
import { learnedSwap, relayModelStats } from "../src/core/relay-models/learn.js";
import {
	relayFinalCheck,
	relayHelper,
	relayPlanner,
	relayReviewerFor,
	relayTaskPicks,
} from "../src/core/relay-models/picks.js";
import { relayTaskHeaders } from "../src/core/relay-models/registry.js";
import {
	mergeRoster,
	parseRelayRoster,
	type RelayModelsState,
	refreshRelayRoster,
	relayModelsState,
	relayRosterCachePath,
} from "../src/core/relay-models/roster.js";

const SERVER = "https://relayevals.example";
const PRODUCER = `producer:${"a".repeat(64)}`;

type On = Extract<RelayModelsState, { on: true }>;
const onState = (plan: "free" | "pro"): On => ({
	on: true,
	models: mergeRoster(undefined, plan),
	plan,
	source: "built-in",
});

let agentDir: string;
const savedEnv = { ...process.env };

function signIn(plan: "free" | "pro" = "pro"): void {
	saveRelayAccount(
		{ server: SERVER, producerId: PRODUCER, token: "account-token", githubLogin: "someone", linkedAt: "2026-11-17" },
		join(agentDir, "relay-account", "account.json"),
	);
	const parsed = parsePlan({ plan });
	if (!parsed) throw new Error("plan");
	writePlanCache(
		{ server: SERVER, producerId: PRODUCER, fetchedAt: new Date().toISOString(), plan: parsed },
		join(agentDir, "plan.json"),
	);
}

function registry(): ModelRegistry {
	return ModelRegistry.create(AuthStorage.inMemory(), join(agentDir, "models.json"), join(agentDir, "catalog.json"));
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "relay-models-"));
	// Nothing of this machine's own keys: only what a test gives.
	for (const name of Object.keys(process.env)) {
		if (/(_API_KEY|_TOKEN|^AWS_|^GOOGLE_|^AZURE_)/u.test(name)) delete process.env[name];
	}
	delete process.env.RELAY_MODELS_URL;
	process.env.RELAY_MODELS = "1";
});

afterEach(() => {
	process.env = { ...savedEnv };
	rmSync(agentDir, { recursive: true, force: true });
});

describe("when Relay models are offered", () => {
	it("never to a machine that is not signed in, nor with RELAY_MODELS=0", () => {
		expect(relayModelsState({ agentDir }).on).toBe(false);
		signIn();
		expect(relayModelsState({ agentDir, env: { RELAY_MODELS: "0" } })).toMatchObject({ on: false });
	});

	it("before the gateway has answered, only with RELAY_MODELS=1, from the built-in roster", () => {
		signIn();
		expect(relayModelsState({ agentDir, env: {} })).toEqual({
			on: false,
			why: "Relay's model service has not answered this machine yet",
		});
		const state = relayModelsState({ agentDir, env: { RELAY_MODELS: "1" } });
		expect(state).toMatchObject({ on: true, source: "built-in", plan: "pro" });
		expect(state.on && state.models.map((model) => model.slug)).toHaveLength(10);
	});

	it("Free plans may use small and standard models only", () => {
		signIn("free");
		const state = relayModelsState({ agentDir }) as On;
		expect(state.models.filter((model) => !model.allowed).map((model) => model.slug)).toEqual([
			"kimi-k3.1",
			"kimi-k3",
		]);
	});

	it("the live roster wins over the built-in one, and models_off turns them off", async () => {
		signIn();
		const gateway = await startFakeGateway();
		try {
			gateway.roster = {
				status: 200,
				body: {
					models: [
						{ slug: "glm-5", label: "GLM-5", tier: "standard", allowed: true, price: { input: 1.25, output: 4 } },
						{
							slug: "kimi-k3.1",
							label: "Kimi K3.1",
							tier: "frontier",
							allowed: false,
							price: { input: 5.5, output: 27.5 },
						},
					],
					balance: 7.5,
				},
			};
			await refreshRelayRoster({ agentDir, env: { RELAY_MODELS_URL: gateway.base } });
			expect(gateway.requests[0]?.headers.authorization).toBe("Bearer account-token");
			expect(gateway.requests[0]?.headers["x-relay-machine"]).toBe(PRODUCER);
			const state = relayModelsState({ agentDir, env: {} }) as On;
			expect(state).toMatchObject({ on: true, source: "live", balance: 7.5 });
			// The built-in order; the live permission and price.
			expect(state.models.map((model) => [model.slug, model.allowed, model.price?.input])).toEqual([
				["kimi-k3.1", false, 5.5],
				["glm-5", true, 1.25],
			]);

			gateway.roster = { status: 503, body: { error: "models_off" } };
			await refreshRelayRoster({ agentDir, env: { RELAY_MODELS_URL: gateway.base }, refresh: true });
			expect(relayModelsState({ agentDir, env: {} })).toMatchObject({ on: false });
			expect(JSON.parse(readFileSync(relayRosterCachePath(agentDir), "utf8")).off).toBe(true);

			// Unreachable: the last answer stands.
			gateway.roster = { status: 500, body: {} };
			await refreshRelayRoster({ agentDir, env: { RELAY_MODELS_URL: gateway.base }, refresh: true });
			expect(JSON.parse(readFileSync(relayRosterCachePath(agentDir), "utf8")).off).toBe(true);
		} finally {
			await gateway.close();
		}
	});

	it("reads the roster defensively", () => {
		expect(parseRelayRoster({ nope: 1 })).toBeUndefined();
		expect(
			parseRelayRoster({
				models: [{ slug: "a", tier: "giant" }, { tier: "small" }, { slug: "b", price_in: 1, price_out: 2 }],
			}),
		).toEqual({ models: [{ slug: "b", price: { input: 1, output: 2 } }] });
	});
});

describe("Relay models in the model registry", () => {
	it("are listed under relay at the customer's price, signed in with the account's token and Relay's headers", async () => {
		signIn();
		const models = registry();
		const qwen = models.find("relay", "qwen3-coder-next");
		expect(qwen).toMatchObject({
			api: "relay-models",
			name: "Qwen3 Coder Next",
			baseUrl: "https://relayevals.com/api/models",
		});
		expect(qwen?.cost.input).toBeCloseTo(0.625, 6);
		expect(qwen?.cost.output).toBeCloseTo(1.5, 6);
		expect(models.getProviderDisplayName("relay")).toBe("Relay models");
		models.setRelayTask({ id: "t0007", limitUsd: () => 0.5 });
		const auth = await models.getApiKeyAndHeaders(qwen!);
		expect(auth).toEqual({
			ok: true,
			apiKey: "account-token",
			headers: { "x-relay-machine": PRODUCER, "x-relay-task": "t0007", "x-relay-task-limit-usd": "0.50" },
		});
	});

	it("say why a Free plan cannot use a frontier model, and never offer it", () => {
		signIn("free");
		const models = registry();
		expect(models.getUnavailableReason({ provider: "relay", id: "kimi-k3.1" })).toMatch(
			/Free plans use small and standard/u,
		);
		expect(models.getAvailable().some((model) => model.id === "kimi-k3.1")).toBe(false);
		expect(models.getAvailable().some((model) => model.id === "glm-5")).toBe(true);
	});

	it("are not listed when the machine is not signed in", () => {
		expect(
			registry()
				.getAll()
				.some((model) => model.provider === "relay"),
		).toBe(false);
	});

	it("are what a session starts on only when nothing of the person's own can run: Qwen3 Coder Next", async () => {
		signIn();
		const models = registry();
		const nothingElse = await findInitialModel({ scopedModels: [], isContinuing: false, modelRegistry: models });
		expect(`${nothingElse.model?.provider}/${nothingElse.model?.id}`).toBe("relay/qwen3-coder-next");
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "own-key");
		const own = ModelRegistry.create(auth, join(agentDir, "models.json"), join(agentDir, "catalog.json"));
		const withOwn = await findInitialModel({ scopedModels: [], isContinuing: false, modelRegistry: own });
		expect(withOwn.model?.provider).toBe("anthropic");
	});

	it("a session's call reaches the gateway with the token, the task, its limit and the machine", async () => {
		signIn();
		const gateway = await startFakeGateway();
		process.env.RELAY_MODELS_URL = gateway.base;
		process.env.AWS_BEDROCK_FORCE_HTTP1 = "1";
		// As the single binary does (src/bun/register-bedrock.ts): the Bedrock module the Relay provider is built over.
		setBedrockProviderModule(bedrockProviderModule);
		try {
			const models = registry();
			models.setRelayTask({ id: "t0003", limitUsd: () => 5 });
			const model = models.find("relay", "qwen3-coder-next")!;
			const auth = await models.getApiKeyAndHeaders(model);
			if (!auth.ok) throw new Error(auth.error);
			const reply = await streamSimple(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
				{ apiKey: auth.apiKey, ...(auth.headers ? { headers: auth.headers } : {}) },
			).result();
			expect(reply.errorMessage).toBeUndefined();
			expect(reply.stopReason).toBe("stop");
			const [call] = gateway.requests;
			expect(call?.path).toBe("/api/models/model/qwen3-coder-next/converse-stream");
			expect(call?.headers).toMatchObject({
				authorization: "Bearer account-token",
				"x-relay-task": "t0003",
				"x-relay-task-limit-usd": "5.00",
				"x-relay-machine": PRODUCER,
			});
		} finally {
			await gateway.close();
		}
	});
});

describe("auto's picks on Relay models", () => {
	it("follows the table for each difficulty, with a reviewer of another family", () => {
		const pro = onState("pro");
		expect(relayTaskPicks(pro, "easy")).toEqual({
			coder: "relay/qwen3-coder-next",
			retry: "relay/devstral-2",
			reviewer: "relay/gpt-oss-120b",
		});
		expect(relayTaskPicks(pro, "medium")).toEqual({
			coder: "relay/qwen3-coder-next",
			retry: "relay/devstral-2",
			reviewer: "relay/deepseek-v3.2",
		});
		expect(relayTaskPicks(pro, "hard")).toEqual({
			coder: "relay/kimi-k3.1",
			retry: "relay/glm-5",
			reviewer: "relay/glm-5",
		});
	});

	it("on Free, no frontier: GLM-5 codes and plans a hard task, DeepSeek V3.2 tries again and reviews", () => {
		const free = onState("free");
		expect(relayTaskPicks(free, "hard")).toEqual({
			coder: "relay/glm-5",
			retry: "relay/deepseek-v3.2",
			reviewer: "relay/deepseek-v3.2",
		});
		expect(relayPlanner(free)).toBe("relay/glm-5");
		expect(relayPlanner(onState("pro"))).toBe("relay/kimi-k3.1");
	});

	it("never reviews code with its own family", () => {
		const pro = onState("pro");
		// GLM-5's second attempt on a hard task: not GLM-5, but DeepSeek V3.2.
		expect(relayReviewerFor(pro, "hard", "relay/glm-5")).toBe("relay/deepseek-v3.2");
		// Free: DeepSeek's own retry is reviewed by gpt-oss-120b.
		expect(relayReviewerFor(onState("free"), "hard", "relay/deepseek-v3.2")).toBe("relay/gpt-oss-120b");
		// Easy: gpt-oss-120b reviews Qwen's and Mistral's code.
		expect(relayReviewerFor(pro, "easy", "relay/devstral-2")).toBe("relay/gpt-oss-120b");
	});

	it("the final check is of a family none of the pieces was written in", () => {
		const pro = onState("pro");
		expect(relayFinalCheck(pro, ["relay/qwen3-coder-next", "relay/kimi-k3.1"])).toBe("relay/glm-5");
		expect(relayFinalCheck(pro, ["relay/qwen3-coder-next", "relay/glm-5"])).toBe("relay/deepseek-v3.2");
		expect(relayFinalCheck(pro, ["relay/glm-5", "relay/deepseek-v3.2"])).toBe("relay/gpt-oss-120b");
	});

	it("helpers are Nemotron Super 3, then Qwen3 Coder 30B", () => {
		const pro = onState("pro");
		expect(relayHelper(pro)).toBe("relay/nemotron-super-3");
		const noNemotron: On = {
			...pro,
			models: pro.models.map((model) => (model.slug === "nemotron-super-3" ? { ...model, allowed: false } : model)),
		};
		expect(relayHelper(noNemotron)).toBe("relay/qwen3-coder-30b");
	});

	it("a pick this account may not use goes to the same tier, never a dearer one", () => {
		const pro = onState("pro");
		const noQwen: On = {
			...pro,
			models: pro.models.map((model) => (model.slug === "qwen3-coder-next" ? { ...model, allowed: false } : model)),
		};
		expect(relayTaskPicks(noQwen, "easy")?.coder).toBe("relay/glm-5");
		const smallOnly: On = {
			...pro,
			models: pro.models.map((model) => ({ ...model, allowed: model.tier === "small" })),
		};
		// Standard is gone: a cheaper tier, not a dearer one.
		expect(relayTaskPicks(smallOnly, "medium")?.coder).toBe("relay/gpt-oss-120b");
	});
});

describe("what auto learns", () => {
	const outcome = (model: string, proven: boolean, costUsd = 0.1, kind: TaskKind = "feature"): ArmOutcome => ({
		at: "2026-11-17T00:00:00.000Z",
		projectKey: "acme/app",
		taskId: `t-${Math.random()}`,
		kind,
		difficulty: "medium",
		arm: { harness: "relay", model, strategy: "direct", budgetUsd: 1, where: "local" },
		ending: "finished",
		verified: proven,
		proven,
		picked: proven,
		costUsd,
		durationMs: 1000,
	});
	const many = (model: string, proven: number, of: number, costUsd = 0.1) =>
		Array.from({ length: of }, (_, index) => outcome(model, index < proven, costUsd));
	const swap = (outcomes: ArmOutcome[]) =>
		learnedSwap({
			stats: relayModelStats(outcomes),
			kind: "feature",
			difficulty: "medium",
			pick: "relay/qwen3-coder-next",
			minSamples: 5,
			may: () => true,
		});

	it("never from fewer than the minimum samples, for either model", () => {
		expect(swap([...many("relay/qwen3-coder-next", 1, 5), ...many("relay/glm-5", 4, 4)])).toBeUndefined();
		expect(swap([...many("relay/qwen3-coder-next", 1, 4), ...many("relay/glm-5", 5, 5)])).toBeUndefined();
	});

	it("swaps for the model proven more often here", () => {
		const learned = swap([...many("relay/qwen3-coder-next", 2, 5), ...many("relay/glm-5", 5, 6)]);
		expect(learned?.model).toBe("relay/glm-5");
		expect(learned?.why).toMatch(/GLM-5 was proven 5 of 6 times/u);
	});

	it("between two proven as often, takes the cheaper", () => {
		expect(swap([...many("relay/qwen3-coder-next", 4, 5, 0.2), ...many("relay/devstral-2", 4, 5, 0.1)])?.model).toBe(
			"relay/devstral-2",
		);
		expect(
			swap([...many("relay/qwen3-coder-next", 4, 5, 0.1), ...many("relay/devstral-2", 4, 5, 0.2)]),
		).toBeUndefined();
	});
});

describe("the router on Relay models", () => {
	const RULES = routerRules(relayArch());
	const NO_AGENTS: Record<HarnessId, Usability> = {
		relay: { usable: true, why: "Relay is always here" },
		"claude-code": { usable: false, why: "Claude Code is not installed here" },
		codex: { usable: false, why: "Codex is not installed here" },
	};
	const task: MetaTask = {
		id: "t0001",
		repoDir: "/work/app",
		projectKey: "acme/app",
		request: "Add a flag",
		baseCommit: "a".repeat(40),
		budgetUsd: 5,
	};
	const profile = (difficulty: TaskDifficulty): TaskProfile => ({
		kind: "feature",
		difficulty,
		runnable: { ok: true, checks: ["npm test"] },
		reason: "made up",
	});
	const plan = (difficulty: TaskDifficulty, state: On = onState("pro"), extra: { race?: boolean } = {}) =>
		planRoute({
			task,
			profile: profile(difficulty),
			rules: RULES,
			minSamples: 5,
			usability: NO_AGENTS,
			relayModels: { state, minSamples: 5, ...extra },
		});

	it("an easy task: Qwen3 Coder Next first, Devstral 2 only if a check fails, gpt-oss-120b reviews", () => {
		const route = plan("easy");
		expect(route.arms.map((arm) => [arm.harness, arm.auto?.model])).toEqual([
			["relay", "relay/qwen3-coder-next"],
			["relay", "relay/devstral-2"],
		]);
		expect(route.reason).toContain(
			"On Relay models: Qwen3 Coder Next writes it, Devstral 2 tries again only if a check fails and gpt-oss-120b reviews.",
		);
	});

	it("a hard task: Kimi K3.1 and GLM-5, racing only with meta.race", () => {
		expect(plan("hard").arms.map((arm) => arm.auto?.model)).toEqual(["relay/kimi-k3.1", "relay/glm-5"]);
		expect(plan("hard").reason).toContain(
			"Kimi K3.1 writes it, GLM-5 tries again only if a check fails and GLM-5 reviews Kimi K3.1's work and DeepSeek V3.2 reviews GLM-5's.",
		);
		expect(plan("hard", onState("pro"), { race: true }).reason).toContain(
			"Kimi K3.1 and GLM-5 work it at once, and the first proven stops the other",
		);
	});

	it("a hard task on Free: GLM-5, then DeepSeek V3.2", () => {
		expect(plan("hard", onState("free")).arms.map((arm) => arm.auto?.model)).toEqual([
			"relay/glm-5",
			"relay/deepseek-v3.2",
		]);
	});

	it("a task worked one attempt at a time gets one", () => {
		const route = planRoute({
			task,
			profile: profile("easy"),
			rules: RULES,
			minSamples: 5,
			usability: NO_AGENTS,
			oneAtATime: true,
			relayModels: { state: onState("pro"), minSamples: 5 },
		});
		expect(route.arms).toHaveLength(1);
	});

	it("leaves Claude Code and Codex as they were, and never picks for Relay without Relay models", () => {
		const ALL: Record<HarnessId, Usability> = {
			relay: { usable: true, why: "" },
			"claude-code": { usable: true, why: "" },
			codex: { usable: true, why: "" },
		};
		const route = planRoute({ task, profile: profile("easy"), rules: RULES, minSamples: 5, usability: ALL });
		expect(route.arms.some((arm) => arm.auto?.model?.startsWith("relay/"))).toBe(false);
		const relayOnly = planRoute({
			task,
			profile: profile("easy"),
			rules: RULES,
			minSamples: 5,
			usability: NO_AGENTS,
		});
		expect(relayOnly.arms.map((arm) => arm.auto)).toEqual([undefined]);
	});
});

describe("the run's combination line", () => {
	it("says who planned, which model each piece's work came from, and who reviewed", () => {
		const combination = new RelayCombination();
		combination.setPlanner("relay/kimi-k3.1");
		for (const [task, model] of [
			["t1", "relay/qwen3-coder-next"],
			["t2", "relay/qwen3-coder-next"],
			["t3", "relay/kimi-k3.1"],
			["t4", "relay/qwen3-coder-next"],
		] as const) {
			combination.recordPiece(task, model);
		}
		combination.recordReviewer("relay/deepseek-v3.2");
		combination.recordReviewer("relay/glm-5");
		combination.recordReviewer("relay/glm-5");
		expect(combination.words()).toBe(
			"planned by Kimi K3.1 · 4 pieces: 3 on Qwen3 Coder Next, 1 on Kimi K3.1 · reviewed by DeepSeek V3.2 and GLM-5",
		);
		expect(combination.codeModels().sort()).toEqual(["relay/kimi-k3.1", "relay/qwen3-coder-next"]);
		expect(new RelayCombination().words()).toBeUndefined();
	});
});

describe("a gateway error on a queue task", () => {
	const failed = (status: number, body: unknown): AssistantMessage => {
		const typed = relayModelsErrorFrom(status, body, "qwen3-coder-next");
		return {
			role: "assistant",
			content: [],
			api: "relay-models",
			provider: "relay",
			model: "qwen3-coder-next",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: typed.message,
			diagnostics: [
				{
					type: "provider_stream_failure",
					timestamp: 1,
					details: {
						kind: typed.code === "model_unavailable" ? "server_error" : "quota",
						providerErrorType: `relay:${typed.code}`,
						relay: typed.details,
					},
				},
			],
			timestamp: 1,
		};
	};

	it("out of credits and a task's spend limit are not held here: the runner stops the task itself (D-118)", () => {
		// The queue's runner commits and checks the work and parks the task with a stop that says how to go on
		// (relay-credits-task-limit.test.ts); a hold here would put it back in the queue instead.
		// (Either still reads as a provider's quota in general, with no Relay hold; the runner's own stop comes first.)
		expect(
			lastModelFailure([failed(402, { error: "out_of_credits", balance: 0 })])?.providerLimit?.what,
		).toBeUndefined();
		expect(
			lastModelFailure([failed(403, { error: "task_limit", spent: 1, limit: 1 })])?.providerLimit?.what,
		).toBeUndefined();
	});

	it("a plan's tier stops the run with the work kept, saying what to do", () => {
		expect(lastModelFailure([failed(403, { error: "tier", tier: "frontier" })])?.providerLimit?.what).toBe(
			"the task's Relay model needs a paid plan",
		);
	});

	it("an unreachable model is the session's to wait out, not a stop", () => {
		expect(lastModelFailure([failed(503, { error: "model_unavailable" })])?.providerLimit).toBeUndefined();
	});
});

describe("the reviewer of a change made on a Relay model", () => {
	const PROVIDER = "faux-relay-review";
	let faux: FauxProviderRegistration;
	let models: ModelRegistry;
	let calls: { model: string; attempts: number }[];

	beforeEach(() => {
		faux = registerFauxProvider({
			provider: PROVIDER,
			models: [
				{ id: "verifier", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
				{ id: "deepseek", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
				{ id: "gptoss", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
			],
		});
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(PROVIDER, "faux-key");
		models = ModelRegistry.inMemory(auth);
		models.registerProvider(PROVIDER, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			})),
		});
		calls = [];
		faux.setResponses(
			Array.from(
				{ length: 10 },
				(): FauxResponseFactory => (context, _options, _state, model) => {
					const user = context.messages
						.map((message) =>
							typeof message.content === "string"
								? message.content
								: message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
						)
						.join("\n");
					const letters = [...user.matchAll(/^Attempt ([A-H]):/gmu)].map((match) => match[1]);
					calls.push({ model: model.id, attempts: letters.length });
					return fauxAssistantMessage(
						JSON.stringify({
							reviews: letters.map((attempt) => ({
								attempt,
								verdict: "merge",
								problems: [],
								compared: "",
								unverified: [],
							})),
						}),
					);
				},
			),
		);
	});

	afterEach(() => faux.unregister());

	it("is a Relay model of another family, one call per reviewer; other changes keep the verifier's", async () => {
		const call = (id: string) => ({ model: models.find(PROVIDER, id)!, registry: models });
		const ctx = {
			task: {
				id: "t0001",
				repoDir: "/work/app",
				projectKey: "acme/app",
				request: "Add a flag",
				baseCommit: "a".repeat(40),
				budgetUsd: 5,
			},
			profile: { kind: "feature", difficulty: "easy", runnable: { ok: true, checks: [] }, reason: "" },
			call: call("verifier"),
			runner: undefined,
			machine: {},
			commands: { initialize: [], maintenance: [], gates: [] },
			rules: verifyRules(),
			budget: new VerifyBudget(10),
			timeoutMs: 1000,
			log: () => {},
			relayReviewer: (codeModel: string) =>
				codeModel === "relay/qwen3-coder-next"
					? call("deepseek")
					: codeModel === "relay/devstral-2"
						? call("gptoss")
						: undefined,
		} as unknown as VerifyContext;
		const reviews = await crossReview(ctx, [
			{ armId: "a1", diff: "diff a1", harness: "relay", model: "relay/qwen3-coder-next" },
			{ armId: "a2", diff: "diff a2", harness: "relay", model: "relay/devstral-2" },
			{ armId: "a3", diff: "diff a3", harness: "relay", model: "anthropic/claude-sonnet-5-5" },
		]);
		expect(reviews.get("a1")?.check.by).toBe(`${PROVIDER}/deepseek`);
		expect(reviews.get("a2")?.check.by).toBe(`${PROVIDER}/gptoss`);
		expect(reviews.get("a3")?.check.by).toBe(`${PROVIDER}/verifier`);
		expect(reviews.get("a1")?.check.passed).toBe(true);
		expect(calls.map((each) => each.model).sort()).toEqual(["deepseek", "gptoss", "verifier"]);
		expect(calls.every((each) => each.attempts === 1)).toBe(true);
	});
});

describe("auto weighs what a task costs (D-117)", () => {
	it("keeps the table's picks with today's prices: no cached model is cheaper per task", () => {
		for (const difficulty of ["easy", "medium", "hard"] as const) {
			expect(relayTaskPicks(onState("pro"), difficulty)?.learned).toBeUndefined();
		}
	});

	it("takes a caching model of the same tier or above that solved as much, when it costs less per task", () => {
		const pro = onState("pro");
		// Suppose GLM-5 cached at $0.10 a million: a long task on it would cost less than on Qwen3 Coder Next.
		const cachedGlm: On = {
			...pro,
			models: pro.models.map((model) =>
				model.slug === "glm-5"
					? { ...model, caching: { mode: "implicit", cachePoint: false, cacheRead: 0.1, source: "test" } }
					: model,
			),
		};
		const picks = relayTaskPicks(cachedGlm, "medium");
		expect(picks?.coder).toBe("relay/glm-5");
		expect(picks?.learned).toMatch(/GLM-5 caches the context/u);
		// Its reviewer is still of another family than GLM.
		expect(picks?.reviewer).toBe("relay/deepseek-v3.2");
		// A model that solved less of the exam never replaces the pick.
		const cachedNemotron: On = {
			...pro,
			models: pro.models.map((model) =>
				model.slug === "devstral-2"
					? { ...model, caching: { mode: "implicit", cachePoint: false, cacheRead: 0.01, source: "test" } }
					: model,
			),
		};
		expect(relayTaskPicks(cachedNemotron, "medium")?.coder).toBe("relay/qwen3-coder-next");
	});
});

describe("every call made for a task tells the gateway which task (D-117)", () => {
	it("a planner, review, consult or check call carries the task's id and limit; the run's id for the whole request", async () => {
		signIn();
		const gateway = await startFakeGateway();
		process.env.RELAY_MODELS_URL = gateway.base;
		process.env.AWS_BEDROCK_FORCE_HTTP1 = "1";
		setBedrockProviderModule(bedrockProviderModule);
		try {
			gateway.answer = () => ({ kind: "text", text: '{"ok": true}' });
			const models = registry();
			const model = models.find("relay", "kimi-k3.1")!;
			const check = (value: unknown) => ({ ok: true as const, value });
			const task = await askForJson(
				{ model, registry: models, relayTask: { id: "t0042", limitUsd: () => 2 } },
				"system",
				"request",
				100,
				check,
				1,
			);
			expect(task.value).toEqual({ ok: true });
			const whole = await askForJson(
				{ model, registry: models, relayTask: { id: "run-7" } },
				"system",
				"request",
				100,
				check,
				1,
			);
			expect(whole.value).toEqual({ ok: true });
			expect(
				gateway.requests.map((each) => [each.headers["x-relay-task"], each.headers["x-relay-task-limit-usd"]]),
			).toEqual([
				["t0042", "2.00"],
				["run-7", undefined],
			]);
			expect(gateway.requests.every((each) => each.headers["x-relay-machine"] === PRODUCER)).toBe(true);
			expect(relayTaskHeaders(undefined)).toEqual({});
		} finally {
			await gateway.close();
		}
	});
});

describe("a model the person picked by hand is never swapped (D-117)", () => {
	it("stops with one line naming the model and how to pick another; auto's picks still fall back", async () => {
		signIn();
		const gateway = await startFakeGateway();
		process.env.RELAY_MODELS_URL = gateway.base;
		process.env.AWS_BEDROCK_FORCE_HTTP1 = "1";
		setBedrockProviderModule(bedrockProviderModule);
		try {
			gateway.answer = (slug) =>
				slug === "qwen3-coder-next"
					? { kind: "error", status: 503, body: { error: "model_unavailable" } }
					: { kind: "text", text: "ok" };
			const models = registry();
			const model = models.find("relay", "qwen3-coder-next")!;
			const ask = async () => {
				const auth = await models.getApiKeyAndHeaders(model);
				if (!auth.ok) throw new Error(auth.error);
				return streamSimple(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
					{ apiKey: auth.apiKey, ...(auth.headers ? { headers: auth.headers } : {}) },
				).result();
			};
			// Auto's pick: the next of its tier answers.
			const auto = await ask();
			expect(auto.responseModel).toBe("devstral-2");
			// Picked with /model: never swapped.
			models.setRelayHandPicked(() => "relay/qwen3-coder-next");
			gateway.requests.length = 0;
			const picked = await ask();
			expect(gateway.requests.map((each) => each.slug)).toEqual(["qwen3-coder-next"]);
			expect(picked.stopReason).toBe("error");
			expect(picked.errorMessage).toBe(
				"Qwen3 Coder Next, the model you picked, cannot be reached right now. Pick another with /model.",
			);
			// A queue task on it stops, saying so.
			const limit = lastModelFailure([picked])?.providerLimit;
			expect(limit?.what).toBe("Qwen3 Coder Next, the model you picked, cannot be reached right now");
			expect(limit?.nextStep).toMatch(/^Pick another with \/model/u);
		} finally {
			await gateway.close();
		}
	});
});
