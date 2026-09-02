/**
 * The last thing the server said about this machine's team and plan.
 *
 * A CONVENIENCE, never an authority. Nothing reads this file to decide anything;
 * it exists so that `/relay` can print a team name without a round trip, and so
 * that a laptop on a train shows what it knew this morning instead of a shrug.
 *
 * Three rules follow from that, and they are the whole design:
 *
 *   1. STALE IS SHOWN AS STALE. The fetched-at timestamp is persisted and always
 *      rendered alongside old data. A cache that quietly presents week-old facts
 *      as current is worse than one that admits its age.
 *   2. ABSENCE CHANGES NOTHING. No cache, an unreadable cache and a cache for
 *      somebody else's account are all the same state: no information. The agent
 *      behaves identically in all of them, as it does with no account at all.
 *   3. IT IS BOUND TO THE ACCOUNT THAT FILLED IT. Signing out and back in as
 *      someone else must not show the previous person's team for six hours. Two
 *      mechanisms hold that up, because a read-time check alone once did not:
 *      writing an account discards a cache that is not that account's
 *      (saveRelayAccount, the single place it can happen), and every read is
 *      checked against a key that actually varies per account. That check is not
 *      opt-in: the owner is a required argument, so the unsafe read cannot be
 *      written by accident, only asked for by name.
 *
 * Its own file next to account.json rather than a field inside it: account.json
 * holds a live bearer token and is written on the unrepeatable path right after a
 * mint (see store.ts). Cached display text has no business sharing a write with
 * that, and a corrupt cache must never be able to cost somebody their token.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../config.js";
import type { RelayEntitlement, RelayTeam } from "./entitlements.js";

/**
 * The parts of an account record a cache is bound to.
 *
 * Structural rather than `RelayAccount` so that this module owes nothing to
 * store.ts — store.ts is the one that calls in here, on every write of an account.
 */
export interface EntitlementsCacheOwner {
	server: string;
	producerId: string;
	githubLogin: string | null;
}

/**
 * What a cached answer is stamped with, and what a read is checked against.
 *
 * It names the ACCOUNT, and nothing about the session that happened to fetch it.
 * `linkedAt` and the token are stamped afresh on every mint, so a key holding
 * either of them says "different sign-in" when the truth is "same person, signed in
 * again" — and the usual reason to sign in again is a token that was revoked,
 * against a server that is misbehaving, which is precisely when throwing the last
 * known team away is most conspicuous. refresh.ts promises that only an explicit
 * sign-out does that, and this key is what makes the promise true.
 *
 * The login is what CHANGES when the person does. The producer id does not: it is
 * the sha256 of this machine's key, which sign-out deliberately preserves so that
 * signing back in does not mint a second one. Nor does the server: it is the
 * process's origin. A guard built on those two alone is byte-identical for two
 * different GitHub users on one laptop, which is to say it is not a guard at all.
 * They are still folded in, because a config directory copied to another machine or
 * repointed at another server is also a cache that stopped being true.
 *
 * WITHOUT THE LOGIN THERE IS NO KEY, and this returns undefined rather than a
 * stand-in. Two accounts GitHub named for neither of them are indistinguishable
 * here, and a shared placeholder makes them compare EQUAL — which is the original
 * defect exactly, in the one case nobody thinks about. The choice is not between
 * colliding and losing the cache on every re-login; it is to decline a cache that
 * cannot be attributed. Such an account then displays no team, which is a smaller
 * cost than displaying somebody else's, and it is the cost only in the case where
 * the server declined to say who signed in.
 */
export function entitlementsCacheOwnerKey(owner: EntitlementsCacheOwner): string | undefined {
	const login = owner.githubLogin;
	if (login === null || login === undefined || login.length === 0) return undefined;
	return [owner.server, owner.producerId, login].join("|");
}

/**
 * Whether two records are the same account, for cache purposes.
 *
 * An unattributable account is not equal to anything, INCLUDING ITSELF. Every
 * caller here is deciding whether one account may read or overwrite another's
 * answer, and "we cannot tell" has to mean no in both directions.
 */
export function sameEntitlementsCacheOwner(left: EntitlementsCacheOwner, right: EntitlementsCacheOwner): boolean {
	const key = entitlementsCacheOwnerKey(left);
	return key !== undefined && key === entitlementsCacheOwnerKey(right);
}

export interface CachedEntitlements {
	/** Which server and machine this answer was about. Kept for the /relay block. */
	server: string;
	producerId: string;
	/** Which ACCOUNT it was about — entitlementsCacheOwnerKey. Checked on read. */
	account: string;
	teams: readonly RelayTeam[];
	features: readonly string[];
	/** This machine's clock when the answer arrived. */
	fetchedAt: string;
	serverTime?: string;
	expiresAt?: string;
}

/**
 * Six hours.
 *
 * The claim itself lives seven days server-side, so the ceiling could be far
 * higher; six is chosen against what a person expects instead. Someone who joins
 * a team or upgrades in the morning should not have to be told to run a command
 * to see it — by the afternoon it is simply right. And a working day then costs at
 * most two requests, which is the other half of the promise: the CLI is not
 * chattering at the server, and it certainly is not doing so per render.
 *
 * Nothing enforces this bound. It only decides whether a refresh is WORTH
 * attempting; an expired cache is still displayed, still with its age, because
 * expiry is not a reason to know less than we did a minute ago.
 */
export const ENTITLEMENTS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export function relayEntitlementsPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "relay-account", "entitlements.json");
}

/**
 * The cache that belongs beside a given account file — one directory, one account.
 *
 * Agrees with relayEntitlementsPath by construction for the real paths; it exists
 * so that store.ts can invalidate the right file when it is handed a path of its
 * own, as every test does.
 */
export function entitlementsPathBesideAccount(accountPath: string): string {
	return join(dirname(accountPath), "entitlements.json");
}

function parseTeams(value: unknown): RelayTeam[] {
	if (!Array.isArray(value)) return [];
	const teams: RelayTeam[] = [];
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.teamId !== "string" || typeof record.slug !== "string") continue;
		teams.push({
			teamId: record.teamId,
			slug: record.slug,
			role: typeof record.role === "string" ? record.role : "member",
			plan: typeof record.plan === "string" ? record.plan : "free",
		});
	}
	return teams;
}

/**
 * Read the cache, or nothing.
 *
 * `undefined` is returned for a missing file, a corrupt file and a file written
 * for a different account, because the caller does the same thing in all three
 * cases and giving them separate names would invite it to stop.
 *
 * The owner is REQUIRED, and required by the type rather than by a rule someone has
 * to remember. It used to be an optional second argument, which meant the shortest
 * call anyone would naturally write — `loadCachedEntitlements(path)` — was also the
 * one that skipped the ownership check and returned whatever cache was on disk.
 * Safety a call site has to opt into is the same defect as no safety at all, just
 * later. Anything that genuinely wants the unchecked read says so by name below.
 */
export function loadCachedEntitlements(
	owner: EntitlementsCacheOwner,
	path: string = relayEntitlementsPath(),
): CachedEntitlements | undefined {
	const cached = readCachedEntitlementsIgnoringOwner(path);
	if (!cached) return undefined;
	const key = entitlementsCacheOwnerKey(owner);
	return key !== undefined && cached.account === key ? cached : undefined;
}

/**
 * The cache as it is on disk, with no idea whose it is.
 *
 * Named at length so that reading a call site is enough to see what was skipped.
 * loadCachedEntitlements is built on it and is what callers want; this one is for
 * the reader that has no owner to check against because it is deciding what to do
 * with the FILE rather than what to show a person. Anything else reaching for it is
 * asking to put one account's team on another account's screen.
 */
export function readCachedEntitlementsIgnoringOwner(
	path: string = relayEntitlementsPath(),
): CachedEntitlements | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CachedEntitlements>;
		if (typeof parsed.producerId !== "string" || typeof parsed.fetchedAt !== "string") return undefined;
		const cached: CachedEntitlements = {
			server: typeof parsed.server === "string" ? parsed.server : "",
			producerId: parsed.producerId,
			// A file written before this field existed carries "", which no real key
			// can equal — so it is somebody else's cache, which is to say no cache.
			account: typeof parsed.account === "string" ? parsed.account : "",
			teams: parseTeams(parsed.teams),
			features: Array.isArray(parsed.features)
				? parsed.features.filter((entry): entry is string => typeof entry === "string")
				: [],
			fetchedAt: parsed.fetchedAt,
			...(typeof parsed.serverTime === "string" ? { serverTime: parsed.serverTime } : {}),
			...(typeof parsed.expiresAt === "string" ? { expiresAt: parsed.expiresAt } : {}),
		};
		return cached;
	} catch {
		return undefined;
	}
}

/**
 * Throw the cache away unless it belongs to this account.
 *
 * Called by saveRelayAccount and nowhere else, which is the whole idea: a cache
 * cannot outlive the account it describes, and no future caller has to remember to
 * make that true. A corrupt cache is discarded too — it is worth nothing, and
 * leaving it means the next writer inherits the same ambiguity.
 */
export function discardForeignCachedEntitlements(
	owner: EntitlementsCacheOwner,
	path: string = relayEntitlementsPath(),
): void {
	if (!existsSync(path)) return;
	if (loadCachedEntitlements(owner, path) === undefined) clearCachedEntitlements(path);
}

/**
 * Write the cache.
 *
 * 0600 and 0700, matching store.ts. There is no secret in here, but the directory
 * next door holds a private key and a bearer token, and one file in it with looser
 * bits is how a directory stops being uniformly safe.
 */
export function saveCachedEntitlements(cached: CachedEntitlements, path: string = relayEntitlementsPath()): void {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileSync(path, `${JSON.stringify(cached, null, 2)}\n`, { mode: 0o600 });
	chmodSync(path, 0o600);
}

export function clearCachedEntitlements(path: string = relayEntitlementsPath()): void {
	rmSync(path, { force: true });
}

export function toCachedEntitlements(
	account: EntitlementsCacheOwner,
	entitlement: RelayEntitlement,
): CachedEntitlements | undefined {
	const key = entitlementsCacheOwnerKey(account);
	// Nothing could ever read this back — loadCachedEntitlements refuses a key it
	// cannot form — so writing it would only leave one account's teams on disk for
	// the next person's process to find.
	if (key === undefined) return undefined;
	return {
		server: account.server,
		producerId: account.producerId,
		account: key,
		teams: entitlement.teams,
		features: entitlement.features,
		fetchedAt: entitlement.fetchedAt,
		...(entitlement.serverTime !== undefined ? { serverTime: entitlement.serverTime } : {}),
		...(entitlement.expiresAt !== undefined ? { expiresAt: entitlement.expiresAt } : {}),
	};
}

/**
 * Whether a refresh is worth attempting.
 *
 * An unparseable or absent timestamp counts as stale: the point is to decide
 * whether to ask, and "I cannot tell how old this is" is a fine reason to ask.
 */
export function isEntitlementsCacheStale(cached: CachedEntitlements | undefined, nowMs: number): boolean {
	if (!cached) return true;
	const fetchedAt = Date.parse(cached.fetchedAt);
	if (Number.isNaN(fetchedAt)) return true;
	return nowMs - fetchedAt >= ENTITLEMENTS_CACHE_TTL_MS;
}
