/**
 * Routing for `relay queue` (D-46, D-47): the model policy from settings, the router's calls on the Decider, planning a
 * request, and a routed task running on its route's model with its subagents held to that model.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
} from "@relay/ai";
import { DEFAULT_SUITABILITY, type Task, type TaskProfile, type TaskRoute } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { ModelHealth } from "../src/core/model-team.js";
import {
	ASSESS_SYSTEM_PROMPT,
	buildPlanRequest,
	PLAN_SYSTEM_PROMPT,
	planRequest,
	readPlanContext,
} from "../src/core/queue/decider.js";
import {
	DeciderBudget,
	type DeciderReplacement,
	describeTiers,
	loadRouting,
	QueueRouter,
	type Routing,
	tierPriceWarnings,
} from "../src/core/queue/router.js";
import {
	goalObjective,
	QueueTaskRunner,
	requestCheckErrorWords,
	resolveModel,
	taskText,
} from "../src/core/queue/task-runner.js";
import { InMemorySettingsStorage, type Settings, SettingsManager } from "../src/core/settings-manager.js";
import { createHarness } from "./suite/harness.js";

const PROVIDER = "faux-route";
const name = (id: string) => `${PROVIDER}/${id}`;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "t0001",
		slug: "add-repeat",
		title: "Add repeat",
		brief: "Add repeat(text, times) to src/strings.js.",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "running",
		attempts: 0,
		maxAttempts: 2,
		branch: "relay/add-repeat",
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

const SMALL: TaskProfile = {
	size: "S",
	risk: "low",
	kind: "code",
	crossFile: false,
	singleLanguage: true,
	testsExist: true,
};

const ASSESSMENT = {
	done_criteria: ["repeat('ab', 2) returns 'abab'"],
	size: "L",
	risk: "low",
	kind: "code",
	cross_file: true,
	single_language: true,
	tests_exist: true,
	suggested_tier: "fast",
};

function priced(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

function settingsWith(global: Settings, project: Settings = {}): SettingsManager {
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () => JSON.stringify(global));
	storage.withLock("project", () => JSON.stringify(project));
	return SettingsManager.fromStorage(storage);
}

interface SeenCall {
	model: string;
	systemPrompt: string | undefined;
	messages: Context["messages"];
}

describe("relay queue routing (D-46, D-47)", () => {
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	const defaults: Settings = { defaultProvider: PROVIDER, defaultModel: "strong" };
	// Resolving the settings default refreshes the registry, which drops the faux provider's stream, so the tests name it.
	const model = name("strong");

	beforeEach(() => {
		faux = registerFauxProvider({
			provider: PROVIDER,
			models: [{ id: "decider" }, { id: "strong" }, { id: "fast" }],
		});
		faux.setResponses([]);
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(PROVIDER, "faux-key");
		registry = ModelRegistry.inMemory(auth);
		registry.registerProvider(PROVIDER, {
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
	});

	afterEach(() => {
		faux.unregister();
	});

	function routing(models?: Settings["models"]): Promise<Routing> {
		return loadRouting({ settings: settingsWith({ ...defaults, ...(models ? { models } : {}) }), registry, model });
	}

	/** Answers each call with the next reply, and notes each call's model, system prompt and messages. */
	function script(...answers: AssistantMessage[]): SeenCall[] {
		const calls: SeenCall[] = [];
		faux.setResponses(
			answers.map(
				(answer): FauxResponseFactory =>
					(context, _options, _state, model) => {
						calls.push({ model: model.id, systemPrompt: context.systemPrompt, messages: [...context.messages] });
						return answer;
					},
			),
		);
		return calls;
	}

	it("resolves each tier from settings, and an unset tier to the default model (D-20)", async () => {
		const routed = await routing({ tiers: { decider: name("decider"), fast: name("fast") } });
		expect(routed.policy.tiers).toEqual({ decider: name("decider"), strong: name("strong"), fast: name("fast") });
		expect(routed.unset).toEqual(["strong"]);
		expect(routed.oneModel).toBe(false);
		expect(routed.policy.suitability).toEqual(DEFAULT_SUITABILITY);
		expect(routed.policy.deciderShare).toBe(0.15);
		expect(routed.version).toMatch(/^[0-9a-f]{12}$/u);
		expect(describeTiers(routed)).toBe(`planner ${name("decider")}, strong ${name("strong")}, fast ${name("fast")}`);

		const single = await routing();
		expect(single.oneModel).toBe(true);
		expect(single.unset).toEqual(["decider", "strong", "fast"]);
		expect(describeTiers(single)).toBe(`model ${name("strong")} for every task`);
	});

	it("PUTS EVERY TIER ON ONE MODEL WITHOUT THE ROUTER, and says the tiers were ignored (D-63)", async () => {
		/* Free runs every task on the default model. The tiers in settings are
		   not an error and are not obeyed: obeying them IS the router, and
		   refusing the run over a setting somebody wrote while they were paying
		   would take away the queue as well as the routing.

		   `oneModel` is the mechanism, not a detail: it is what already turns
		   off the Decider's routing questions, its consults and its reviews, so
		   one plan check here closes all four. */
		const free = await loadRouting({
			settings: settingsWith({ ...defaults, models: { tiers: { decider: name("decider"), fast: name("fast") } } }),
			registry,
			model,
			router: false,
		});

		expect(free.policy.tiers).toEqual({ decider: model, strong: model, fast: model });
		expect(free.oneModel).toBe(true);
		expect(free.routerWithoutPlan).toBe(true);
		expect(free.ignoredTiers).toBe(true);
		expect(describeTiers(free)).toBe(`model ${model} for every task`);

		// And with nothing set, there is nothing to say was ignored.
		const plain = await loadRouting({ settings: settingsWith(defaults), registry, model, router: false });
		expect(plain.routerWithoutPlan).toBe(true);
		expect(plain.ignoredTiers).toBe(false);

		// The same settings WITH the router route as they always did.
		const paid = await routing({ tiers: { decider: name("decider"), fast: name("fast") } });
		expect(paid.routerWithoutPlan).toBe(false);
		expect(paid.oneModel).toBe(false);
	});

	it("does not fill a tier from the team without the router, since that is the same choice (D-63)", async () => {
		/* The gap this closes: leaving the tiers unset and letting `chooseTeamModel`
		   fill them would give a Free machine a model per tier automatically —
		   the feature, under another name, with nobody having asked for it. */
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "anthropic-key");
		const anthropic = ModelRegistry.inMemory(auth);
		const settings = settingsWith({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5" });

		const free = await loadRouting({ settings, registry: anthropic, router: false });

		expect(free.policy.tiers).toEqual({
			decider: "anthropic/claude-haiku-4-5",
			strong: "anthropic/claude-haiku-4-5",
			fast: "anthropic/claude-haiku-4-5",
		});
		expect(free.auto).toEqual([]);
		expect(free.oneModel).toBe(true);
	});

	it("fills an unset tier with the team's candidate this machine can run, unless the run names a model (D-60)", async () => {
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "anthropic-key");
		const anthropic = ModelRegistry.inMemory(auth);
		const settings = settingsWith({
			defaultProvider: "anthropic",
			defaultModel: "claude-haiku-4-5",
			models: { tiers: { strong: "anthropic/claude-opus-4-7" } },
		});
		const health = ModelHealth.inMemory();
		health.markRefused("anthropic/claude-fable-5-1", "not supported", Date.now() + 60_000);

		const routed = await loadRouting({ settings, registry: anthropic, health });
		expect(routed.policy.tiers).toEqual({
			decider: "anthropic/claude-fable-5",
			strong: "anthropic/claude-opus-4-7",
			fast: "anthropic/claude-haiku-4-5",
		});
		expect(routed.unset).toEqual(["decider", "fast"]);
		expect(routed.auto).toEqual(["decider", "fast"]);
		expect(routed.oneModel).toBe(false);

		const named = await loadRouting({ settings, registry: anthropic, model: "anthropic/claude-sonnet-5" });
		expect(named.policy.tiers).toEqual({
			decider: "anthropic/claude-sonnet-5",
			strong: "anthropic/claude-opus-4-7",
			fast: "anthropic/claude-sonnet-5",
		});
		expect(named.auto).toEqual([]);
	});

	it("warns when a worker tier costs more than the tier above it, and not when prices are unknown", async () => {
		const priced = registerFauxProvider({
			provider: "faux-priced",
			models: [
				{ id: "frontier", cost: { input: 5, output: 30, cacheRead: 0, cacheWrite: 0 } },
				{ id: "work", cost: { input: 2.5, output: 15, cacheRead: 0, cacheWrite: 0 } },
				{ id: "quick", cost: { input: 1, output: 6, cacheRead: 0, cacheWrite: 0 } },
			],
		});
		try {
			registry.registerProvider("faux-priced", {
				baseUrl: priced.getModel().baseUrl,
				apiKey: "faux-key",
				api: priced.api,
				models: priced.models.map((entry) => ({
					id: entry.id,
					name: entry.name,
					api: entry.api,
					reasoning: entry.reasoning,
					input: entry.input,
					cost: entry.cost,
					contextWindow: entry.contextWindow,
					maxTokens: entry.maxTokens,
					baseUrl: entry.baseUrl,
				})),
			});
			const p = (id: string) => `faux-priced/${id}`;

			expect(tierPriceWarnings({ decider: p("frontier"), strong: p("work"), fast: p("quick") }, registry)).toEqual(
				[],
			);
			expect(tierPriceWarnings({ decider: p("work"), strong: p("frontier"), fast: p("quick") }, registry)).toEqual([
				"the strong model, faux-priced/frontier ($5 in and $30 out per million tokens), costs more than the planner, faux-priced/work ($2.5 in and $15 out per million tokens). Most of the work runs on the strong model, so this run costs more than it needs to, and the planner's share of spend understates that. Put the dearer model on models.tiers.decider",
			]);
			expect(tierPriceWarnings({ decider: p("frontier"), strong: p("quick"), fast: p("work") }, registry)).toEqual([
				"the fast model, faux-priced/work ($2.5 in and $15 out per million tokens), costs more than the strong model, faux-priced/quick ($1 in and $6 out per million tokens), so small tasks cost more than large ones. Swap models.tiers.fast and models.tiers.strong",
			]);
			// 24 Nov 2026: tiers Relay picked itself are not the person's to swap, so they are not compared.
			expect(
				tierPriceWarnings({ decider: p("frontier"), strong: p("quick"), fast: p("work") }, registry, [
					"strong",
					"fast",
				]),
			).toEqual([]);
			expect(
				tierPriceWarnings({ decider: p("frontier"), strong: p("quick"), fast: p("work") }, registry, ["fast"]),
			).toHaveLength(1);
			expect(requestCheckErrorWords("its answer failed the check twice: The answer holds no JSON object.")).toBe(
				"its model did not answer in a form Relay could read; the task is still held to Relay's other checks",
			);
			// The faux-route models carry no price, so nothing is compared.
			expect(
				tierPriceWarnings({ decider: name("fast"), strong: p("frontier"), fast: p("quick") }, registry),
			).toEqual([]);
			expect((await routing({ tiers: { decider: name("decider"), fast: name("fast") } })).priceWarnings).toEqual([]);
		} finally {
			priced.unregister();
		}
	});

	it("takes the project's settings over the global ones, tier by tier", async () => {
		const settings = settingsWith(
			{ ...defaults, models: { tiers: { decider: name("decider"), fast: name("fast") }, deciderShare: 0.2 } },
			{ models: { tiers: { fast: name("strong") } } },
		);
		const routed = await loadRouting({ settings, registry, model });
		expect(routed.policy.tiers).toEqual({ decider: name("decider"), strong: name("strong"), fast: name("strong") });
		expect(routed.policy.deciderShare).toBe(0.2);
	});

	it("names the setting to fix", async () => {
		await expect(routing({ tiers: { fast: name("missing") } })).rejects.toThrow(
			`models.tiers.fast: Unknown model ${name("missing")}.`,
		);
		await expect(routing({ tiers: { fast: "fast" } })).rejects.toThrow(
			'models.tiers.fast: Model must be written as provider/model-id, got "fast".',
		);
		await expect(routing({ suitability: [{ id: "x", when: {}, tier: "frontier" }] })).rejects.toThrow(
			"models.suitability[0].tier must be strong or fast.",
		);
		const limited = Object.create(registry) as ModelRegistry;
		limited.getExecutableModels = async () => registry.getAvailable().filter((candidate) => candidate.id !== "fast");
		const limitedRouting = (models: Settings["models"], defaultModel?: string) =>
			loadRouting({
				settings: settingsWith({ ...defaults, models }),
				registry: limited,
				model: defaultModel ?? model,
			});
		await expect(limitedRouting({ tiers: { decider: name("decider"), fast: name("fast") } })).rejects.toThrow(
			`models.tiers.fast is ${name("fast")}, which this account cannot run now. It can run ${name("decider")}, ${name("strong")}.`,
		);
		await expect(
			limitedRouting({ tiers: { decider: name("decider"), strong: name("strong") } }, name("fast")),
		).rejects.toThrow(
			`models.tiers.fast is unset, so it uses the default model ${name("fast")}, which this account cannot run now.`,
		);
		await expect(routing({ deciderShare: 2 })).rejects.toThrow(
			"models.deciderShare must be a number above 0 and no more than 1.",
		);
	});

	it("routes a planned task by its profile, without asking the Decider", async () => {
		const routed = await routing({ tiers: { decider: name("decider"), fast: name("fast") } });
		const calls = script();
		const router = new QueueRouter({ routing: routed, budget: new DeciderBudget(undefined), now: () => 42 });

		const result = await router.route(task({ profile: SMALL, suggestedTier: "fast" }));

		expect(calls).toEqual([]);
		expect(result).toEqual({
			route: {
				tier: "fast",
				row: "small-low-risk",
				reviewAtDone: false,
				model: name("fast"),
				decider: name("decider"),
				suggested: "fast",
				policyVersion: routed.version,
				routedAt: 42,
			},
			costUsd: 0,
		});
	});

	it("asks the Decider about a task added as text, and routes it by the answer", async () => {
		const routed = await routing({ tiers: { decider: name("decider"), fast: name("fast") } });
		const calls = script(priced(`Here it is:\n${JSON.stringify(ASSESSMENT)}`, 0.03));
		const budget = new DeciderBudget(1);

		const result = await new QueueRouter({ routing: routed, budget }).route(task());

		expect(calls.map((call) => [call.model, call.systemPrompt])).toEqual([["decider", ASSESS_SYSTEM_PROMPT]]);
		expect(JSON.stringify(calls[0]?.messages)).toContain("Add repeat(text, times) to src/strings.js.");
		expect(result).toMatchObject({
			route: { tier: "strong", row: "large-or-cross-file", model: name("strong"), suggested: "fast" },
			profile: { size: "L", crossFile: true },
			doneCriteria: ["repeat('ab', 2) returns 'abab'"],
			costUsd: 0.03,
		});
		// PRO-04: the call's tokens by bucket ride with its spend, so the Router page can price them at list prices.
		expect(result.tokens?.input).toBeGreaterThan(0);
		expect(result.tokens?.output).toBeGreaterThan(0);
		expect(budget.spentUsd).toBeCloseTo(0.03);
		expect(budget.calls).toBe(1);
		expect(budget.exhausted).toBe(false);
	});

	it("routes a task unprofiled, to the strong tier, when the Decider's answer fails its check twice", async () => {
		const routed = await routing({ tiers: { decider: name("decider"), fast: name("fast") } });
		const calls = script(
			fauxAssistantMessage("I think it is small."),
			fauxAssistantMessage(JSON.stringify({ ...ASSESSMENT, size: "XL" })),
		);

		const result = await new QueueRouter({ routing: routed, budget: new DeciderBudget(undefined) }).route(task());

		expect(calls).toHaveLength(2);
		expect(calls[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(JSON.stringify(calls[1]?.messages)).toContain("The answer holds no JSON object.");
		expect(result).toMatchObject({
			route: { tier: "strong", row: "unprofiled", model: name("strong") },
			skipped: "failed",
			note: "its answer failed the check twice: answer.size must be one of S, M, L.",
		});
		expect(result.profile).toBeUndefined();
	});

	it("does not ask the Decider when its budget is used up, or when every tier is one model", async () => {
		const routed = await routing({ tiers: { decider: name("decider"), fast: name("fast") } });
		const calls = script();
		const spent = new DeciderBudget(0.05);
		spent.record(0.05, 2);
		expect(spent.exhausted).toBe(true);

		expect(await new QueueRouter({ routing: routed, budget: spent }).route(task())).toMatchObject({
			route: { tier: "strong", row: "unprofiled" },
			skipped: "budget",
			costUsd: 0,
		});
		const single = await routing();
		expect(
			await new QueueRouter({ routing: single, budget: new DeciderBudget(undefined) }).route(task()),
		).toMatchObject({
			route: { tier: "strong", model: name("strong"), row: "unprofiled" },
			skipped: "one_model",
		});
		expect(calls).toEqual([]);
	});

	it("plans a request, sending an answer that fails its check back once", async () => {
		const first = {
			key: "a",
			title: "Add repeat",
			brief: "Add repeat to src/strings.js.",
			files: ["src/strings.js"],
			...ASSESSMENT,
		};
		const second = {
			key: "b",
			title: "Test repeat",
			brief: "Test repeat in test/strings.test.js.",
			files: ["test/strings.test.js"],
			...ASSESSMENT,
			depends_on: "a",
			kind: "tests",
		};
		const calls = script(
			priced(JSON.stringify({ tasks: [second] }), 0.02),
			priced(`\`\`\`json\n${JSON.stringify({ tasks: [{ ...first, depends_on: null }, second] })}\n\`\`\``, 0.04),
		);

		const answer = await planRequest(
			{ model: resolveModel(registry, name("decider")), registry },
			"Add a repeat helper, with tests.",
			{ files: ["src/strings.js"], fileCount: 1 },
		);

		expect(answer.error).toBeUndefined();
		expect(answer.calls).toBe(2);
		expect(answer.costUsd).toBeCloseTo(0.06);
		expect(answer.value?.map((planned) => [planned.key, planned.dependsOn, planned.profile.kind])).toEqual([
			["a", undefined, "code"],
			["b", "a", "tests"],
		]);
		expect(calls.map((call) => [call.model, call.systemPrompt === PLAN_SYSTEM_PROMPT])).toEqual([
			["decider", true],
			["decider", true],
		]);
		expect(JSON.stringify(calls[0]?.messages)).toContain("Add a repeat helper, with tests.");
		expect(JSON.stringify(calls[1]?.messages)).toContain(
			"tasks[0].depends_on must be null or the key of an earlier task.",
		);
	});

	it("sends back a plan that leaves a numbered part of the request out, naming the part", async () => {
		const request = [
			"Make these changes:",
			"1. Add repeat(text, times) to src/strings.js.",
			"2. Add pad(text, width) to src/strings.js.",
			"3. Add a CHANGELOG entry for both.",
		].join("\n");
		const helpers = {
			key: "a",
			title: "Add repeat and pad",
			brief: "Parts 1 and 2: add repeat and pad to src/strings.js.",
			files: ["src/strings.js"],
			depends_on: null,
			...ASSESSMENT,
		};
		const changelog = {
			key: "b",
			title: "Add a CHANGELOG entry",
			brief: "Part 3: add the CHANGELOG entry.",
			files: ["CHANGELOG.md"],
			depends_on: null,
			...ASSESSMENT,
		};
		const calls = script(
			priced(JSON.stringify({ tasks: [{ ...helpers, parts: [1, 2] }] }), 0.02),
			priced(
				JSON.stringify({
					tasks: [
						{ ...helpers, parts: [1, 2] },
						{ ...changelog, parts: [3] },
					],
				}),
				0.02,
			),
		);

		const answer = await planRequest({ model: resolveModel(registry, name("decider")), registry }, request, {
			files: ["src/strings.js", "CHANGELOG.md"],
			fileCount: 2,
		});

		expect(answer.error).toBeUndefined();
		expect(answer.value?.map((planned) => [planned.key, planned.parts])).toEqual([
			["a", [1, 2]],
			["b", [3]],
		]);
		expect(JSON.stringify(calls[0]?.messages)).toContain(
			'The request has 3 numbered parts, 1 to 3. Give each task the parts it covers in \\"parts\\"; every part must be covered by a task.',
		);
		expect(JSON.stringify(calls[1]?.messages)).toContain("No task covers part 3 of the request.");
	});

	it("tells the Decider to split along the request's parts and to say which parts each task covers", () => {
		expect(PLAN_SYSTEM_PROMPT).not.toContain("one task is often right");
		expect(PLAN_SYSTEM_PROMPT).toContain("When the request has numbered parts, split along them");
		expect(PLAN_SYSTEM_PROMPT).toContain('- "parts": the numbers of the request\'s numbered parts this task covers');
		expect(buildPlanRequest("Add a repeat helper.", { files: [], fileCount: 0 })).not.toContain("numbered parts");
	});

	it("asks the replacement when the provider refuses the Decider's model, and nothing new for any other failure (D-61)", async () => {
		const refusal = "Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required.";
		const planned = {
			key: "a",
			title: "Add repeat",
			brief: "Add repeat to src/strings.js.",
			files: ["src/strings.js"],
			...ASSESSMENT,
		};
		const calls = script(
			fauxAssistantMessage("", { stopReason: "error", errorMessage: refusal }),
			priced(JSON.stringify({ tasks: [{ ...planned, depends_on: null }] }), 0.03),
		);
		const refused: string[] = [];
		const answer = await planRequest(
			{
				model: resolveModel(registry, name("decider")),
				registry,
				onRefused: async (refusedModel, why) => {
					refused.push(`${refusedModel.provider}/${refusedModel.id}: ${why.reason}`);
					return resolveModel(registry, name("strong"));
				},
			},
			"Add a repeat helper.",
			{ files: ["src/strings.js"], fileCount: 1 },
		);

		expect(answer.error).toBeUndefined();
		expect(answer.model).toBe(name("strong"));
		expect(answer.costUsd).toBeCloseTo(0.03);
		expect(answer.value?.map((task) => task.key)).toEqual(["a"]);
		expect(refused).toEqual([`${name("decider")}: ${refusal}`]);
		// The replacement gets the same question, not a note that an earlier answer failed its check.
		expect(calls.map((call) => call.model)).toEqual(["decider", "strong"]);
		expect(calls[1]?.messages).toEqual(calls[0]?.messages);

		// With no replacement, the call ends with the provider's words.
		script(fauxAssistantMessage("", { stopReason: "error", errorMessage: refusal }));
		const kept = await planRequest(
			{ model: resolveModel(registry, name("decider")), registry, onRefused: async () => undefined },
			"Add a repeat helper.",
			{ files: [], fileCount: 0 },
		);
		expect(kept).toMatchObject({ model: name("decider"), error: `${name("decider")} failed: ${refusal}` });

		// An overloaded provider is not a refusal, so nothing is replaced.
		const busyCalls = script(fauxAssistantMessage("", { stopReason: "error", errorMessage: "Overloaded" }));
		let asked = false;
		const busy = await planRequest(
			{
				model: resolveModel(registry, name("decider")),
				registry,
				onRefused: async () => {
					asked = true;
					return resolveModel(registry, name("strong"));
				},
			},
			"Add a repeat helper.",
			{ files: [], fileCount: 0 },
		);
		expect(asked).toBe(false);
		expect(busy.error).toBe(`${name("decider")} failed: Overloaded`);
		expect(busyCalls).toHaveLength(1);
	});

	it("sends a prompt the provider flagged again, unchanged, at most twice, and never asks for a replacement", async () => {
		const flag =
			"Provider rejected the request (invalid_request_error): Invalid prompt: your prompt was flagged as potentially violating our usage policy.";
		const planned = {
			key: "a",
			title: "Add repeat",
			brief: "Add repeat to src/strings.js.",
			files: ["src/strings.js"],
			...ASSESSMENT,
		};
		let asked = false;
		const call = {
			model: resolveModel(registry, name("decider")),
			registry,
			flaggedPromptWaitsMs: [0, 0],
			onRefused: async () => {
				asked = true;
				return undefined;
			},
		};

		// Flagged twice, then answered: the plan comes from the third send of the same question.
		const calls = script(
			fauxAssistantMessage("", { stopReason: "error", errorMessage: flag }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: flag }),
			priced(JSON.stringify({ tasks: [{ ...planned, depends_on: null }] }), 0.03),
		);
		const answer = await planRequest(call, "Add a repeat helper.", { files: ["src/strings.js"], fileCount: 1 });
		expect(answer.error).toBeUndefined();
		expect(answer.value?.map((task) => task.key)).toEqual(["a"]);
		expect(answer.calls).toBe(3);
		expect(calls).toHaveLength(3);
		expect(calls[1]?.messages).toEqual(calls[0]?.messages);
		expect(calls[2]?.messages).toEqual(calls[0]?.messages);
		expect(asked).toBe(false);

		// A flag on the round that follows a failed check resends that round, with its note once.
		const checkCalls = script(
			priced(JSON.stringify({ tasks: [] }), 0.01),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: flag }),
			priced(JSON.stringify({ tasks: [{ ...planned, depends_on: null }] }), 0.03),
		);
		const checked = await planRequest(call, "Add a repeat helper.", { files: ["src/strings.js"], fileCount: 1 });
		expect(checked.value?.map((task) => task.key)).toEqual(["a"]);
		// The note is written again for the resend, so only its time differs.
		const untimed = (messages: unknown[] | undefined) =>
			messages?.map((message) => ({ ...(message as object), timestamp: undefined }));
		expect(untimed(checkCalls[2]?.messages)).toEqual(untimed(checkCalls[1]?.messages));
		expect(checkCalls[2]?.messages).toHaveLength(3);

		// A third flag ends the call with the provider's words.
		const stuck = script(
			fauxAssistantMessage("", { stopReason: "error", errorMessage: flag }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: flag }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: flag }),
		);
		const refused = await planRequest(call, "Add a repeat helper.", { files: [], fileCount: 0 });
		expect(refused).toMatchObject({ error: `${name("decider")} failed: ${flag}`, calls: 3 });
		expect(stuck).toHaveLength(3);
		expect(asked).toBe(false);
	});

	it("moves a refused Decider the team chose to the next candidate for the rest of the run, and keeps one set in settings (D-61)", async () => {
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "anthropic-key");
		const anthropic = ModelRegistry.inMemory(auth);
		const health = ModelHealth.inMemory();
		const routed = await loadRouting({
			settings: settingsWith({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5" }),
			registry: anthropic,
			health,
		});
		expect(routed.policy.tiers.decider).toBe("anthropic/claude-fable-5-1");
		const moves: DeciderReplacement[] = [];
		routed.onDeciderReplaced = (change) => {
			moves.push(change);
		};
		const refusal = { until: Date.now() + 60_000, reason: "Claude Code 2.1.75 does not support this model" };
		const fable51 = resolveModel(anthropic, "anthropic/claude-fable-5-1");

		expect((await routed.replaceDecider(fable51, refusal))?.id).toBe("claude-fable-5");
		expect(routed.policy.tiers.decider).toBe("anthropic/claude-fable-5");
		expect(health.refusal("anthropic/claude-fable-5-1")).toBe(refusal.reason);
		expect(moves).toEqual([
			{ from: "anthropic/claude-fable-5-1", to: "anthropic/claude-fable-5", reason: refusal.reason },
		]);

		// A call that was already under way on the refused model goes to the new Decider, which does not move again.
		expect((await routed.replaceDecider(fable51, refusal))?.id).toBe("claude-fable-5");
		expect(moves).toHaveLength(1);

		// When the replacement is refused too, the next candidate this sign-in can run takes over.
		expect((await routed.replaceDecider(resolveModel(anthropic, "anthropic/claude-fable-5"), refusal))?.id).toBe(
			"claude-opus-5-5",
		);
		expect(moves.map((move) => move.to)).toEqual(["anthropic/claude-fable-5", "anthropic/claude-opus-5-5"]);

		// A Decider set in settings is kept, and its refusal is not recorded for the team.
		const pinnedHealth = ModelHealth.inMemory();
		const pinned = await loadRouting({
			settings: settingsWith({
				defaultProvider: "anthropic",
				defaultModel: "claude-haiku-4-5",
				models: { tiers: { decider: "anthropic/claude-opus-5" } },
			}),
			registry: anthropic,
			health: pinnedHealth,
		});
		expect(await pinned.replaceDecider(resolveModel(anthropic, "anthropic/claude-opus-5"), refusal)).toBeUndefined();
		expect(pinned.policy.tiers.decider).toBe("anthropic/claude-opus-5");
		expect(pinnedHealth.refusal("anthropic/claude-opus-5")).toBeUndefined();
	});

	it("shows the Decider the request, AGENTS.md, the blueprint and the tracked files", async () => {
		const repo = mkdtempSync(join(tmpdir(), "queue-plan-context-"));
		try {
			execFileSync("git", ["init", "-q", "-b", "main", repo]);
			mkdirSync(join(repo, ".relay"), { recursive: true });
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "AGENTS.md"), "Use tabs.\n");
			writeFileSync(join(repo, ".relay", "blueprint.yaml"), "test:\n  - npm test\n");
			writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
			git(repo, "add", "-A");

			const context = await readPlanContext(repo);

			expect(context).toEqual({
				blueprint: "test:\n  - npm test\n",
				contextFile: { name: "AGENTS.md", content: "Use tabs.\n" },
				files: [".relay/blueprint.yaml", "AGENTS.md", "src/a.js"],
				fileCount: 3,
			});
			const text = buildPlanRequest("Add a helper.", context);
			expect(text).toContain("<request>\nAdd a helper.\n</request>");
			expect(text).toContain("The repository's AGENTS.md:\n<context>\nUse tabs.\n</context>");
			expect(text).toContain("(.relay/blueprint.yaml):\n<blueprint>\ntest:\n  - npm test\n</blueprint>");
			expect(text).toContain("The tracked files:\n.relay/blueprint.yaml\nAGENTS.md\nsrc/a.js");
			expect(buildPlanRequest("x", { files: ["a"], fileCount: 900 })).toContain(
				"The first 1 of the 900 tracked files:\na",
			);
			expect(buildPlanRequest("x", { files: [], fileCount: 0 })).toContain(
				"The repository has no .relay/blueprint.yaml yet.",
			);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("puts the done-criteria in a task's goal, cutting the brief to make room", () => {
		const criteria = ["repeat('ab', 2) returns 'abab'", "npm test passes"];
		const done = "\n\nDone when:\n- repeat('ab', 2) returns 'abab'\n- npm test passes";
		expect(taskText(task({ doneCriteria: criteria }))).toBe(`Add repeat(text, times) to src/strings.js.${done}`);
		expect(goalObjective(task())).toBe("Add repeat(text, times) to src/strings.js.");
		const objective = goalObjective(task({ brief: "x".repeat(5000), doneCriteria: criteria }));
		expect(objective).toHaveLength(4000);
		expect(objective.endsWith(`x...${done}`)).toBe(true);
	});
});

describe("a routed task's model (D-46)", () => {
	it("keeps the subagents of a session with a fixed model on that model", async () => {
		const harness = await createHarness({
			provider: "faux-fixed",
			models: [{ id: "worker" }, { id: "other" }],
			fixedModel: true,
		});
		try {
			await expect(harness.session.runRlmChild("use another model", { model: "faux-fixed/other" })).rejects.toThrow(
				"This session's model is fixed at faux-fixed/worker, and its subagents use it too. Leave out the model, or pass that one.",
			);
			const childOptions = (
				harness.session as unknown as {
					_createRlmSubagentRuntimeOptions(options: {
						id: string;
						prompt: string;
						sessionName: string;
						sessionDir: string;
						model: ReturnType<typeof harness.getModel>;
					}): { fixedModel?: boolean };
				}
			)._createRlmSubagentRuntimeOptions({
				id: "child-1",
				prompt: "work",
				sessionName: "child",
				sessionDir: join(tmpdir(), "unused"),
				model: harness.getModel(),
			});
			expect(childOptions.fixedModel).toBe(true);
		} finally {
			harness.cleanup();
		}
	});

	it("runs a routed task's session on the route's model, not the runner's", async () => {
		const root = mkdtempSync(join(tmpdir(), "queue-routed-"));
		const faux = registerFauxProvider({ provider: "faux-routed", models: [{ id: "strong" }, { id: "fast" }] });
		try {
			const repo = join(root, "repo");
			const agentDir = join(root, "agent");
			execFileSync("git", ["init", "-q", "-b", "main", repo]);
			git(repo, "config", "user.name", "Test");
			git(repo, "config", "user.email", "test@example.com");
			git(repo, "config", "commit.gpgsign", "false");
			writeFileSync(join(repo, "README.md"), "base\n");
			git(repo, "add", "README.md");
			git(repo, "commit", "-q", "-m", "base");
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: {
						"faux-routed": {
							baseUrl: faux.getModel().baseUrl,
							api: faux.api,
							apiKey: "faux-key",
							models: [{ id: "strong" }, { id: "fast" }],
						},
					},
				}),
			);
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
			const seen: string[] = [];
			faux.setResponses(
				Array.from(
					{ length: 4 },
					(): FauxResponseFactory => (_context, _options, _state, model) => {
						seen.push(model.id);
						return fauxAssistantMessage("Working on it.");
					},
				),
			);
			const route: TaskRoute = {
				tier: "fast",
				row: "small-low-risk",
				reviewAtDone: false,
				model: "faux-routed/fast",
				decider: "faux-routed/strong",
				policyVersion: "abc123def456",
				routedAt: 1,
			};
			const runner = new QueueTaskRunner({
				agentDir,
				sessionDir: join(root, "sessions"),
				model: "faux-routed/strong",
				detectStuck: false,
				limits: { gateRetries: 1 },
			});

			const result = await runner.run({
				task: task({ route, budgets: { turns: 1 }, doneCriteria: ["notes.txt exists"] }),
				cwd: repo,
				attempt: 1,
				gates: ["true"],
				signal: new AbortController().signal,
			});

			expect(result.error).toBeUndefined();
			expect(seen.length).toBeGreaterThan(0);
			expect(new Set(seen)).toEqual(new Set(["fast"]));
			expect(readFileSync(result.sessionFile ?? "", "utf8")).toContain("Done when:\\n- notes.txt exists");
		} finally {
			faux.unregister();
			rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
		}
	});
});
