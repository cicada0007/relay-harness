/**
 * The names and codes of Relay's anonymous usage counts (D-72), and the small classifications that turn what a screen
 * already knows into one of them. The wire format is relayevals.com's closed schema: a name from the list, a code of
 * capitals and underscores, a whole number. Nothing here reads or sends anything.
 */

import { type AssistantMessage, classifyStreamFailure, isContextOverflow, type StreamFailureKind } from "@relay/ai";

/** Every blocker code, in the order of the site's groups. The INSTALL_ ones are the installer's, sent by Relay. */
export const BLOCKER_CODES = [
	"INSTALL_NODE_MISSING",
	"INSTALL_DOWNLOAD",
	"INSTALL_CHECKSUM",
	"INSTALL_NPM_FAILED",
	"INSTALL_BROKEN",
	"INSTALL_NOT_ON_PATH",
	"INSTALL_CANCELLED",
	"ONBOARDING_LEFT",
	"ONBOARDING_NOT_NOW",
	"ONBOARDING_CONNECT_FAILED",
	"PROVIDER_CHECK_FAILED",
	"UPDATE_FAILED",
	"UPDATE_UNSUPPORTED",
	"DAEMON_START_FAILED",
	"NODE_TOO_OLD",
	"NO_MODEL",
	"MODEL_NOT_FOUND",
	"NO_CREDENTIAL",
	"PROVIDER_AUTH",
	"PROVIDER_RATE_LIMIT",
	"PROVIDER_QUOTA",
	"PROVIDER_OVERLOADED",
	"PROVIDER_SERVER_ERROR",
	"PROVIDER_INVALID_REQUEST",
	"PROVIDER_REFUSAL",
	"PROVIDER_CONTEXT_TOO_LONG",
	"PROVIDER_NETWORK",
	"CLAUDE_SIGNIN_LOGIN_FAILED",
	"CLAUDE_SIGNIN_NOT_SIGNED_IN",
	"CLAUDE_SIGNIN_NO_TERMINAL",
	"CLAUDE_SIGNIN_WRONG_CREDENTIAL",
	"CHATGPT_SIGNIN_FAILED",
	"CLI_CRASH",
	"DAEMON_CRASH",
	"WORKER_DIED",
	"DAEMON_RECONNECT_FAILED",
	"SIGNIN_UNREACHABLE",
	"SIGNIN_EXPIRED",
	"SIGNIN_DENIED",
	"QUEUE_REFUSED",
	"TASK_PARKED",
	"MCP_SIGNIN_FAILED",
	"MCP_UNREACHABLE",
] as const;

export type BlockerCode = (typeof BLOCKER_CODES)[number];

/**
 * The names Relay sends. `relay.installed` is the installer's, which since decision 6 (30 Oct 2026) leaves it for Relay
 * to send rather than sending it itself.
 */
export type CountName =
	| "relay.installed"
	| "relay.hello"
	| "relay.first_run.step"
	| "relay.first_run.end"
	| "relay.first_reply"
	| "relay.day"
	| "relay.spend"
	| "relay.blocked"
	| "relay.gate"
	| "relay.signin.started"
	| "relay.signin.finished"
	| "relay.signin.stopped"
	| "relay.task.started"
	| "relay.task.proven"
	| "relay.task.level"
	| "relay.task.stopped";

/**
 * Where a task came from, as `relay.task.started` and `relay.task.proven` say it (the proof events, 30 Oct 2026): the
 * chat (a run the person's open Relay started and holds), an issue relayevals.com's GitHub App handed this machine, or
 * the queue (everything else: `relay queue run`, the daemon, a schedule, relayevals.com's Run).
 */
export type TaskSourceCode = "CHAT" | "QUEUE" | "GITHUB";

/** Whose side an honest stop is on, as `relay.task.stopped` says it: the task view's `StopWhose`, upper-cased. */
export type StopSideCode = "RELAY" | "AGENTS" | "PROVIDER" | "REPO" | "YOU" | "UNKNOWN";

/** A stop's side (`StopWhose`, E6) as its code; a stop that does not say is UNKNOWN. */
export function stopSideCode(whose: string | undefined): StopSideCode {
	switch (whose) {
		case "relay":
			return "RELAY";
		case "agents":
			return "AGENTS";
		case "provider":
			return "PROVIDER";
		case "repo":
			return "REPO";
		case "you":
			return "YOU";
		default:
			return "UNKNOWN";
	}
}

/** A proof level ("L1".."L3") as the whole number the proof events carry, or undefined for anything else. */
export function proofLevelValue(level: string | undefined): 1 | 2 | 3 | undefined {
	return level === "L1" ? 1 : level === "L2" ? 2 : level === "L3" ? 3 : undefined;
}

export type FirstRunStepCode = "CONNECT" | "CHOOSE" | "CAP" | "RELAY" | "READY";
export type FirstRunEndCode = "COMPLETED" | "NOT_NOW" | "LEFT" | "ERROR";
export type GateCode = "HEADS_UP" | "REMINDER" | "ASKED" | "NOT_NOW";
export type SignInReasonCode = "SPEND_GATE" | "HEADS_UP" | "GRACE" | "FIRST_RUN" | "LOGIN";
export type HowTheyPay = "CLAUDE_PLAN" | "CHATGPT_PLAN" | "API_KEY" | "OTHER" | "NONE";

/** The spend milestones, in dollars. */
export const SPEND_MILESTONES = [1, 5, 10, 15, 20, 50, 100] as const;

/** The highest milestone at or under `totalUsd`, or 0 below the first. */
export function highestMilestone(totalUsd: number): number {
	let reached = 0;
	for (const milestone of SPEND_MILESTONES) {
		if (Number.isFinite(totalUsd) && totalUsd + 1e-9 >= milestone) reached = milestone;
	}
	return reached;
}

/** A first-run step as the site names it. */
/**
 * A first-run step's code. The redesign's steps (30 Oct 2026) count under the site's existing codes, whose list is
 * closed: connecting the agents is CONNECT, and the repo and its rules, both after the AI, are READY.
 */
export function firstRunStepCode(
	step: "connect" | "choose" | "cap" | "relay" | "ready" | "agents" | "repo" | "prefs",
): FirstRunStepCode {
	switch (step) {
		case "agents":
			return "CONNECT";
		case "repo":
		case "prefs":
			return "READY";
		case "connect":
			return "CONNECT";
		case "choose":
			return "CHOOSE";
		case "cap":
			return "CAP";
		case "relay":
			return "RELAY";
		case "ready":
			return "READY";
	}
}

/** A device sign-in's reason (DeviceLoginReason), as the site names it. */
export function signInReasonCode(
	reason: "spend-gate" | "heads-up" | "grace" | "first-run" | "login",
): SignInReasonCode {
	switch (reason) {
		case "spend-gate":
			return "SPEND_GATE";
		case "heads-up":
			return "HEADS_UP";
		case "grace":
			return "GRACE";
		case "first-run":
			return "FIRST_RUN";
		case "login":
			return "LOGIN";
	}
}

/**
 * Providers whose own API key is the way in. Anything else with a key (a gateway such as OpenRouter, a cloud such as
 * Bedrock, a provider from models.json) is OTHER.
 */
const API_KEY_PROVIDERS = new Set([
	"anthropic",
	"openai",
	"google",
	"xai",
	"mistral",
	"groq",
	"cerebras",
	"deepseek",
	"zai",
	"minimax",
	"minimax-cn",
	"moonshotai",
	"moonshotai-cn",
	"kimi-coding",
	"fireworks",
	"xiaomi",
]);

/** What `howTheyPay` needs of the model registry. */
export interface PayRegistry {
	hasConfiguredAuth(model: { provider: string }): boolean;
	getUnavailableReason(model: { provider: string; id: string }): string | undefined;
	getProviderAuthStatus(provider: string): { configured: boolean; source?: string };
	readonly authStorage: { get(provider: string): { type: string } | undefined };
}

/** How the person pays for the model in use: the code `relay.day` carries. */
export function howTheyPay(model: { provider: string; id: string } | undefined, registry: PayRegistry): HowTheyPay {
	try {
		if (!model || !registry.hasConfiguredAuth(model) || registry.getUnavailableReason(model)) return "NONE";
		if (model.provider === "claude-plan") return "CLAUDE_PLAN";
		if (model.provider === "openai-codex") return "CHATGPT_PLAN";
		if (!API_KEY_PROVIDERS.has(model.provider)) return "OTHER";
		const status = registry.getProviderAuthStatus(model.provider);
		if (status.source === "environment" || status.source === "runtime") return "API_KEY";
		if (status.source === "stored") {
			return registry.authStorage.get(model.provider)?.type === "api_key" ? "API_KEY" : "OTHER";
		}
		return "OTHER";
	} catch {
		return "OTHER";
	}
}

const PROVIDER_KIND_CODES: Record<StreamFailureKind, BlockerCode | undefined> = {
	refusal: "PROVIDER_REFUSAL",
	safety: "PROVIDER_REFUSAL",
	overloaded: "PROVIDER_OVERLOADED",
	rate_limit: "PROVIDER_RATE_LIMIT",
	quota: "PROVIDER_QUOTA",
	server_error: "PROVIDER_SERVER_ERROR",
	auth: "PROVIDER_AUTH",
	invalid_request: "PROVIDER_INVALID_REQUEST",
	malformed_response: "PROVIDER_SERVER_ERROR",
	unknown: undefined,
};

const NETWORK_ERROR =
	/\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_[A-Z_]+)\b|fetch failed|network|socket hang up|timed? ?out|connection (?:error|refused|reset|closed)/i;

/**
 * The blocker for a turn that ended on an error, after its retries: too long first (it is decided before the provider's
 * kind, which reads a too-long request as an invalid one), then the provider's own kind when it recorded one, then the
 * message's words. Undefined for an error that is not the provider's (an aborted run is not an error).
 */
export function providerBlocker(message: AssistantMessage, contextWindow?: number): BlockerCode | undefined {
	if (message.stopReason !== "error") return undefined;
	if (isContextOverflow(message, contextWindow)) return "PROVIDER_CONTEXT_TOO_LONG";
	const recorded = message.diagnostics?.find((diagnostic) => diagnostic.type === "provider_stream_failure")?.details
		?.kind;
	if (typeof recorded === "string" && recorded in PROVIDER_KIND_CODES) {
		const code = PROVIDER_KIND_CODES[recorded as StreamFailureKind];
		if (code) return code;
	}
	const text = message.errorMessage ?? "";
	const status = /(?:^|\b)([45]\d\d)\b/u.exec(text)?.[1];
	const kind = classifyStreamFailure(text, status === undefined ? undefined : Number(status));
	return PROVIDER_KIND_CODES[kind] ?? (NETWORK_ERROR.test(text) ? "PROVIDER_NETWORK" : "PROVIDER_SERVER_ERROR");
}

/** A Claude plan sign-in failure's code, from the typed error the sign-in throws (ClaudePlanAuthErrorCode). */
export function claudeSignInBlocker(code: string | undefined): BlockerCode {
	switch (code) {
		case "not_signed_in":
			return "CLAUDE_SIGNIN_NOT_SIGNED_IN";
		case "no_terminal":
			return "CLAUDE_SIGNIN_NO_TERMINAL";
		case "wrong_credential":
			return "CLAUDE_SIGNIN_WRONG_CREDENTIAL";
		default:
			return "CLAUDE_SIGNIN_LOGIN_FAILED";
	}
}

/** A Relay device sign-in that ended without linking: why, as the site names it. */
export function relaySignInBlocker(
	outcome:
		| { kind: "rejected" | "rate-limited" | "unreachable" }
		| { kind: "expired" | "denied" }
		| { kind: "error"; cause?: "transport" | "already-claimed" | "server" },
): BlockerCode {
	switch (outcome.kind) {
		case "expired":
			return "SIGNIN_EXPIRED";
		case "denied":
		case "rejected":
			return "SIGNIN_DENIED";
		case "error":
			return outcome.cause === "already-claimed" ? "SIGNIN_DENIED" : "SIGNIN_UNREACHABLE";
		default:
			return "SIGNIN_UNREACHABLE";
	}
}
