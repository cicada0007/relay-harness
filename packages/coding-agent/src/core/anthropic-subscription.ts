import { existsSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.js";
import {
	CLAUDE_PLAN_LOGIN_COMMAND,
	CLAUDE_PLAN_PROVIDER,
	type ClaudePlanSwitchOptions,
	isClaudePlanActive,
} from "./claude-plan/provider.js";
import { getModelCatalogCachePath } from "./model-catalog-cache.js";

/*
 * RELAY'S OLD CLAUDE PRO/MAX SIGN-IN IS REMOVED (0.6.103). It signed in with Claude Code's own OAuth client and
 * presented itself to Anthropic as Claude Code. Relay no longer does either. It is replaced by the Claude plan route,
 * which runs through Anthropic's own Claude Code and the person's own Claude Code login (claude-plan/); an Anthropic
 * API key, Bedrock or OpenRouter also work. On first start a stored sign-in is deleted (claude-plan/migrate.ts).
 */

/** Subscription sign-ins `/login`, first run and the panel never start, even if an extension registers one. */
export const RETIRED_SIGN_INS: ReadonlySet<string> = new Set(["anthropic"]);

/**
 * The one-line fix, said wherever the removed sign-in is asked for (a run without a terminal, `-p`, a pasted
 * `sk-ant-oat…` token): the Claude plan route first. anthropicSignInRemovedMessage() picks it while the route is on.
 */
export const ANTHROPIC_SIGN_IN_REMOVED = `Relay's old Claude Pro/Max sign-in has been replaced. Run \`${CLAUDE_PLAN_LOGIN_COMMAND}\` once to keep using your Claude plan. An Anthropic API key (/connect), Bedrock or OpenRouter also work.`;

/** The one-line fix while the Claude plan route is off (RELAY_CLAUDE_PLAN=0, or switched off by the catalogue). */
export const ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN =
	"Relay's Claude Pro/Max sign-in has been removed. Use an Anthropic API key (/connect), Bedrock or OpenRouter.";

/** Why an Anthropic model cannot run on a machine that used the removed sign-in and has no other Anthropic credential. */
export const ANTHROPIC_SIGN_IN_REMOVED_REASON = `has no credential since Relay's old Claude Pro/Max sign-in was replaced: run \`${CLAUDE_PLAN_LOGIN_COMMAND}\` once to keep using your Claude plan, or add an Anthropic API key (/connect), Bedrock or OpenRouter`;

/** The same, once this machine is signed in to the Claude plan: the model's id there. */
export function anthropicSignInSwitchedReason(id: string): string {
	return `has no credential since Relay's old Claude Pro/Max sign-in was replaced: use ${CLAUDE_PLAN_PROVIDER}/${id}, on your Claude plan`;
}

/** The same, while the Claude plan route is off. */
export const ANTHROPIC_SIGN_IN_REMOVED_REASON_WITHOUT_PLAN =
	"needs an Anthropic API key (/connect), Bedrock or OpenRouter: Relay's Claude Pro/Max sign-in has been removed";

/** Whether the Claude plan route is on here; the remote switch is read from the downloaded catalogue by default. */
function claudePlanRouteOn(options: ClaudePlanSwitchOptions): boolean {
	return isClaudePlanActive({
		...(options.env ? { env: options.env } : {}),
		catalogPath: options.catalogPath ?? getModelCatalogCachePath(),
	});
}

/** The one-line fix: the Claude plan route first while it is on, else an API key, Bedrock or OpenRouter. */
export function anthropicSignInRemovedMessage(options: ClaudePlanSwitchOptions = {}): string {
	return claudePlanRouteOn(options) ? ANTHROPIC_SIGN_IN_REMOVED : ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN;
}

/** Why an anthropic/<id> model cannot run after the removed sign-in: the Claude plan route first while it is on. */
export function anthropicSignInRemovedReason(options: ClaudePlanSwitchOptions = {}): string {
	return claudePlanRouteOn(options) ? ANTHROPIC_SIGN_IN_REMOVED_REASON : ANTHROPIC_SIGN_IN_REMOVED_REASON_WITHOUT_PLAN;
}

/** Written under the agent folder when the migration deletes a stored sign-in. */
export const ANTHROPIC_SIGN_IN_REMOVED_FILE = "anthropic-sign-in-removed.json";

const SUBSCRIPTION_TOKEN_PREFIX = "sk-ant-oat";

/** Whether a key is a Claude subscription token (`sk-ant-oat…`), which is not an Anthropic API key. */
export function isAnthropicSubscriptionToken(key: string | undefined): boolean {
	return typeof key === "string" && key.trim().startsWith(SUBSCRIPTION_TOKEN_PREFIX);
}

/**
 * Whether this machine used the removed sign-in: the migration deleted a stored one, or `ANTHROPIC_OAUTH_TOKEN` (which
 * Relay no longer reads) is set. Runs that would have used it fail with the one-line fix rather than "no API key".
 */
export function anthropicSignInWasRemoved(
	agentDir: string = getAgentDir(),
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(env.ANTHROPIC_OAUTH_TOKEN?.trim()) || existsSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE));
}
