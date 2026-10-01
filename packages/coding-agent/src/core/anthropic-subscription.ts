import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.js";
import type { AuthCredential, AuthStatus } from "./auth-storage.js";

/**
 * What signing in to Anthropic with a Claude subscription means for a harness like this one. Shown wherever that
 * sign-in is active: in the terminal and in `relay panel`.
 */
export const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage.";

/*
 * RETIRING THE CLAUDE PRO/MAX SIGN-IN (0.6.102). The sign-in presents itself to Anthropic as an old Claude Code release,
 * and Anthropic serves newer models to a sign-in only from a newer Claude Code. That version is never raised: the
 * sign-in takes no new sign-ins, a stored one keeps working on the models it can still run, and the models it cannot
 * run are unavailable on it with the reason below. An Anthropic API key runs every model.
 */

/** Subscription sign-ins `/login`, first run and the panel no longer start. A sign-in already stored keeps working. */
export const RETIRED_SIGN_INS: ReadonlySet<string> = new Set(["anthropic"]);

/** Said where a retired sign-in is asked for anyway. */
export const ANTHROPIC_SIGN_IN_RETIRED =
	"Relay's Claude Pro/Max sign-in is being retired and takes no new sign-ins. Use an Anthropic API key (/login, then an API key), Bedrock or OpenRouter.";

/** Why a model is unavailable on a Claude Pro/Max sign-in. */
export const ANTHROPIC_SIGN_IN_MODEL_REASON =
	"needs an Anthropic API key, Bedrock or OpenRouter (Claude plan sign-in returns in a later release)";

/** The Claude Code version the sign-in reports (packages/ai/src/providers/anthropic.ts). Frozen; never raised. */
const SIGN_IN_CLAUDE_CODE_VERSION = "2.1.75";

/**
 * Anthropic models that a Claude sign-in gets only from a newer Claude Code, and the oldest version that gets each.
 * From Anthropic's refusals: Fable 5.1 (D-60's live test), Opus 5.5 and Sonnet 5.5.
 */
export const SIGN_IN_MIN_CLAUDE_CODE_VERSION: Readonly<Record<string, string>> = {
	"claude-fable-5-1": "2.1.251",
	"claude-opus-5-5": "2.1.280",
	"claude-sonnet-5-5": "2.1.284",
};

function compareVersions(left: string, right: string): number {
	const a = left.split(".").map(Number);
	const b = right.split(".").map(Number);
	for (let index = 0; index < Math.max(a.length, b.length); index++) {
		const difference = (a[index] ?? 0) - (b[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/** Whether a Claude sign-in is refused this Anthropic model id (a dated id such as `claude-opus-5-5-20260901` too). */
export function signInRefusesModel(modelId: string): boolean {
	const base = /^(.*?)(?:-\d{8})?$/.exec(modelId)?.[1] ?? modelId;
	const minimum = SIGN_IN_MIN_CLAUDE_CODE_VERSION[base];
	return minimum !== undefined && compareVersions(SIGN_IN_CLAUDE_CODE_VERSION, minimum) < 0;
}

/**
 * Whether the credential Anthropic requests use is a Claude subscription: a stored sign-in, or `ANTHROPIC_OAUTH_TOKEN`
 * when nothing is stored. A `--api-key` for the run, an API key, or nothing at all is not.
 */
export function isAnthropicSubscriptionCredential(status: AuthStatus, stored: AuthCredential | undefined): boolean {
	if (status.source === "stored") {
		return stored?.type === "oauth";
	}
	return status.source === "environment" && status.label === "ANTHROPIC_OAUTH_TOKEN";
}

/** The one-time notice for a machine that still has the sign-in stored. */
export const ANTHROPIC_SIGN_IN_RETIRING_NOTICE =
	"Relay's Claude Pro/Max sign-in is being retired. It keeps working for current models for now. Fable 5.1, Opus 5.5 and Sonnet 5.5 need an Anthropic API key, Bedrock or OpenRouter.";

const RETIRING_NOTICE_FILE = "anthropic-sign-in-retiring-notice.json";

/**
 * The retirement notice, once per machine: returned the first time it is asked for while a Claude sign-in is stored,
 * and recorded under the agent folder so it is not shown again. Undefined when there is no stored sign-in, or it was
 * shown before.
 */
export function takeAnthropicSignInRetiringNotice(
	stored: AuthCredential | undefined,
	agentDir: string = getAgentDir(),
	now: () => Date = () => new Date(),
): string | undefined {
	if (stored?.type !== "oauth") return undefined;
	const file = join(agentDir, RETIRING_NOTICE_FILE);
	if (existsSync(file)) return undefined;
	try {
		mkdirSync(agentDir, { recursive: true });
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify({ shownAt: now().toISOString() })}\n`, { mode: 0o600 });
		renameSync(temp, file);
	} catch {
		// A record that could not be written means the notice may show again; it still shows now.
	}
	return ANTHROPIC_SIGN_IN_RETIRING_NOTICE;
}
