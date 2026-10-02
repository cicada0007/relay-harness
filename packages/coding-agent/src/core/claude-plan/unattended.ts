/**
 * Where the Claude plan route behaves differently from a key-billed provider: unattended use needs an opt-in, dollar
 * figures are estimates, and extension hooks on provider requests never see Claude Code's requests.
 */
import type { Api, Model } from "@relay/ai";
import { CLAUDE_PLAN_PROVIDER } from "./provider.js";

/** How cost is labelled wherever a claude-plan figure is shown: the person pays through their Claude plan. */
export const CLAUDE_PLAN_COST_LABEL = "estimate at API list price";

export const CLAUDE_PLAN_UNATTENDED_REFUSED =
	"Unattended use of the Claude plan is off: autonomous mode, /unattended and relay queue on a Claude plan model count against your plan's limits, so they run only with claude.allowUnattended set to true in your settings.";

/** A claude-plan model, or a `provider/id` name of one. */
export function isClaudePlanModel(model: Pick<Model<Api>, "provider"> | string | undefined): boolean {
	if (model === undefined) return false;
	return typeof model === "string"
		? model.startsWith(`${CLAUDE_PLAN_PROVIDER}/`)
		: model.provider === CLAUDE_PLAN_PROVIDER;
}

/**
 * Whether a queue task runs on the Claude plan route, said before the run loads its models (the contract): the task's
 * own model when it names one, else the saved default model's provider.
 */
export function taskRunsOnClaudePlan(
	taskModel: string | undefined,
	settings: { getDefaultProvider(): string | undefined },
): boolean {
	return taskModel !== undefined
		? isClaudePlanModel(taskModel)
		: settings.getDefaultProvider() === CLAUDE_PLAN_PROVIDER;
}

/**
 * The one-line refusal for an unattended run (autonomous, /unattended, a queue) on a claude-plan model, or undefined
 * when it may run: another provider, or `claude.allowUnattended` is true. Interactive use never asks.
 */
export function claudePlanUnattendedRefusal(
	models: readonly (Pick<Model<Api>, "provider"> | string | undefined)[],
	settings: { getClaudeAllowUnattended(): boolean },
): string | undefined {
	if (!models.some(isClaudePlanModel)) return undefined;
	return settings.getClaudeAllowUnattended() ? undefined : CLAUDE_PLAN_UNATTENDED_REFUSED;
}

const PROVIDER_REQUEST_HOOKS = ["before_provider_request", "after_provider_response"] as const;

/**
 * A warning when extensions hook provider requests while a claude-plan model is active: Claude Code sends those
 * requests itself, so the hooks (Agent onPayload / onResponse) never run for them.
 */
export function claudePlanExtensionHookWarning(
	model: Pick<Model<Api>, "provider"> | undefined,
	runner: { hasHandlers(event: string): boolean },
): string | undefined {
	if (!isClaudePlanModel(model)) return undefined;
	const hooked = PROVIDER_REQUEST_HOOKS.filter((event) => runner.hasHandlers(event));
	if (hooked.length === 0) return undefined;
	return `Extensions here listen for ${hooked.join(" and ")}, but Claude plan models send their requests through Claude Code, so those hooks do not run for them.`;
}
