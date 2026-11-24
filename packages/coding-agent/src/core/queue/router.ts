/**
 * Routing for `relay queue` (D-46): the run's model policy from settings, what the Decider may spend, and the router that
 * fixes each task's worker model before its first attempt. Tiers are named, never vendors: the models behind them are
 * whatever `/login` connected (D-20).
 */

import type { Api, Model } from "@relay/ai";
import {
	chooseTier,
	DEFAULT_DECIDER_SHARE,
	DEFAULT_SUITABILITY,
	type DeciderSkip,
	type ModelPolicy,
	type ModelTier,
	parseSuitability,
	policyVersion,
	type RoutedTask,
	type Task,
	type TaskRouter,
	type TokenBuckets,
} from "@relay/supervisor";
import type { ModelRegistry } from "../model-registry.js";
import { chooseTeamModel, ModelHealth, type ModelRefusal } from "../model-team.js";
import type { SettingsManager } from "../settings-manager.js";
import { assessTask } from "./decider.js";
import { resolveDefaultModel, resolveModel } from "./models.js";

/** The model policy a run or a plan works by, with every tier resolved. */
export interface Routing {
	policy: ModelPolicy;
	/** The policy's version, recorded in every route. */
	version: string;
	/** `provider/id` of the model a new session would use. */
	defaultModel: string;
	/** Tiers the settings leave unset: each takes its team candidate this machine can run (D-60), else the default model (D-20). */
	unset: ModelTier[];
	/** Unset tiers a team candidate filled, rather than the default model (D-60). */
	auto: ModelTier[];
	/** Every tier is the same model, so routing has nothing to choose between. */
	oneModel: boolean;
	/**
	 * The plan does not include the router (D-63), so every tier is the default model and `models.tiers` was ignored.
	 * Distinguishes "one model because that is what is set" from "one model because this is Free", which the run says
	 * differently — the second is a sentence about a plan, and it names how to change it.
	 */
	routerWithoutPlan: boolean;
	/** `models.tiers` was set and ignored, because the plan does not include the router. Said once, never as an error. */
	ignoredTiers: boolean;
	/** Tiers whose model costs more per token than the tier above it, said once at the start. */
	priceWarnings: string[];
	registry: ModelRegistry;
	/**
	 * Called when the provider refuses the Decider's model (D-61). When the team chose the Decider, the model is set aside
	 * and the next team candidate becomes the Decider for the rest of the run, and is returned. A Decider set in settings
	 * is kept, and undefined is returned.
	 */
	replaceDecider(refused: Model<Api>, refusal: ModelRefusal): Promise<Model<Api> | undefined>;
	/** Told each time `replaceDecider` moves the Decider, so a run can log it. */
	onDeciderReplaced?: (change: DeciderReplacement) => void | Promise<void>;
}

export interface DeciderReplacement {
	/** `provider/id` of the refused model. */
	from: string;
	/** `provider/id` of the Decider from now on. */
	to: string;
	/** The provider's words. */
	reason: string;
}

/**
 * Reads `models` from settings (D-46) and resolves every tier to a model with credentials. Throws a message that names the
 * setting to fix.
 */
export async function loadRouting(options: {
	settings: SettingsManager;
	registry: ModelRegistry;
	/** `provider/id` to use in place of the default model. */
	model?: string;
	/** Models a provider refused recently, which a team candidate skips (D-60). */
	health?: ModelHealth;
	/**
	 * Whether the plan includes the router (D-63). False puts every tier on the default model and ignores
	 * `models.tiers`, which is what Free is: one model, and no Decider to route, consult or review. Default true, so
	 * every caller that does not know about plans keeps the old behaviour.
	 */
	router?: boolean;
}): Promise<Routing> {
	const { settings, registry } = options;
	const fallback = modelName(await resolveDefaultModel(settings, registry, options.model));
	/* ROUTING IS PART OF PRO (D-63). On Free the settings' tiers are not an
	   error and are not obeyed: the run says once that they were ignored, and
	   works on one model. Reading them as unset is what makes every tier the
	   default model without a second code path — `oneModel` then follows, and
	   with it the Decider's silence, which is the whole of the limit. */
	const routerAvailable = options.router !== false;
	const configured = routerAvailable
		? settings.getModelsSettings()
		: { ...settings.getModelsSettings(), tiers: undefined };
	const ignoredTiers = !routerAvailable && hasTiers(settings.getModelsSettings());
	const cannotRun = await unrunnable(registry);
	const unset: ModelTier[] = [];
	const auto: ModelTier[] = [];
	const health = options.health ?? ModelHealth.inMemory();
	// A tier the settings leave unset takes the first team candidate this machine can run (D-60). A `--model` for the
	// run keeps the old meaning: every unset tier uses that model.
	const candidates: Partial<Record<ModelTier, string>> = {};
	// Without the router, an unset tier does NOT take a team candidate: picking a
	// model per tier is the thing the plan does not include, and doing it
	// automatically would be the same feature under another name (D-63).
	if (!options.model && routerAvailable) {
		for (const tier of ["decider", "strong", "fast"] as const) {
			const spec: unknown = configured.tiers?.[tier];
			if (spec !== undefined && spec !== null && spec !== "") continue;
			const choice = await chooseTeamModel(tier, { registry, settings, health }).catch(() => undefined);
			if (choice) candidates[tier] = modelName(choice.model);
		}
	}
	const resolveTier = (tier: ModelTier): string => {
		const spec: unknown = configured.tiers?.[tier];
		if (spec === undefined || spec === null || spec === "") {
			unset.push(tier);
			const candidate = candidates[tier];
			if (candidate) {
				auto.push(tier);
				return candidate;
			}
			const refused = cannotRun(fallback);
			if (refused) {
				throw new Error(
					`models.tiers.${tier} is unset, so it uses the default model ${fallback}, which ${refused} Set models.tiers.${tier} or the default model.`,
				);
			}
			return fallback;
		}
		if (typeof spec !== "string") {
			throw new Error(`models.tiers.${tier} must be written as provider/model-id.`);
		}
		let model: Model<Api>;
		try {
			model = resolveModel(registry, spec.trim());
		} catch (error) {
			throw new Error(`models.tiers.${tier}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!registry.hasConfiguredAuth(model)) {
			throw new Error(
				`models.tiers.${tier} is ${spec.trim()}, which has no credentials. Connect it with /connect, or change the setting.`,
			);
		}
		const refused = cannotRun(modelName(model));
		if (refused) {
			throw new Error(`models.tiers.${tier} is ${modelName(model)}, which ${refused}`);
		}
		return modelName(model);
	};
	const tiers = { decider: resolveTier("decider"), strong: resolveTier("strong"), fast: resolveTier("fast") };
	const suitability =
		configured.suitability === undefined ? DEFAULT_SUITABILITY : parseSuitability(configured.suitability);
	const deciderShare: unknown = configured.deciderShare ?? DEFAULT_DECIDER_SHARE;
	if (typeof deciderShare !== "number" || !(deciderShare > 0 && deciderShare <= 1)) {
		throw new Error("models.deciderShare must be a number above 0 and no more than 1.");
	}
	const policy: ModelPolicy = { tiers, suitability, deciderShare };
	const refusedDeciders = new Set<string>();
	const routing: Routing = {
		policy,
		version: policyVersion(policy),
		defaultModel: fallback,
		unset,
		auto,
		oneModel: new Set(Object.values(tiers)).size === 1,
		routerWithoutPlan: !routerAvailable,
		ignoredTiers,
		priceWarnings: tierPriceWarnings(tiers, registry, auto),
		registry,
		async replaceDecider(refused, refusal) {
			const name = modelName(refused);
			if (!auto.includes("decider")) {
				return undefined;
			}
			health.hold(name, refusal);
			refusedDeciders.add(name);
			if (policy.tiers.decider !== name) {
				// Another call already moved the Decider off this model.
				return refusedDeciders.has(policy.tiers.decider) ? undefined : resolveModel(registry, policy.tiers.decider);
			}
			const next = await chooseTeamModel("decider", {
				registry,
				settings,
				health,
				exclude: [...refusedDeciders],
			}).catch(() => undefined);
			if (!next) {
				return undefined;
			}
			const to = modelName(next.model);
			policy.tiers.decider = to;
			await routing.onDeciderReplaced?.({ from: name, to, reason: refusal.reason });
			return next.model;
		},
	};
	return routing;
}

/**
 * Tiers ordered against their prices: the Decider should be the dearest model and the fast tier the cheapest. Workers do
 * most of the work, so a strong tier dearer than the Decider makes a run cost more while the Decider's share of spend
 * looks small. Models without a price are not compared.
 *
 * Only tiers the person set are compared (24 Nov 2026): a customer on Relay's models, who set none, was told to "swap
 * models.tiers.fast and models.tiers.strong", settings they never wrote, about Relay's own picks.
 */
export function tierPriceWarnings(
	tiers: ModelPolicy["tiers"],
	registry: ModelRegistry,
	auto: readonly ModelTier[] = [],
): string[] {
	const picked = (left: ModelTier, right: ModelTier) => !(auto.includes(left) && auto.includes(right));
	const price = (name: string): Model<Api>["cost"] | undefined => {
		try {
			const cost = resolveModel(registry, name).cost;
			return cost.input > 0 || cost.output > 0 ? cost : undefined;
		} catch {
			return undefined;
		}
	};
	const dearer = (left: Model<Api>["cost"] | undefined, right: Model<Api>["cost"] | undefined): boolean =>
		left !== undefined &&
		right !== undefined &&
		(left.output > right.output || (left.output === right.output && left.input > right.input));
	const perMillion = (cost: Model<Api>["cost"]) => `$${cost.input} in and $${cost.output} out per million tokens`;
	const warnings: string[] = [];
	const decider = price(tiers.decider);
	const strong = price(tiers.strong);
	const fast = price(tiers.fast);
	if (strong && decider && picked("strong", "decider") && dearer(strong, decider)) {
		warnings.push(
			`the strong model, ${tiers.strong} (${perMillion(strong)}), costs more than the planner, ${tiers.decider} (${perMillion(decider)}). Most of the work runs on the strong model, so this run costs more than it needs to, and the planner's share of spend understates that. Put the dearer model on models.tiers.decider`,
		);
	}
	if (fast && strong && picked("fast", "strong") && dearer(fast, strong)) {
		warnings.push(
			`the fast model, ${tiers.fast} (${perMillion(fast)}), costs more than the strong model, ${tiers.strong} (${perMillion(strong)}), so small tasks cost more than large ones. Swap models.tiers.fast and models.tiers.strong`,
		);
	}
	return warnings;
}

/** Whether the settings name a model for any tier — asked of the settings themselves, before the plan hides them. */
function hasTiers(configured: { tiers?: Partial<Record<ModelTier, unknown>> }): boolean {
	return (["decider", "strong", "fast"] as const).some((tier) => {
		const spec: unknown = configured.tiers?.[tier];
		return spec !== undefined && spec !== null && spec !== "";
	});
}

/** `planner a/b, strong c/d, fast e/f`, or the one model when every tier is the same. Shown with --verbose. */
export function describeTiers(routing: Routing): string {
	const { tiers } = routing.policy;
	if (routing.oneModel) {
		return `model ${tiers.decider} for every task`;
	}
	return `planner ${tiers.decider}, strong ${tiers.strong}, fast ${tiers.fast}`;
}

/** What the Decider may spend in one run: its share of the spend cap, and no limit without a cap (D-46). */
export class DeciderBudget {
	spentUsd = 0;
	calls = 0;

	constructor(readonly limitUsd: number | undefined) {}

	get exhausted(): boolean {
		return this.limitUsd !== undefined && this.spentUsd >= this.limitUsd;
	}

	record(costUsd: number, calls: number): void {
		this.spentUsd += costUsd;
		this.calls += calls;
	}
}

export interface QueueRouterOptions {
	routing: Routing;
	budget: DeciderBudget;
	log?: (line: string) => void;
	now?: () => number;
}

/**
 * Fixes a task's tier and model once (D-46). A task without a profile, one added as text or from an issue, is first
 * assessed by the Decider, unless every tier is one model or the Decider's budget is used up.
 */
export class QueueRouter implements TaskRouter {
	constructor(private readonly options: QueueRouterOptions) {}

	async route(task: Task, signal?: AbortSignal): Promise<RoutedTask> {
		const { routing, budget } = this.options;
		const { policy } = routing;
		let profile = task.profile;
		let suggested = task.suggestedTier;
		let doneCriteria: string[] | undefined;
		let costUsd = 0;
		let tokens: TokenBuckets | undefined;
		let skipped: DeciderSkip | undefined;
		let note: string | undefined;
		if (!profile) {
			if (routing.oneModel) {
				skipped = "one_model";
			} else if (budget.exhausted) {
				skipped = "budget";
			} else {
				const answer = await assessTask(
					{
						model: resolveModel(routing.registry, policy.tiers.decider),
						registry: routing.registry,
						// D-117: counted against the task on Relay models.
						relayTask: { id: task.id, limitUsd: () => task.budgets.usd },
						onRefused: (model, refusal) => routing.replaceDecider(model, refusal),
						...(signal ? { signal } : {}),
					},
					task,
				);
				costUsd = answer.costUsd;
				tokens = answer.tokens;
				budget.record(answer.costUsd, answer.calls);
				if (answer.value) {
					profile = answer.value.profile;
					suggested = answer.value.suggestedTier;
					doneCriteria = answer.value.doneCriteria;
				} else {
					skipped = "failed";
					note = answer.error ?? "the planner gave no answer";
				}
			}
		}
		const choice = chooseTier(profile, suggested, policy.suitability);
		return {
			route: {
				...choice,
				model: policy.tiers[choice.tier],
				decider: policy.tiers.decider,
				...(suggested ? { suggested } : {}),
				policyVersion: routing.version,
				routedAt: (this.options.now ?? Date.now)(),
			},
			...(profile && !task.profile ? { profile } : {}),
			...(doneCriteria ? { doneCriteria } : {}),
			costUsd,
			...(tokens ? { tokens } : {}),
			...(skipped ? { skipped } : {}),
			...(note ? { note } : {}),
		};
	}
}

/**
 * Says why a model cannot run: the registry's own reason (getUnavailableReason), or the account's
 * own catalog listing other models of its provider and not this one: a ChatGPT account, for one, runs only some Codex
 * models. A provider with no runnable model at all is not judged, since its catalog may simply have failed to load.
 */
async function unrunnable(registry: ModelRegistry): Promise<(name: string) => string | undefined> {
	const runnable = (await registry.getExecutableModels()).map(modelName);
	return (name) => {
		const slash = name.indexOf("/");
		const unavailable = registry.getUnavailableReason({ provider: name.slice(0, slash), id: name.slice(slash + 1) });
		if (unavailable) {
			return `${unavailable}.`;
		}
		const provider = name.slice(0, slash + 1);
		const sameProvider = runnable.filter((candidate) => candidate.startsWith(provider));
		if (sameProvider.length === 0 || sameProvider.includes(name)) {
			return undefined;
		}
		return `this account cannot run now. It can run ${sameProvider.join(", ")}.`;
	};
}

function modelName(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}
