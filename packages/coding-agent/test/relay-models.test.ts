/**
 * Relay models (D-117): the account's roster and when they are offered, the registry's models, sign-in and headers,
 * auto's picks and their rules, learning, the router's plan on Relay models, the reviewer of another family, the run's
 * combination line and what a gateway error does to a queue task. No paid call: the fake gateway answers on 127.0.0.1.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	clampThinkingLevel,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	getSupportedThinkingLevels,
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
	familyOf,
	relayChatModel,
	relayFinalCheck,
	relayHelper,
	relayModelsTable,
	relayPlanner,
	relayReviewerFor,
	relayTaskPicks,
} from "../src/core/relay-models/picks.js";
import { relayEffortUnavailableLine, relayTaskHeaders } from "../src/core/relay-models/registry.js";
import {
	mergeRoster,
	parseRelayRoster,
	type RelayModelsState,
	refreshRelayRoster,
	relayModelsKnownOn,
	relayModelsReadiness,
	relayModelsState,
	relayRosterCachePath,
} from "../src/core/relay-models/roster.js";

const SERVER = "https://relayevals.example";
const PRODUCER = `producer:${"a".repeat(64)}`;

type On = Extract<RelayModelsState, { on: true }>;
const onState = (plan: "free" | "pro"): On => ({
	on: true,
	models: mergeRoster(undefined),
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
			pending: true,
		});
		// Not answered yet is not "off": nothing may tell a signed-in person there is no AI (25 Nov 2026).
		expect(relayModelsReadiness(relayModelsState({ agentDir, env: {} }))).toBe("no-answer");
		expect(relayModelsReadiness(relayModelsState({ agentDir, env: { RELAY_MODELS: "0" } }))).toBe("off");
		const state = relayModelsState({ agentDir, env: { RELAY_MODELS: "1" } });
		expect(state).toMatchObject({ on: true, source: "built-in", plan: "pro" });
		expect(state.on && state.models.map((model) => model.slug)).toHaveLength(10);
	});

	it("every plan may use every model, Free's the Kimi K3 models too (23 Nov 2026)", () => {
		for (const plan of ["free", "pro"] as const) {
			signIn(plan);
			const state = relayModelsState({ agentDir }) as On;
			expect(state.plan).toBe(plan);
			expect(state.models.filter((model) => !model.allowed)).toEqual([]);
			expect(state.models.map((model) => model.slug)).toContain("kimi-k3.1");
		}
	});

	it("a model the gateway says this account may not use stays left out, as an older site says it", () => {
		const offers = mergeRoster({
			models: [
				{ slug: "glm-5", tier: "standard", allowed: true },
				{ slug: "kimi-k3.1", tier: "frontier", allowed: false },
				{ slug: "kimi-k3", tier: "frontier" },
			],
		});
		expect(offers.map((offer) => [offer.slug, offer.allowed])).toEqual([
			["kimi-k3.1", false],
			["kimi-k3", true],
			["glm-5", true],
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
		const qwen = models.find("relay", "glm-4.7");
		expect(qwen).toMatchObject({
			api: "relay-models",
			name: "GLM-4.7",
			baseUrl: "https://relayevals.com/api/models",
		});
		expect(qwen?.cost.input).toBeCloseTo(0.75, 6);
		expect(qwen?.cost.output).toBeCloseTo(2.75, 6);
		expect(models.getProviderDisplayName("relay")).toBe("Relay models");
		models.setRelayTask({ id: "t0007", limitUsd: () => 0.5 });
		const auth = await models.getApiKeyAndHeaders(qwen!);
		expect(auth).toEqual({
			ok: true,
			apiKey: "account-token",
			headers: { "x-relay-machine": PRODUCER, "x-relay-task": "t0007", "x-relay-task-limit-usd": "0.50" },
		});
	});

	it("offer every model on Free, Kimi K3.1 too (23 Nov 2026)", () => {
		signIn("free");
		const models = registry();
		expect(models.getUnavailableReason({ provider: "relay", id: "kimi-k3.1" })).toBeUndefined();
		expect(models.getAvailable().some((model) => model.id === "kimi-k3.1")).toBe(true);
		expect(models.getAvailable().some((model) => model.id === "glm-5")).toBe(true);
	});

	it("say why a model the gateway refuses this account cannot be used, and never offer it", () => {
		signIn("free");
		writeFileSync(
			relayRosterCachePath(agentDir),
			`${JSON.stringify({
				server: SERVER,
				producerId: PRODUCER,
				fetchedAt: new Date().toISOString(),
				answer: {
					models: [
						{ slug: "glm-5", tier: "standard", allowed: true },
						{ slug: "kimi-k3.1", tier: "frontier", allowed: false },
					],
				},
			})}\n`,
		);
		const models = registry();
		expect(models.getUnavailableReason({ provider: "relay", id: "kimi-k3.1" })).toMatch(/not open to this account/u);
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

	it("are what a session starts on only when nothing of the person's own can run: GLM-4.7", async () => {
		signIn();
		const models = registry();
		const nothingElse = await findInitialModel({ scopedModels: [], isContinuing: false, modelRegistry: models });
		expect(`${nothingElse.model?.provider}/${nothingElse.model?.id}`).toBe("relay/glm-4.7");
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
			const model = models.find("relay", "glm-4.7")!;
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
			expect(call?.path).toBe("/api/models/model/glm-4.7/converse-stream");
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

// 24 Nov 2026: /effort on Relay's models, with the levels measured on Bedrock to change how hard each thinks.
describe("how hard a Relay model thinks", () => {
	it("offers off and high where Bedrock's reasoning_effort changes the reasoning, and nothing where it does not", () => {
		signIn();
		const models = registry();
		const levels = (id: string) => {
			const model = models.find("relay", id);
			if (!model) throw new Error(id);
			return { reasoning: model.reasoning, levels: getSupportedThinkingLevels(model) };
		};
		for (const id of ["kimi-k3.1", "glm-4.7", "deepseek-v3.2", "kimi-k2.5", "glm-5", "nemotron-super-3"]) {
			expect(levels(id), id).toEqual({ reasoning: true, levels: ["off", "high"] });
		}
		for (const id of ["kimi-k3", "minimax-m2.5", "minimax-m2", "minimax-m2.1"]) {
			expect(levels(id), id).toEqual({ reasoning: false, levels: ["off"] });
		}
	});

	it("keeps a chosen level across the models that take one, and the default medium thinks at high", () => {
		signIn();
		const models = registry();
		const glm = models.find("relay", "glm-4.7")!;
		const kimi = models.find("relay", "kimi-k3.1")!;
		const minimax = models.find("relay", "minimax-m2.5")!;
		expect(clampThinkingLevel(glm, "off")).toBe("off");
		expect(clampThinkingLevel(kimi, "high")).toBe("high");
		expect(clampThinkingLevel(glm, "medium")).toBe("high");
		expect(clampThinkingLevel(glm, "xhigh")).toBe("high");
		expect(clampThinkingLevel(minimax, "high")).toBe("off");
	});

	it("keeps the measured setting for a model the live roster lists, and none for one this version does not know", () => {
		const offers = mergeRoster({
			models: [
				{ slug: "glm-4.7", tier: "standard" },
				{ slug: "qwen3-coder-next", tier: "standard" },
			],
		});
		expect(offers.find((offer) => offer.slug === "glm-4.7")?.reasoning?.levels).toEqual({
			off: "none",
			high: "high",
		});
		expect(offers.find((offer) => offer.slug === "qwen3-coder-next")?.reasoning).toBeUndefined();
	});

	it("says a model with no setting thinks at its own level, and names the Relay models where /effort works", () => {
		const line = relayEffortUnavailableLine("minimax-m2.5", onState("pro").models);
		expect(line).toBe(
			"MiniMax M2.5 thinks at its own fixed level: Amazon Bedrock has no setting that changes how hard it thinks. " +
				"Relay models where /effort works: Kimi K3.1, GLM-4.7, DeepSeek V3.2, Kimi K2.5, GLM-5, Nemotron 3 Super. " +
				"Switch with /model chat.",
		);
		expect(relayEffortUnavailableLine("someday-model", onState("pro").models)).toMatch(
			/^someday-model has no setting Relay knows for how hard it thinks\. Relay models where \/effort works: Kimi K3\.1/u,
		);
	});

	it("reaches the gateway as reasoning_effort when the session asks for a level", async () => {
		signIn();
		const gateway = await startFakeGateway();
		process.env.RELAY_MODELS_URL = gateway.base;
		process.env.AWS_BEDROCK_FORCE_HTTP1 = "1";
		setBedrockProviderModule(bedrockProviderModule);
		try {
			const models = registry();
			const ask = async (id: string, reasoning: "off" | "high") => {
				const model = models.find("relay", id)!;
				const auth = await models.getApiKeyAndHeaders(model);
				if (!auth.ok) throw new Error(auth.error);
				await streamSimple(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
					{ apiKey: auth.apiKey, reasoning, ...(auth.headers ? { headers: auth.headers } : {}) },
				).result();
			};
			await ask("glm-4.7", "high");
			await ask("glm-4.7", "off");
			await ask("minimax-m2.5", "high");
			const sent = gateway.requests.map(
				(each) => (each.body as { additionalModelRequestFields?: unknown }).additionalModelRequestFields,
			);
			expect(sent).toEqual([{ reasoning_effort: "high" }, { reasoning_effort: "none" }, undefined]);
		} finally {
			await gateway.close();
		}
	});
});

describe("auto's picks on Relay models (D-119)", () => {
	it("follows the table for each difficulty, with a reviewer of another family", () => {
		const pro = onState("pro");
		expect(relayTaskPicks(pro, "easy")).toEqual({
			coder: "relay/glm-4.7",
			retry: "relay/minimax-m2.5",
			reviewer: "relay/kimi-k2.5",
		});
		expect(relayTaskPicks(pro, "medium", undefined, "feature")).toEqual({
			coder: "relay/glm-4.7",
			retry: "relay/minimax-m2.5",
			reviewer: "relay/deepseek-v3.2",
		});
		expect(relayTaskPicks(pro, "medium", undefined, "bug")?.reviewer).toBe("relay/deepseek-v3.2");
		// A refactor is reviewed by Kimi K2.5: DeepSeek V3.2 was weakest on refactors (76%).
		expect(relayTaskPicks(pro, "medium", undefined, "refactor")?.reviewer).toBe("relay/kimi-k2.5");
		expect(relayTaskPicks(pro, "hard")).toEqual({
			coder: "relay/kimi-k3.1",
			retry: "relay/glm-4.7",
			reviewer: "relay/glm-5",
		});
		expect(relayPlanner(pro)).toBe("relay/kimi-k3.1");
		expect(relayChatModel(pro)).toBe("relay/glm-4.7");
	});

	it("on Free, the same picks as Pro: Kimi K3.1 writes hard tasks and plans, easy and medium keep GLM-4.7", () => {
		const free = onState("free");
		const pro = onState("pro");
		expect(relayTaskPicks(free, "hard")).toEqual({
			coder: "relay/kimi-k3.1",
			retry: "relay/glm-4.7",
			reviewer: "relay/glm-5",
		});
		expect(relayPlanner(free)).toBe("relay/kimi-k3.1");
		for (const difficulty of ["easy", "medium", "hard"] as const) {
			expect(relayTaskPicks(free, difficulty)).toEqual(relayTaskPicks(pro, difficulty));
		}
		expect(relayTaskPicks(free, "easy")?.coder).toBe("relay/glm-4.7");
		expect(relayTaskPicks(free, "medium")?.coder).toBe("relay/glm-4.7");
		expect(relayModelsTable()).not.toHaveProperty("free");
	});

	it("DeepSeek V3.2 and Nemotron 3 Super never write code, whatever the table or the plan says", () => {
		for (const plan of ["free", "pro"] as const) {
			for (const difficulty of ["easy", "medium", "hard"] as const) {
				for (const kind of ["feature", "bug", "refactor", "test"] as const) {
					const picks = relayTaskPicks(onState(plan), difficulty, undefined, kind);
					for (const writer of [picks?.coder, picks?.retry]) {
						expect(writer, `${plan} ${difficulty} ${kind}`).not.toMatch(/deepseek|nemotron/u);
					}
				}
			}
		}
		// Even when nothing else of the tier is left: a table naming a reviewer as coder gets a writer instead.
		const table = { ...relayModelsTable()!, picks: { ...relayModelsTable()!.picks } };
		table.picks.easy = { coder: "deepseek-v3.2", retry: "nemotron-super-3", reviewer: ["kimi-k2.5"] };
		const picks = relayTaskPicks(onState("pro"), "easy", table);
		expect(picks?.coder).not.toMatch(/deepseek|nemotron/u);
		expect(picks?.retry).not.toMatch(/deepseek|nemotron/u);
	});

	it("never reviews code with its own family", () => {
		const pro = onState("pro");
		// GLM-4.7's second attempt on a hard task: not GLM-5, but DeepSeek V3.2.
		expect(relayReviewerFor(pro, "hard", "relay/glm-4.7")).toBe("relay/deepseek-v3.2");
		expect(relayReviewerFor(pro, "hard", "relay/kimi-k3.1")).toBe("relay/glm-5");
		// Easy: Kimi K2.5 reviews GLM's and MiniMax's code, and Kimi code goes to DeepSeek V3.2.
		expect(relayReviewerFor(pro, "easy", "relay/minimax-m2.5")).toBe("relay/kimi-k2.5");
		expect(relayReviewerFor(pro, "easy", "relay/kimi-k3")).toBe("relay/deepseek-v3.2");
		// A refactor written by Kimi: not Kimi K2.5, DeepSeek V3.2.
		expect(relayReviewerFor(pro, "medium", "relay/kimi-k2.5", undefined, "refactor")).toBe("relay/deepseek-v3.2");
		for (const plan of ["free", "pro"] as const) {
			for (const difficulty of ["easy", "medium", "hard"] as const) {
				for (const kind of ["feature", "refactor"] as const) {
					const state = onState(plan);
					const picks = relayTaskPicks(state, difficulty, undefined, kind)!;
					for (const code of [picks.coder, picks.retry]) {
						const reviewer = relayReviewerFor(state, difficulty, code, undefined, kind)!;
						expect(familyOf(state, reviewer), `${plan} ${difficulty} ${kind} ${code}`).not.toBe(
							familyOf(state, code),
						);
					}
				}
			}
		}
	});

	it("the final check is GLM-5, never of a family that wrote the kept code, else DeepSeek V3.2", () => {
		const pro = onState("pro");
		expect(relayFinalCheck(pro, ["relay/kimi-k3.1", "relay/minimax-m2.5"])).toBe("relay/glm-5");
		expect(relayFinalCheck(pro, ["relay/glm-4.7", "relay/kimi-k3.1"])).toBe("relay/deepseek-v3.2");
	});

	it("helpers are Kimi K2.5, then MiniMax M2.5", () => {
		const pro = onState("pro");
		expect(relayHelper(pro)).toBe("relay/kimi-k2.5");
		const noK25: On = {
			...pro,
			models: pro.models.map((model) => (model.slug === "kimi-k2.5" ? { ...model, allowed: false } : model)),
		};
		expect(relayHelper(noK25)).toBe("relay/minimax-m2.5");
	});

	it("a pick this account may not use goes to another family of the same tier, never a dearer one", () => {
		const pro = onState("pro");
		const noGlm47: On = {
			...pro,
			models: pro.models.map((model) => (model.slug === "glm-4.7" ? { ...model, allowed: false } : model)),
		};
		// Not GLM-5 (same family), not DeepSeek V3.2 (never writes): MiniMax M2.5.
		expect(relayTaskPicks(noGlm47, "easy")?.coder).toBe("relay/minimax-m2.5");
		const noKimi31: On = {
			...pro,
			models: pro.models.map((model) => (model.slug === "kimi-k3.1" ? { ...model, allowed: false } : model)),
		};
		// Kimi K3 is the only frontier left, and the same family: a cheaper tier's writer of another family.
		expect(relayTaskPicks(noKimi31, "hard")?.coder).toBe("relay/glm-4.7");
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
			pick: "relay/glm-4.7",
			minSamples: 5,
			may: () => true,
		});

	it("never from fewer than the minimum samples, for either model", () => {
		expect(swap([...many("relay/glm-4.7", 1, 5), ...many("relay/glm-5", 4, 4)])).toBeUndefined();
		expect(swap([...many("relay/glm-4.7", 1, 4), ...many("relay/glm-5", 5, 5)])).toBeUndefined();
	});

	it("swaps for the model proven more often here", () => {
		const learned = swap([...many("relay/glm-4.7", 2, 5), ...many("relay/glm-5", 5, 6)]);
		expect(learned?.model).toBe("relay/glm-5");
		expect(learned?.why).toMatch(/GLM-5 was proven 5 of 6 times/u);
	});

	it("between two proven as often, takes the cheaper", () => {
		expect(swap([...many("relay/glm-4.7", 4, 5, 0.2), ...many("relay/minimax-m2.5", 4, 5, 0.1)])?.model).toBe(
			"relay/minimax-m2.5",
		);
		expect(swap([...many("relay/glm-4.7", 4, 5, 0.1), ...many("relay/minimax-m2.5", 4, 5, 0.2)])).toBeUndefined();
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
	const profile = (difficulty: TaskDifficulty, kind: TaskKind = "feature"): TaskProfile => ({
		kind,
		difficulty,
		runnable: { ok: true, checks: ["npm test"] },
		reason: "made up",
	});
	const plan = (
		difficulty: TaskDifficulty,
		state: On = onState("pro"),
		extra: { race?: boolean } = {},
		kind: TaskKind = "feature",
	) =>
		planRoute({
			task,
			profile: profile(difficulty, kind),
			rules: RULES,
			minSamples: 5,
			usability: NO_AGENTS,
			relayModels: { state, minSamples: 5, ...extra },
		});

	it("an easy task: GLM-4.7 first, MiniMax M2.5 only if a check fails, Kimi K2.5 reviews", () => {
		const route = plan("easy");
		expect(route.arms.map((arm) => [arm.harness, arm.auto?.model])).toEqual([
			["relay", "relay/glm-4.7"],
			["relay", "relay/minimax-m2.5"],
		]);
		expect(route.reason).toContain(
			"On Relay models: GLM-4.7 writes it, MiniMax M2.5 tries again only if a check fails and Kimi K2.5 reviews.",
		);
	});

	it("a medium task: DeepSeek V3.2 reviews a feature, Kimi K2.5 a refactor", () => {
		expect(plan("medium").reason).toContain(
			"GLM-4.7 writes it, MiniMax M2.5 tries again only if a check fails and DeepSeek V3.2 reviews.",
		);
		expect(plan("medium", onState("pro"), {}, "refactor").reason).toContain("and Kimi K2.5 reviews.");
	});

	it("a hard task: Kimi K3.1 and GLM-4.7, racing only with meta.race", () => {
		expect(plan("hard").arms.map((arm) => arm.auto?.model)).toEqual(["relay/kimi-k3.1", "relay/glm-4.7"]);
		expect(plan("hard").reason).toContain(
			"Kimi K3.1 writes it, GLM-4.7 tries again only if a check fails and GLM-5 reviews Kimi K3.1's work and DeepSeek V3.2 reviews GLM-4.7's.",
		);
		expect(plan("hard", onState("pro"), { race: true }).reason).toContain(
			"Kimi K3.1 and GLM-4.7 work it at once, and the first proven stops the other",
		);
	});

	it("a hard task on Free: Kimi K3.1, then GLM-4.7, as on Pro (23 Nov 2026)", () => {
		expect(plan("hard", onState("free")).arms.map((arm) => arm.auto?.model)).toEqual([
			"relay/kimi-k3.1",
			"relay/glm-4.7",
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
			["t1", "relay/glm-4.7"],
			["t2", "relay/glm-4.7"],
			["t3", "relay/kimi-k3.1"],
			["t4", "relay/glm-4.7"],
		] as const) {
			combination.recordPiece(task, model);
		}
		combination.recordReviewer("relay/deepseek-v3.2");
		combination.recordReviewer("relay/glm-5");
		combination.recordReviewer("relay/glm-5");
		expect(combination.words()).toBe(
			"planned by Kimi K3.1 · 4 pieces: 3 on GLM-4.7, 1 on Kimi K3.1 · reviewed by DeepSeek V3.2 and GLM-5",
		);
		expect(combination.codeModels().sort()).toEqual(["relay/glm-4.7", "relay/kimi-k3.1"]);
		expect(new RelayCombination().words()).toBeUndefined();
	});
});

describe("a gateway error on a queue task", () => {
	const failed = (status: number, body: unknown): AssistantMessage => {
		const typed = relayModelsErrorFrom(status, body, "glm-4.7");
		return {
			role: "assistant",
			content: [],
			api: "relay-models",
			provider: "relay",
			model: "glm-4.7",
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

	it("a tier an older site still refuses stops the run with the work kept, saying what to do", () => {
		expect(lastModelFailure([failed(403, { error: "tier", tier: "frontier" })])?.providerLimit?.what).toBe(
			"Relay's site does not open the task's Relay model to this account yet",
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
				codeModel === "relay/glm-4.7"
					? call("deepseek")
					: codeModel === "relay/minimax-m2.5"
						? call("gptoss")
						: undefined,
		} as unknown as VerifyContext;
		const reviews = await crossReview(ctx, [
			{ armId: "a1", diff: "diff a1", harness: "relay", model: "relay/glm-4.7" },
			{ armId: "a2", diff: "diff a2", harness: "relay", model: "relay/minimax-m2.5" },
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

	it("takes a caching writer of the same tier or above that passed as much of the exam, when it costs less per task", () => {
		const pro = onState("pro");
		const cached = (slug: string, cacheRead: number): On => ({
			...pro,
			models: pro.models.map((model) =>
				model.slug === slug
					? { ...model, caching: { mode: "implicit", cachePoint: false, cacheRead, source: "test" } }
					: model,
			),
		});
		// Suppose Kimi K3 published a cache price of $0.01 a million: a medium task would cost less on it than on GLM-4.7.
		const picks = relayTaskPicks(cached("kimi-k3", 0.01), "medium");
		expect(picks?.coder).toBe("relay/kimi-k3");
		expect(picks?.learned).toMatch(/Kimi K3 caches the context/u);
		expect(picks?.reviewer).toBe("relay/deepseek-v3.2");
		// A model that passed less of the exam never replaces the pick, nor one that never writes code.
		expect(relayTaskPicks(cached("minimax-m2.5", 0.001), "medium")?.coder).toBe("relay/glm-4.7");
		expect(relayTaskPicks(cached("deepseek-v3.2", 0.001), "medium")?.coder).toBe("relay/glm-4.7");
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
				slug === "glm-4.7"
					? { kind: "error", status: 503, body: { error: "model_unavailable" } }
					: { kind: "text", text: "ok" };
			const models = registry();
			const model = models.find("relay", "glm-4.7")!;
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
			expect(auto.responseModel).toBe("minimax-m2.5");
			// Picked with /model: never swapped.
			models.setRelayHandPicked(() => "relay/glm-4.7");
			gateway.requests.length = 0;
			const picked = await ask();
			expect(gateway.requests.map((each) => each.slug)).toEqual(["glm-4.7"]);
			expect(picked.stopReason).toBe("error");
			expect(picked.errorMessage).toBe(
				"GLM-4.7, the model you picked, cannot be reached right now. Pick another with /model.",
			);
			// A queue task on it stops, saying so.
			const limit = lastModelFailure([picked])?.providerLimit;
			expect(limit?.what).toBe("GLM-4.7, the model you picked, cannot be reached right now");
			expect(limit?.nextStep).toMatch(/^Pick another with \/model/u);
		} finally {
			await gateway.close();
		}
	});
});

describe("whether Relay's models are known to be on, before sign-in (D-119)", () => {
	const status = (handler: (request: { url: string }) => Promise<Response>) =>
		(async (input: string | URL | Request) => handler({ url: String(input) })) as typeof fetch;
	const json = (body: unknown, code = 200) =>
		new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });

	it("RELAY_MODELS decides first: 1 on, 0 off, asking nothing", async () => {
		const never = status(async () => {
			throw new Error("asked");
		});
		expect(await relayModelsKnownOn({ agentDir, env: { RELAY_MODELS: "1" }, fetch: never })).toBe(true);
		expect(await relayModelsKnownOn({ agentDir, env: { RELAY_MODELS: "0" }, fetch: never })).toBe(false);
	});

	it("asks the site's public status, and reads only { on: true } as on", async () => {
		const asked: string[] = [];
		const site = (body: unknown, code = 200) =>
			status(async ({ url }) => {
				asked.push(url);
				return json(body, code);
			});
		const env = { RELAY_SERVER: "https://relay.example" };
		expect(await relayModelsKnownOn({ agentDir, env, fetch: site({ on: true }) })).toBe(true);
		expect(asked).toEqual(["https://relay.example/api/models/status"]);
		expect(await relayModelsKnownOn({ agentDir, env, fetch: site({ on: false }) })).toBe(false);
		expect(await relayModelsKnownOn({ agentDir, env, fetch: site({ on: "yes" }) })).toBe(false);
		expect(await relayModelsKnownOn({ agentDir, env, fetch: site({ on: true }, 404) })).toBe(false);
		const down = status(async () => {
			throw new Error("ECONNREFUSED");
		});
		expect(await relayModelsKnownOn({ agentDir, env, fetch: down })).toBe(false);
	});

	it("gives up after about 1.5 s, as off", async () => {
		// A request that never answers: the check stops waiting at its own 1.5 s timeout.
		const honours = (async (_input: string | URL | Request, init?: RequestInit) =>
			new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			})) as typeof fetch;
		const started = Date.now();
		expect(await relayModelsKnownOn({ agentDir, env: {}, fetch: honours })).toBe(false);
		expect(Date.now() - started).toBeLessThan(2_500);
	});

	it("this machine's last answer from Relay's model service counts, without asking", async () => {
		signIn();
		const gateway = await startFakeGateway();
		try {
			gateway.roster = { status: 200, body: { models: [{ slug: "glm-4.7", tier: "standard", allowed: true }] } };
			await refreshRelayRoster({ agentDir, env: { RELAY_MODELS_URL: gateway.base } });
		} finally {
			await gateway.close();
		}
		const never = status(async () => {
			throw new Error("asked");
		});
		expect(await relayModelsKnownOn({ agentDir, env: {}, fetch: never })).toBe(true);
	});
});
