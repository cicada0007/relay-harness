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

/** "@maya", or "@Maya Rao" for a name with a space: as the canvas draws it. Undefined when there is no name. */
export function atName(name: string | null | undefined): string | undefined {
	return name ? `@${name}` : undefined;
}
