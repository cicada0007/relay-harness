/**
 * What a person reads when no AI is connected, none is chosen, or a sign-in stopped working: one plain sentence and the
 * next thing to type. It used to say "No API key found for the selected model. Use /login to log into a provider via
 * OAuth or API key. See:" and two file paths inside the installed package, which is the first thing a new person met
 * when they typed before connecting an AI (24 Oct 2026, the customer-journey plan). No message here names a file,
 * a stack or an internal word; `test/first-session-errors.test.ts` checks.
 */

import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "./provider-display-names.js";

const UNKNOWN_PROVIDER = "unknown";

/** Plain names for the subscription routes, which have no entry in the built-in list. */
const SUBSCRIPTION_DISPLAY_NAMES: Record<string, string> = {
	"claude-plan": "Claude",
	"openai-codex": "ChatGPT",
	"github-copilot": "GitHub Copilot",
};

/** The next step for a person with no AI connected, or one whose sign-in stopped working. */
export const CONNECT_HINT = "Type /connect to connect Claude, ChatGPT or an API key.";
export const LOGIN_RECOVERY_MESSAGE = "Type /connect to sign in again.";

/** The name a person knows a provider by. */
export function providerDisplayName(provider: string): string {
	return SUBSCRIPTION_DISPLAY_NAMES[provider] ?? BUILT_IN_PROVIDER_DISPLAY_NAMES[provider] ?? provider;
}

export function getProviderLoginHelp(): string {
	return CONNECT_HINT;
}

export function formatNoModelsAvailableMessage(): string {
	return `No AI connected yet. ${CONNECT_HINT}`;
}

/**
 * Whether a model fallback message is the "no models available" warning.
 *
 * That warning is a claim about current state (no model could be resolved), so
 * consumers must re-check it against the live session before showing it; the
 * other fallback variants ("Could not restore model X. Using Y") are one-time
 * startup notices that stay valid.
 */
export function isNoModelsAvailableMessage(message: string | undefined): boolean {
	return message === formatNoModelsAvailableMessage();
}

export function formatNoModelSelectedMessage(): string {
	return `No AI chosen yet. Type /model to choose one, or ${CONNECT_HINT.charAt(0).toLowerCase()}${CONNECT_HINT.slice(1)}`;
}

export function formatNoApiKeyFoundMessage(provider: string): string {
	if (provider === UNKNOWN_PROVIDER) return formatNoModelsAvailableMessage();
	return `${providerDisplayName(provider)} is not connected yet. Type /connect to connect it, or /model to choose another AI.`;
}

export function formatAuthenticationFailedMessage(provider: string): string {
	return `${providerDisplayName(provider)} did not accept your sign-in; it may have expired, or the network may be down. ${LOGIN_RECOVERY_MESSAGE}`;
}

export function isLikelyAuthenticationError(message: string): boolean {
	return (
		/\b(401|403)\b/i.test(message) ||
		/unauthorized|forbidden|invalid[_ -]?api[_ -]?key|api key.*invalid/i.test(message) ||
		/authentication failed|invalid authentication|missing authentication/i.test(message) ||
		/(expired|invalid) token|token expired|access denied|permission denied/i.test(message)
	);
}

export function addLoginGuidanceToAuthError(message: string): string {
	if (/\/(login|connect)\b/.test(message)) {
		return message;
	}
	return `${message}\n\n${LOGIN_RECOVERY_MESSAGE}`;
}
