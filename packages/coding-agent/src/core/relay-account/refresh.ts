/**
 * Fetch the account's team and plan, and remember the answer.
 *
 * The one place the client and the cache meet, so that every caller gets the same
 * behaviour on every outcome and none of them has to decide what a 401 means.
 *
 * Never throws, like everything else on this path, and never has a caller who is
 * obliged to do something about the result.
 *
 * WHO CALLS IT, and the list is short on purpose. Exactly two places: the moment
 * after a sign-in succeeds, and `/relay` when the user asks. Nothing calls it at
 * startup, on a render, on a turn, or on a timer.
 *
 * A background refresh at launch would be defensible — nothing gates on the
 * answer, so it would not BE a licence check — but "the CLI never phones home to
 * check a licence" is a promise people read as being about the traffic, not the
 * branch. So the traffic only happens when a person asked for the answer or just
 * did the thing that produces one. The TTL in entitlements-store.ts exists to stop
 * `/relay status` re-asking, not to schedule anything.
 */

import { type EntitlementsPorts, fetchEntitlements } from "./entitlements.js";
import {
	type CachedEntitlements,
	sameEntitlementsCacheOwner,
	saveCachedEntitlements,
	toCachedEntitlements,
} from "./entitlements-store.js";
import { loadRelayAccount, type RelayAccount } from "./store.js";

export type EntitlementsRefresh =
	/**
	 * The answer arrived. `cached` is absent when it could not be attributed to an
	 * account and so was deliberately not written — see entitlementsCacheOwnerKey.
	 */
	| { kind: "granted"; cached?: CachedEntitlements }
	| { kind: "unauthorized" }
	| { kind: "unreachable"; detail: string }
	| { kind: "no-account" };

export interface RefreshPaths {
	accountPath?: string;
	entitlementsPath?: string;
}

/**
 * Ask, then write.
 *
 * A 401 deliberately LEAVES THE CACHE ALONE. The token is dead, but the team the
 * cache records was true when it was written and is still the last thing anyone
 * knew — so it keeps being displayed, with its age, exactly as it would be on a
 * plane. Only an explicit sign-out throws it away, because only a sign-out means
 * "this machine is not that account's any more".
 *
 * The token goes to `account.server` and nowhere else. Not to RELAY_SERVER: the
 * environment can say something different from the origin that minted this token,
 * and a bearer token forwarded to a host that did not issue it is a leaked
 * credential however innocent the reason.
 */
export async function refreshRelayEntitlements(
	ports: EntitlementsPorts,
	signal?: AbortSignal,
	paths: RefreshPaths = {},
): Promise<EntitlementsRefresh> {
	const readAccount = (): RelayAccount | undefined =>
		paths.accountPath ? loadRelayAccount(paths.accountPath) : loadRelayAccount();

	const account = readAccount();
	if (!account) return { kind: "no-account" };

	const outcome = await fetchEntitlements({ server: account.server, token: account.token }, ports, signal);
	if (outcome.kind === "unauthorized") return { kind: "unauthorized" };
	if (outcome.kind === "unreachable") return { kind: "unreachable", detail: outcome.detail };

	// The account can change under a request that is still in flight — a sign-out, or
	// a sign-in as somebody else. This lookup outlives the screen that started it
	// (see relay-sign-in-flow.ts), so the record is re-read before the write: a cache
	// for an account this machine no longer has must never reach the disk.
	const current = readAccount();
	if (!current || !sameEntitlementsCacheOwner(current, account)) {
		return { kind: "no-account" };
	}

	const cached = toCachedEntitlements(account, outcome.entitlement);
	// An account the server named nobody for gets its answer shown now and cached
	// never. See entitlementsCacheOwnerKey.
	if (!cached) return { kind: "granted", cached: undefined };
	try {
		if (paths.entitlementsPath) saveCachedEntitlements(cached, paths.entitlementsPath);
		else saveCachedEntitlements(cached);
	} catch {
		// A cache that could not be written is a cache that will be refetched. It is
		// not a failure the user needs to hear about, and it changes nothing.
	}
	return { kind: "granted", cached };
}
