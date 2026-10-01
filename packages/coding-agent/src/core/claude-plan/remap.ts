/**
 * Moving a machine that used Relay's removed Claude Pro/Max sign-in onto the Claude plan route: its saved model choices
 * that name `anthropic/<id>` (the default model and the global tier pins) can name `claude-plan/<id>` instead, and a
 * restored session's Anthropic model can resume on the same id there.
 *
 * At a terminal only with the person's yes (the start-up question to continue on the Claude plan is that yes), only
 * while the route is on, and only when Claude Code is signed in to claude.ai. A run without a terminal moves the same
 * choices only on a machine already signed in to the route, which is the switch (migrate.ts
 * remapAfterClaudePlanSwitch); before that it fails with the one-line fix. What this file needs to know about the old
 * sign-in is one boolean, `usedRemovedSignIn`, which the migration that deleted it supplies.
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
		...plan.tiers.map((change) => `${change.tier} tier: ${change.from} -> ${change.to}`),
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

export interface OfferClaudePlanRemapOptions {
	/** The machine used Relay's removed Claude Pro/Max sign-in (from the migration that deleted it). */
	usedRemovedSignIn: boolean;
	/** A person is at this terminal. */
	interactive: boolean;
	/** The Claude plan route is on (claudePlanSwitch). */
	routeActive: boolean;
	/** Claude Code is signed in to claude.ai (readClaudeAuthStatus plus claudePlanCredentialProblem). */
	claudeCodeSignedIn: () => Promise<boolean>;
	settings: RemapSettings;
	/** The yes-or-no question; anything but true is no. */
	ask: (question: string, changes: string[]) => Promise<boolean | undefined>;
}

export type ClaudePlanRemapOutcome =
	| { kind: "remapped"; changes: string[] }
	| { kind: "declined" }
	| { kind: "skipped"; reason: "not_used" | "not_interactive" | "route_off" | "not_signed_in" | "nothing_to_change" };

export const CLAUDE_PLAN_REMAP_QUESTION = `Use the ${CLAUDE_PLAN_PROVIDER_NAME} (your Claude Code sign-in) for the Claude models Relay's removed Claude sign-in ran?`;

/** Asks once, at a terminal, before any saved choice moves from anthropic/<id> to claude-plan/<id>. */
export async function offerClaudePlanRemap(options: OfferClaudePlanRemapOptions): Promise<ClaudePlanRemapOutcome> {
	if (!options.usedRemovedSignIn) return { kind: "skipped", reason: "not_used" };
	if (!options.interactive) return { kind: "skipped", reason: "not_interactive" };
	if (!options.routeActive) return { kind: "skipped", reason: "route_off" };
	const plan = planClaudePlanRemap(options.settings);
	const changes = describeClaudePlanRemap(plan);
	if (changes.length === 0) return { kind: "skipped", reason: "nothing_to_change" };
	if (!(await options.claudeCodeSignedIn().catch(() => false))) return { kind: "skipped", reason: "not_signed_in" };
	if ((await options.ask(CLAUDE_PLAN_REMAP_QUESTION, changes)) !== true) return { kind: "declined" };
	applyClaudePlanRemap(options.settings, plan);
	return { kind: "remapped", changes };
}
