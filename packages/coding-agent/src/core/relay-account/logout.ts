/**
 * Signing out, with the server told.
 *
 * sign-out.ts decides what is on disk and never touches the network. This is
 * the step in front of it, and every way of signing out takes it — the
 * terminal's `/account logout`, the panel's Sign out and `relay logout` — so
 * none of them can skip it: ask the account's server to revoke this machine's
 * token, then forget the account here.
 *
 * ── WHY ASK AT ALL ──
 *
 * Deleting account.json deletes this copy of the token and nothing else. The
 * token stays valid on the server until something revokes it, so a copy in a
 * backup, a synced dotfiles folder or a disk image keeps working after the
 * person believes the machine is signed out. POST /api/cli/logout revokes the
 * token it is presented with and needs no other authority.
 *
 * ── THE LOCAL SIGN-OUT NEVER WAITS ON THE ANSWER ──
 *
 * One request, a few seconds, no retry, and the files go whatever it says. A
 * person signing out on a train is signed out when the command returns. What
 * they are owed is the truth about the server's half, which is what `revoked`
 * carries and what `describeRelayLogout` says.
 */

import { signOutOfRelay } from "./sign-out.js";
import { loadRelayAccount, relayAccountPath } from "./store.js";

export const LOGOUT_PATH = "/api/cli/logout";

/** Long enough for a slow link, short enough that nobody wonders whether signing out hung. */
const REQUEST_TIMEOUT_MS = 5_000;

export type RelayLogout =
	/** There was an account, it is gone from this machine, and the server revoked its token. */
	| { kind: "signed-out"; revoked: true }
	/** There was an account and it is gone from this machine, but the server did not confirm the revocation. */
	| { kind: "signed-out"; revoked: false; reason: string }
	/** Nothing to do, and nothing was sent. */
	| { kind: "not-signed-in" };

export interface RelayLogoutOptions {
	/** For tests; the real account file lives under the agent directory. */
	readonly accountPath?: string;
	readonly fetch?: typeof globalThis.fetch;
}

/**
 * Revoke this machine's token on the server, then sign out here.
 *
 * Resolves and never rejects: a sign-out that threw would leave the person
 * signed in, which is the one outcome they did not ask for.
 */
export async function logOutOfRelay(options: RelayLogoutOptions = {}): Promise<RelayLogout> {
	const accountPath = options.accountPath ?? relayAccountPath();
	const account = loadRelayAccount(accountPath);
	if (account === undefined) return { kind: "not-signed-in" };

	/* THE ACCOUNT'S OWN SERVER, not the ambient one. The token was minted there,
	   and RELAY_SERVER pointing somewhere else today does not move it. A file
	   that does not record its server gets no request at all: guessing would
	   send the token to whatever RELAY_SERVER says now, which may not be where
	   it was minted — relayPlan treats the same file as signed out for the
	   same reason. */
	const failure = account.server
		? await revokeToken(options.fetch ?? globalThis.fetch.bind(globalThis), account.server, account.token)
		: "the account file does not record which server it was signed in to";

	// The files go whatever the server said.
	if (signOutOfRelay(accountPath).kind === "not-signed-in") return { kind: "not-signed-in" };
	return failure === undefined
		? { kind: "signed-out", revoked: true }
		: { kind: "signed-out", revoked: false, reason: failure };
}

/** Asks the server to revoke `token`. Undefined when it did; otherwise why that is not known. */
async function revokeToken(
	fetchImpl: typeof globalThis.fetch,
	server: string,
	token: string,
): Promise<string | undefined> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetchImpl(`${server.replace(/\/+$/u, "")}${LOGOUT_PATH}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			signal: timeout.signal,
		});
		await response.body?.cancel().catch(() => undefined);
		/* ONLY A 2xx COUNTS. The route answers 200 for a token it revoked and for
		   one that was already dead, because either way it cannot be used; a 429
		   or a 503 means nobody knows, and saying "revoked" then would be the
		   one false thing this could print. */
		return response.ok ? undefined : `the server answered HTTP ${response.status}`;
	} catch (error) {
		if (timeout.signal.aborted) return `the server did not answer within ${REQUEST_TIMEOUT_MS / 1_000} seconds`;
		return `the server could not be reached: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The sentence a person reads after signing out, the same wherever they did it.
 *
 * Neither outcome is an error: the machine is signed out either way. What
 * differs is whether a copy of the token somewhere else still works, and that
 * is said plainly, with the one thing that replaces it. relayevals.com has no
 * page that revokes one machine's token, so this does not send anybody there.
 */
export function describeRelayLogout(result: RelayLogout): string {
	if (result.kind === "not-signed-in") return "This machine is not signed in to Relay.";
	const signedOut = "Signed out of Relay. This machine runs as Free until it signs in again.";
	if (result.revoked) return `${signedOut} Its token is revoked on the server as well.`;
	return `${signedOut} Its token was not revoked on the server (${result.reason}), so a copy of it still works there. Signing in again on this machine replaces it, and signing out while Relay can be reached revokes that one.`;
}
