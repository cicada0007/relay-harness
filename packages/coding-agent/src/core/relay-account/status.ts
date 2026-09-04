/**
 * Everything `/relay status` and `/relay refresh` DO, minus the printing.
 *
 * Lifted out of interactive-mode.ts for the same reason sign-out.ts was: inside a
 * 9,000-line TUI method, nothing could reach this and so nothing failed when it
 * broke. Two wirings in particular were correct by inspection and pinned by
 * nothing, and both send the reader to the wrong host when they go:
 *
 *   - The unreachable note names the ACCOUNT'S OWN server, because that is where
 *     the request went. RELAY_SERVER may say something else entirely, and naming
 *     that instead tells somebody to go and check a host nothing was asked of.
 *   - The status block is handed the ambient origin, and only so that a
 *     disagreement between the two can be STATED. Drop it and the block silently
 *     describes one server while a sign-in would go to another.
 *
 * No screen, no theme, no strings that depend on a terminal. In go the ports, the
 * environment and (in a test) the paths; out come rows to render and at most one
 * calm line above them. It never throws and it has no failure the user must resolve.
 */

import { relayServerOrigin } from "./constants.js";
import type { EntitlementsPorts } from "./entitlements.js";
import { isEntitlementsCacheStale, loadCachedEntitlements } from "./entitlements-store.js";
import { type RefreshPaths, refreshRelayEntitlements } from "./refresh.js";
import { loadRelayAccount } from "./store.js";
import { describeRelayAccount, type RelayAccountStatus } from "./summary.js";

export interface RelayStatusRequest {
	/** `refresh` always asks the server; `status` asks only when the cache is old. */
	command: "status" | "refresh";
	ports: EntitlementsPorts;
	/** Where a NEW sign-in would go. Read here rather than in summary.ts, which has no env. */
	env?: NodeJS.ProcessEnv;
	/**
	 * Whether this machine reports what its sessions cost.
	 *
	 * Handed in for the same reason `env` is: this module and summary.ts both
	 * describe state rather than owning it, and the settings store lives with
	 * the caller. Absent means the status block describes the default.
	 */
	usageReporting?: boolean;
	paths?: RefreshPaths;
}

export interface RelayAccountStatusView {
	status: RelayAccountStatus;
	/**
	 * One line above the rows, or none. A statement of what could not be learned —
	 * never a task, never something that stops the block below it from printing.
	 */
	note?: string;
}

/**
 * Ask if it is worth asking, then describe whatever is known either way.
 *
 * The clock comes from the ports, which already carry one, so the ages this
 * renders and the staleness it decides on can never disagree.
 */
export async function resolveRelayAccountStatus(request: RelayStatusRequest): Promise<RelayAccountStatusView> {
	const paths = request.paths ?? {};
	const account = loadRelayAccount(paths.accountPath);
	let note: string | undefined;

	if (account) {
		const cached = loadCachedEntitlements(account, paths.entitlementsPath);
		if (request.command === "refresh" || isEntitlementsCacheStale(cached, request.ports.now())) {
			const outcome = await refreshRelayEntitlements(request.ports, undefined, paths);
			if (outcome.kind === "unauthorized") {
				note = "This machine's sign-in is no longer valid. Run /account login to link it again.";
			} else if (outcome.kind === "unreachable") {
				// The account's own server, because that is the host the token went to.
				const asked = account.server || relayServerOrigin(request.env);
				note = `Could not reach ${asked} (${outcome.detail}). Showing what this machine already knew.`;
			}
		}
	}

	// Re-read: a refresh that landed has just rewritten the cache, and the block
	// must show what was fetched rather than what was there before it was asked.
	const current = loadRelayAccount(paths.accountPath);
	const cached = current ? loadCachedEntitlements(current, paths.entitlementsPath) : undefined;
	const status = describeRelayAccount(current, cached, request.ports.now(), {
		// Handed in only so a disagreement can be named. Nothing prefers one over
		// the other, and neither one is treated as a fault.
		ambientServer: relayServerOrigin(request.env),
		...(request.usageReporting === undefined ? {} : { usageReporting: request.usageReporting }),
	});
	return note === undefined ? { status } : { status, note };
}
