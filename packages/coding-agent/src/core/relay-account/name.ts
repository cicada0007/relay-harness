/**
 * THE NAME A SIGNED-IN PERSON IS SHOWN BY (plan.md item 14, 17 Nov 2026).
 *
 * A GitHub sign-in has always come back with the GitHub login, and the chat shows it as `@login` on the status line and
 * in the banner's greeting. A Google or Agent ID sign-in has none, so those people saw no name at all. The site now
 * sends a display name with the sign-in and with the plan (`display_name`); this is the one place that picks which to
 * show, so the status line, the banner and `relay plans` agree:
 *
 *     the GitHub login  →  the name given at sign-in  →  the name in the plan's answer  →  none, as before
 *
 * Reads files only (account.json and plan.json), never the network.
 *
 * **Amendment, 25 Nov 2026 (the TUI craft spec §2.7 and §3.4, decision 28).** A greeting says the person's first name
 * and nothing else: "Good morning, Sathwik." It replaces the "@Maya Rao" rule. The name the person gave comes first
 * there (a GitHub login is a handle, not a name), and only its first word is said.
 */

import { getAgentDir } from "../../config.js";
import { cachedPlan } from "./plan.js";
import { loadRelayAccount, relayAccountPath } from "./store.js";

/** The person's name without the "@", or null when signed out or the site never said one. */
export function signedInName(agentDir: string = getAgentDir(), now: number = Date.now()): string | null {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined) return null;
	if (account.githubLogin) return account.githubLogin;
	if (account.displayName) return account.displayName;
	return cachedPlan(agentDir, now).plan.displayName ?? null;
}

/**
 * "Sathwik" of "Sathwik R", "maya" of the login "maya", "sam" of "sam@example.com": the first word, as a greeting says
 * it. Undefined when there is no name.
 */
export function firstName(name: string | null | undefined): string | undefined {
	const word = name?.trim().split(/\s+/u)[0]?.split("@")[0]?.trim();
	return word ? word : undefined;
}

/**
 * The name a greeting uses: the first word of the name the person gave at sign-in or in the plan, else the GitHub
 * login. Undefined when signed out or the site never said one.
 */
export function greetingName(agentDir: string = getAgentDir(), now: number = Date.now()): string | undefined {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined) return undefined;
	return firstName(account.displayName ?? cachedPlan(agentDir, now).plan.displayName ?? account.githubLogin);
}
