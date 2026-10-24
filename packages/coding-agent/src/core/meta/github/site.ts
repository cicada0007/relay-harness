/**
 * A GITHUB TASK'S TOKEN, FROM RELAYEVALS.COM (D-102).
 *
 * The issue, the repository and the pull request are the GitHub App's to reach, not this machine's person's: the App is
 * what was installed on the repository, and a private one may not be readable with anything this machine has. So the
 * machine asks relayevals.com, with its Relay sign-in and the task's ref, for an installation token for that ONE
 * repository (`POST /api/github-app/token`). The site mints it for the request, for an hour, only for a task it sent
 * to this very machine and that is still open, with only what the work needs: read the issue, push the branch, open
 * the pull request.
 *
 * The token stays in this process's memory, reused while it has five minutes left, and goes to git only through the
 * environment of the one command that needs it. It is never written to disk, logged, or put in an address or argument.
 *
 * TWO WAYS TO FAIL. The site saying no (the task is not this machine's any more, or it is finished) is
 * `GitHubTaskRefused`, and the task stops. Anything else (the site or GitHub out of reach) may pass, and is tried again
 * on a later sync.
 */

import type { RelayAccount } from "../../relay-account/store.js";

const TOKEN_PATH = "/api/github-app/token";
const REQUEST_TIMEOUT_MS = 20_000;
/** A held token is used until this long before it expires. */
const MARGIN_MS = 5 * 60 * 1000;

export interface RepoToken {
	token: string;
	/** Epoch ms. */
	expiresAt: number;
}

/** relayevals.com will not give this task a token: it is not this machine's, or it is over. The message says so. */
export class GitHubTaskRefused extends Error {}

/** Asks relayevals.com for a task's token. */
export type RepoTokenSource = (ref: string) => Promise<RepoToken>;

function serverOf(account: Pick<RelayAccount, "server">): string {
	return (account.server || "https://relayevals.com").replace(/\/+$/u, "");
}

/** A token source for this machine's Relay sign-in, holding each task's token while it is good. */
export function siteTokens(
	account: Pick<RelayAccount, "server" | "token">,
	options: { fetch?: typeof globalThis.fetch; now?: () => number } = {},
): RepoTokenSource {
	const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
	const now = options.now ?? Date.now;
	const held = new Map<string, RepoToken>();
	return async (ref) => {
		const kept = held.get(ref);
		if (kept && kept.expiresAt - now() > MARGIN_MS) return kept;
		let response: Response;
		try {
			response = await fetchImpl(`${serverOf(account)}${TOKEN_PATH}`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${account.token}` },
				body: JSON.stringify({ ref }),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			throw new Error(
				`relayevals.com could not be reached: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (response.status === 404 || response.status === 409) {
			throw new GitHubTaskRefused(
				"relayevals.com no longer has this task for this machine: it went to another machine, or it is over.",
			);
		}
		if (response.status === 401) {
			throw new GitHubTaskRefused("relayevals.com no longer accepts this machine's sign-in. Sign in again.");
		}
		if (!response.ok) throw new Error(`relayevals.com answered ${response.status} when asked for the task's token.`);
		const body = (await response.json().catch(() => undefined)) as
			| { token?: unknown; expiresAt?: unknown }
			| undefined;
		if (typeof body?.token !== "string" || body.token.length === 0 || typeof body.expiresAt !== "number") {
			throw new Error("relayevals.com answered without a token.");
		}
		const token = { token: body.token, expiresAt: body.expiresAt };
		held.set(ref, token);
		return token;
	};
}
