/**
 * Signing out, as one function.
 *
 * No UI, no strings the user sees, no clock, no network. The caller decides what to
 * say; this decides what is on disk afterwards, and a test can reach it without a
 * terminal.
 */

import { clearRelayAccount, isRelayAccountLinked, relayAccountPath } from "./store.js";

export type RelaySignOut =
	/** There was an account, and it is gone. */
	| { kind: "signed-out" }
	/** Nothing to do. Not an error: no account is a supported way to run. */
	| { kind: "not-signed-in" };

/**
 * Forget the account.
 *
 * The producer key is deliberately left behind. It is this MACHINE's identity, not
 * the account's, and minting a second one on every sign-out would leave a trail of
 * orphaned devices on the server for one person on one laptop.
 */
export function signOutOfRelay(accountPath: string = relayAccountPath()): RelaySignOut {
	if (!isRelayAccountLinked(accountPath)) return { kind: "not-signed-in" };
	clearRelayAccount(accountPath);
	return { kind: "signed-out" };
}
