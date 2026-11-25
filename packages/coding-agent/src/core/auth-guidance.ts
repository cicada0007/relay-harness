/**
 * What a person reads when no AI is connected, none is chosen, or a sign-in stopped working: one plain sentence and the
 * next thing to type. It used to say "No API key found for the selected model. Use /login to log into a provider via
 * OAuth or API key. See:" and two file paths inside the installed package, which is the first thing a new person met
 * when they typed before connecting an AI (24 Oct 2026, the customer-journey plan). No message here names a file,
 * a stack or an internal word; `test/first-session-errors.test.ts` checks.
 */

import { APP_NAME } from "../config.js";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "./provider-display-names.js";

const UNKNOWN_PROVIDER = "unknown";

/** Plain names for the subscription routes, which have no entry in the built-in list. */
const SUBSCRIPTION_DISPLAY_NAMES: Record<string, string> = {
	"claude-plan": "Claude",
	"openai-codex": "ChatGPT",
	"github-copilot": "GitHub Copilot",
};

/** The next step for a person with no AI connected, or one whose sign-in stopped working. */
export const CONNECT_HINT = "Type /login to connect Claude, ChatGPT or an API key.";
export const LOGIN_RECOVERY_MESSAGE = "Type /login to sign in again.";

/** The name a person knows a provider by. */
export function providerDisplayName(provider: string): string {
	return SUBSCRIPTION_DISPLAY_NAMES[provider] ?? BUILT_IN_PROVIDER_DISPLAY_NAMES[provider] ?? provider;
}

export function getProviderLoginHelp(): string {
	return CONNECT_HINT;
}

/** Said when the person is signed in but Relay's own models have not answered this machine yet. */
export const RELAY_MODELS_NO_ANSWER =
	"Relay's own models have not answered yet. Wait a moment and the chat switches to them, or type /login to connect Claude, ChatGPT or an API key.";

/** Said once when the chat moves onto Relay's own models after they answer late. */
export const RELAY_MODELS_READY_LINE = "Relay's own models are ready, paid from your credits. Type a task to start.";

/** How every "no AI" message starts, so a message from another process is still known for one. */
const NO_MODELS_LEAD = "No AI connected yet.";

/**
 * "No AI connected yet. Type /login …". When Relay's own models are on for the account (20 Nov 2026) it names them too:
 * with no credits, the command that adds some; with credits, /model.
 */
export function formatNoModelsAvailableMessage(
	options: { relayModels?: "off" | "ready" | "needs-credits" | "no-answer" } = {},
): string {
	// Signed in, and Relay's own models have not answered yet: that is not "no AI" (25 Nov 2026).
	if (options.relayModels === "no-answer") return RELAY_MODELS_NO_ANSWER;
	const relay =
		options.relayModels === "needs-credits"
			? ` Or use Relay's own models, no key needed: add credits with ${APP_NAME} topup.`
			: options.relayModels === "ready"
				? " Or type /model to use Relay's own models, no key needed."
				: "";
	return `${NO_MODELS_LEAD} ${CONNECT_HINT}${relay}`;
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
	return message?.startsWith(`${NO_MODELS_LEAD} ${CONNECT_HINT}`) === true;
}

export function formatNoModelSelectedMessage(): string {
	return `No AI chosen yet. Type /model to choose one, or ${CONNECT_HINT.charAt(0).toLowerCase()}${CONNECT_HINT.slice(1)}`;
}

export function formatNoApiKeyFoundMessage(provider: string): string {
	if (provider === UNKNOWN_PROVIDER) return formatNoModelsAvailableMessage();
	return `${providerDisplayName(provider)} is not connected yet. Type /login to connect it, or /model to choose another AI.`;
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
