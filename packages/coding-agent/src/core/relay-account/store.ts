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

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../config.js";

export interface RelayAccount {
	server: string;
	producerId: string;
	token: string;
	githubLogin: string | null;
	linkedAt: string;
}

export function relayAccountPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "relay-account", "account.json");
}

export function loadRelayAccount(path: string = relayAccountPath()): RelayAccount | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RelayAccount>;
		if (typeof parsed.token !== "string" || typeof parsed.producerId !== "string") return undefined;
		return {
			server: typeof parsed.server === "string" ? parsed.server : "",
			producerId: parsed.producerId,
			token: parsed.token,
			githubLogin: typeof parsed.githubLogin === "string" ? parsed.githubLogin : null,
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
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileSync(path, `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600 });
	chmodSync(path, 0o600);
}

export function clearRelayAccount(path: string = relayAccountPath()): void {
	rmSync(path, { force: true });
}
