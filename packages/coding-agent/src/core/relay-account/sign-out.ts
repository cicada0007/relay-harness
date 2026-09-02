/**
 * Signing out, as one function.
 *
 * Extracted from the `/relay logout` branch in interactive-mode.ts because a
 * sign-out is TWO deletions that must happen together, and the second one is the
 * easy one to lose: dropping account.json is obvious, dropping the cached team is
 * the part a refactor quietly removes. Buried in a 9,000-line TUI method it was
 * unreachable from a test, so nothing failed when it went missing and the previous
 * account's team kept being printed for six hours.
 *
 * No UI, no strings the user sees, no clock, no network. The caller decides what to
 * say; this decides what is on disk afterwards.
 */

import { clearCachedEntitlements, entitlementsPathBesideAccount } from "./entitlements-store.js";
import { clearRelayAccount, isRelayAccountLinked, relayAccountPath } from "./store.js";

export type RelaySignOut =
	/** There was an account, and it is gone — along with everything it explained. */
	| { kind: "signed-out" }
	/** Nothing to do. Not an error: no account is a supported way to run. */
	| { kind: "not-signed-in" };

export interface SignOutPaths {
	accountPath?: string;
	entitlementsPath?: string;
}

/**
 * Forget the account and everything cached about it.
 *
 * The producer key is deliberately left behind. It is this MACHINE's identity, not
 * the account's, and minting a second one on every sign-out would leave a trail of
 * orphaned devices on the server for one person on one laptop.
 *
 * The cache goes, and this is the one place it does. A revoked token leaves it
 * alone — it was true when it was written, and showing it with its age beats showing
 * nothing. A sign-out is different in kind: it says this machine is not that
 * account's any more, so the team it recorded is not this machine's to display.
 */
export function signOutOfRelay(paths: SignOutPaths = {}): RelaySignOut {
	const accountPath = paths.accountPath ?? relayAccountPath();
	const entitlementsPath = paths.entitlementsPath ?? entitlementsPathBesideAccount(accountPath);
	if (!isRelayAccountLinked(accountPath)) return { kind: "not-signed-in" };

	clearRelayAccount(accountPath);
	clearCachedEntitlements(entitlementsPath);
	return { kind: "signed-out" };
}
