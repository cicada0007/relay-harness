import { existsSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.js";

/*
 * RELAY'S CLAUDE PRO/MAX SIGN-IN IS REMOVED (0.6.103). It signed in with Claude Code's own OAuth client and presented
 * itself to Anthropic as Claude Code. Relay no longer does either: Claude runs on an Anthropic API key, Bedrock or
 * OpenRouter, or, while RELAY_CLAUDE_PLAN=1, on the Claude plan route through Claude Code (claude-plan/). On first
 * start a stored sign-in is deleted (claude-plan/migrate.ts).
 */

/** Subscription sign-ins `/login`, first run and the panel never start, even if an extension registers one. */
export const RETIRED_SIGN_INS: ReadonlySet<string> = new Set(["anthropic"]);

/**
 * The one-line fix, said wherever the removed sign-in is asked for. The once-only notice after the migration adds the
 * Claude plan route while it is on (claude-plan/migrate.ts anthropicSignInRemovedNotice).
 */
export const ANTHROPIC_SIGN_IN_REMOVED =
	"Relay's Claude Pro/Max sign-in has been removed. Use an Anthropic API key (/login), Bedrock or OpenRouter.";

/** Why an Anthropic model cannot run on a machine that used the removed sign-in and has no other Anthropic credential. */
export const ANTHROPIC_SIGN_IN_REMOVED_REASON =
	"needs an Anthropic API key (/login), Bedrock or OpenRouter: Relay's Claude Pro/Max sign-in has been removed";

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
