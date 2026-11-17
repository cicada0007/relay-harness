/**
 * The record of which Relay account this machine is linked to.
 *
 * Its own file rather than an entry in auth.json: that store is
 * Record<string, ApiKeyCredential | OAuthCredential>, its values are handed out
 * wholesale by getAll(), and a string stored there as an api_key passes through
 * resolveConfigValue, which executes a leading "!" as a shell command. An account
 * record is none of those things.
 *
 * The GitHub login is persisted because the mint returns it exactly once. Nothing
 * returns it again, so not writing it here means never being able to show the user
 * which account they are signed in to.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../config.js";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";

export interface RelayAccount {
	server: string;
	producerId: string;
	token: string;
	githubLogin: string | null;
	/**
	 * Added 17 Nov 2026 (plan.md item 14). The name the site gave at sign-in for an account with no GitHub login (Google,
	 * Agent ID), shown as `@name` where a GitHub login would be. Absent on accounts linked before, and from older sites.
	 */
	displayName?: string;
	linkedAt: string;
}

export function relayAccountPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "relay-account", "account.json");
}

/**
 * A sign-in relayevals.com stopped accepting (HTTP 401: revoked, expired, or the account removed).
 *
 * KEPT IN account.json, WITHOUT THE TOKEN. The token is dead, so it goes: every reader that needs a token
 * (plan, team policy, usage reports, sync, sandboxes) then reads this machine as signed out without being
 * told about this state, and stops asking the server with it. What stays is who it was and when it stopped,
 * so `/account status` and `relay login` can say the sign-in expired rather than that there never was one,
 * and whether the session screen has said so already, so it says it once.
 */
export interface ExpiredRelaySignIn {
	server: string;
	githubLogin: string | null;
	expiredAt: string;
	noticeShown: boolean;
}

interface AccountFile extends Partial<RelayAccount> {
	signInExpiredAt?: unknown;
	expiryNoticeShown?: unknown;
}

function readAccountFile(path: string): AccountFile | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return typeof parsed === "object" && parsed !== null ? (parsed as AccountFile) : undefined;
	} catch {
		return undefined;
	}
}

export function loadRelayAccount(path: string = relayAccountPath()): RelayAccount | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as AccountFile;
		if (typeof parsed.token !== "string" || typeof parsed.producerId !== "string") return undefined;
		if (typeof parsed.signInExpiredAt === "string") return undefined;
		return {
			server: typeof parsed.server === "string" ? parsed.server : "",
			producerId: parsed.producerId,
			token: parsed.token,
			githubLogin: typeof parsed.githubLogin === "string" ? parsed.githubLogin : null,
			...(typeof parsed.displayName === "string" && parsed.displayName ? { displayName: parsed.displayName } : {}),
			linkedAt: typeof parsed.linkedAt === "string" ? parsed.linkedAt : "",
		};
	} catch {
		return undefined;
	}
}

export function isRelayAccountLinked(path: string = relayAccountPath()): boolean {
	return loadRelayAccount(path) !== undefined;
}

/**
 * Write the account.
 *
 * Called the instant the mint returns, before anything is rendered: the 200 is
 * unrepeatable — it moves the row to redeemed, and a later poll for the same device
 * code returns authorization_pending forever. A token that reached the process and
 * not the disk is a token nobody can ever get again.
 *
 * The explicit chmod after each write is not belt-and-braces: mkdirSync and
 * writeFileSync both honour the umask, so the mode argument alone does not
 * guarantee 0700/0600.
 */
export function saveRelayAccount(account: RelayAccount, path: string = relayAccountPath()): void {
	writeAccountFile(account, path);
}

/**
 * Written beside, flushed and renamed over (utils/atomic-write.ts, as auth.json is), so a reader never sees half a
 * file and a crash or power loss never leaves one.
 */
function writeAccountFile(content: object, path: string): void {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileAtomicSync(path, `${JSON.stringify(content, null, 2)}\n`);
}

/** The sign-in the server stopped accepting, when that is what account.json holds. */
export function loadExpiredRelaySignIn(path: string = relayAccountPath()): ExpiredRelaySignIn | undefined {
	const file = readAccountFile(path);
	if (file === undefined || typeof file.signInExpiredAt !== "string") return undefined;
	return {
		server: typeof file.server === "string" ? file.server : "",
		githubLogin: typeof file.githubLogin === "string" ? file.githubLogin : null,
		expiredAt: file.signInExpiredAt,
		noticeShown: file.expiryNoticeShown === true,
	};
}

/**
 * The server answered 401 to `token`: record that this machine's sign-in expired.
 *
 * Only when `token` is still the one on disk. A request that left before somebody signed in again can
 * come back with a 401 for the old token, and must not sign the new one out. Returns whether it marked.
 * Never throws: a machine that cannot write the mark asks again and is told again.
 */
export function markRelaySignInExpired(
	token: string,
	path: string = relayAccountPath(),
	now: Date = new Date(),
): boolean {
	try {
		const file = readAccountFile(path);
		if (file === undefined || file.token !== token || typeof file.signInExpiredAt === "string") return false;
		writeAccountFile(
			{
				server: typeof file.server === "string" ? file.server : "",
				producerId: typeof file.producerId === "string" ? file.producerId : "",
				githubLogin: typeof file.githubLogin === "string" ? file.githubLogin : null,
				linkedAt: typeof file.linkedAt === "string" ? file.linkedAt : "",
				signInExpiredAt: now.toISOString(),
				expiryNoticeShown: false,
			},
			path,
		);
		return true;
	} catch {
		return false;
	}
}

/**
 * Takes the expiry notice for the session screen: the expired sign-in once, undefined after that, and
 * undefined when nothing expired. The mark is written before the notice is shown, so two screens open at
 * once rarely both show it, and a screen that cannot write the mark says nothing rather than repeating.
 */
export function takeRelaySignInExpiryNotice(path: string = relayAccountPath()): ExpiredRelaySignIn | undefined {
	try {
		const file = readAccountFile(path);
		if (file === undefined || typeof file.signInExpiredAt !== "string" || file.expiryNoticeShown === true) {
			return undefined;
		}
		writeAccountFile({ ...file, expiryNoticeShown: true }, path);
		return loadExpiredRelaySignIn(path);
	} catch {
		return undefined;
	}
}

export function clearRelayAccount(path: string = relayAccountPath()): void {
	rmSync(path, { force: true });
}
