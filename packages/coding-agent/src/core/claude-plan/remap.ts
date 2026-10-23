/**
 * Moving a machine onto the Claude plan route: saved model choices that name `anthropic/<id>` (the default model and
 * the global tier pins) can name `claude-plan/<id>` instead, a restored session's Anthropic model can resume on the same
 * id there, and a missing or unrunnable model becomes Claude Sonnet 5.5 (pickClaudePlanModel).
 *
 * Nothing here asks: a Claude Pro/Max sign-in moves the picks Anthropic cannot run here (migrate.ts
 * adoptClaudePlanModels), and a machine that used Relay's removed Claude sign-in and is signed in to the route moves
 * them on its next start (migrate.ts remapAfterClaudePlanSwitch).
 */
import type { SettingsManager } from "../settings-manager.js";
import { CLAUDE_PLAN_PROVIDER, CLAUDE_PLAN_PROVIDER_NAME } from "./provider.js";

const TIERS = ["decider", "strong", "fast"] as const;
type Tier = (typeof TIERS)[number];

/** `claude-plan/<id>` for `anthropic/<id>`; undefined for anything else. */
export function remapAnthropicModelRef(ref: string): string | undefined {
	const slash = ref.indexOf("/");
	if (slash <= 0 || ref.slice(0, slash) !== "anthropic") return undefined;
	const id = ref.slice(slash + 1);
	return id ? `${CLAUDE_PLAN_PROVIDER}/${id}` : undefined;
}

/** A restored session's model on the route: the same id under claude-plan, when it was an Anthropic model. */
export function remapSessionModel(model: {
	provider: string;
	id: string;
}): { provider: string; id: string } | undefined {
	return model.provider === "anthropic" ? { provider: CLAUDE_PLAN_PROVIDER, id: model.id } : undefined;
}

export type RemapSettings = Pick<
	SettingsManager,
	"getDefaultProvider" | "getDefaultModel" | "setDefaultModelAndProvider" | "getGlobalSettings" | "setModelTiers"
>;

export interface ClaudePlanRemapPlan {
	defaultModel?: { from: string; to: string };
	tiers: Array<{ tier: Tier; from: string; to: string }>;
}

/** What would change: the default model and the global tier pins that name an Anthropic model. */
export function planClaudePlanRemap(settings: RemapSettings): ClaudePlanRemapPlan {
	const plan: ClaudePlanRemapPlan = { tiers: [] };
	const provider = settings.getDefaultProvider();
	const model = settings.getDefaultModel();
	if (provider === "anthropic" && model) {
		plan.defaultModel = { from: `anthropic/${model}`, to: `${CLAUDE_PLAN_PROVIDER}/${model}` };
	}
	const tiers = settings.getGlobalSettings().models?.tiers ?? {};
	for (const tier of TIERS) {
		const from = tiers[tier];
		const to = from ? remapAnthropicModelRef(from) : undefined;
		if (from && to) plan.tiers.push({ tier, from, to });
	}
	return plan;
}

export function describeClaudePlanRemap(plan: ClaudePlanRemapPlan): string[] {
	return [
		...(plan.defaultModel ? [`default model: ${plan.defaultModel.from} -> ${plan.defaultModel.to}`] : []),
		...plan.tiers.map((change) => `models.tiers.${change.tier}: ${change.from} -> ${change.to}`),
	];
}

/** Writes the plan to the global settings. */
export function applyClaudePlanRemap(settings: RemapSettings, plan: ClaudePlanRemapPlan): void {
	if (plan.defaultModel) {
		const slash = plan.defaultModel.to.indexOf("/");
		settings.setDefaultModelAndProvider(plan.defaultModel.to.slice(0, slash), plan.defaultModel.to.slice(slash + 1));
	}
	if (plan.tiers.length > 0) {
		const tiers: Partial<Record<Tier, string>> = { ...settings.getGlobalSettings().models?.tiers };
		for (const change of plan.tiers) tiers[change.tier] = change.to;
		settings.setModelTiers(tiers);
	}
}

/** The model a Claude Pro/Max sign-in switches to when the current one is missing or cannot run. */
export const CLAUDE_PLAN_DEFAULT_MODEL_ID = "claude-sonnet-5-5";

/** Next best, in order, when Sonnet 5.5 is not runnable here (an older \`claude.executable\`). */
const CLAUDE_PLAN_FALLBACK_ORDER = ["claude-opus-5-5", "claude-fable-5-1"];

/**
 * The claude-plan model to use when the current one is missing or cannot run: Claude Sonnet 5.5, else the best other
 * runnable claude-plan model (Opus 5.5, Fable 5.1, then any Sonnet, any Opus, the first). `available` is what can run.
 */
export function pickClaudePlanModel<T extends { provider: string; id: string }>(
	available: readonly T[],
): T | undefined {
	const plan = available.filter((model) => model.provider === CLAUDE_PLAN_PROVIDER);
	for (const id of [CLAUDE_PLAN_DEFAULT_MODEL_ID, ...CLAUDE_PLAN_FALLBACK_ORDER]) {
		const hit = plan.find((model) => model.id === id);
		if (hit) return hit;
	}
	return (
		plan.find((model) => model.id.includes("sonnet")) ?? plan.find((model) => model.id.includes("opus")) ?? plan[0]
	);
}

/** "Claude Sonnet 5.5" for the claude-plan model named "Claude Sonnet 5.5 (Claude plan)". */
export function claudePlanModelLabel(model: { name?: string; id: string }): string {
	const name = model.name?.replace(new RegExp(`\\s*\\(${CLAUDE_PLAN_PROVIDER_NAME}\\)$`), "").trim();
	return name || model.id;
}

/**
 * A model's name with its provider, for a summary line: "GPT-5 (openai)". A name that already says its route, as the
 * claude-plan model "Claude Sonnet 5.5 (Claude plan)" does, does not get the provider a second time.
 */
export function modelNameWithProvider(model: { name?: string; id: string; provider: string }): string {
	const name = model.name?.trim() || model.id;
	const namesRoute =
		(model.provider === CLAUDE_PLAN_PROVIDER && name.endsWith(`(${CLAUDE_PLAN_PROVIDER_NAME})`)) ||
		name.endsWith(`(${model.provider})`);
	return namesRoute ? name : `${name} (${model.provider})`;
}
