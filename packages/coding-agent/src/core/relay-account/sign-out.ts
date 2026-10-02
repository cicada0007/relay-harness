/**
 * Signing out, as one function: the local half.
 *
 * No UI, no strings the user sees, no clock, no network. The caller decides what to
 * say; this decides what is on disk afterwards, and a test can reach it without a
 * terminal.
 *
 * Nothing calls this directly to sign a person out. logout.ts asks the server to
 * revoke the machine's token first and then calls this whatever the answer was, so
 * the network stays out of this file and no sign-out can forget the server.
 */

import { dirname, join } from "node:path";
import { clearPlanCache } from "./plan.js";
import { clearRelayAccount, isRelayAccountLinked, loadExpiredRelaySignIn, relayAccountPath } from "./store.js";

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
	if (!isRelayAccountLinked(accountPath)) {
		// An expired sign-in is already signed out; signing out forgets that it was ever there.
		if (loadExpiredRelaySignIn(accountPath)) clearRelayAccount(accountPath);
		return { kind: "not-signed-in" };
	}
	clearRelayAccount(accountPath);
	/* AND THE PLAN GOES WITH IT (D-63). The cached answer is about the account
	   that just left, so keeping it would let a signed-out machine — or the next
	   account signed in on it — run for an hour on somebody else's plan. The
	   cache checks whose it is as well, but the file is the account's and is
	   deleted with it. `relayAccountPath` is <agentDir>/relay-account/account.json,
	   so the agent directory is two levels up. */
	clearPlanCache(join(dirname(dirname(accountPath)), "plan.json"));
	return { kind: "signed-out" };
}
