/**
 * The display-only entitlements path.
 *
 * Shaped after relay-device-login.test.ts: injected ports, a clock that only the
 * test moves, and no network anywhere. The tests that matter most here are the
 * negative ones — every way this can fail has to end with the agent unchanged and
 * the user un-nagged, and that is a property, not an anecdote.
 */

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EntitlementsPorts, RelayEntitlement } from "../src/core/relay-account/entitlements.js";
import { abandonInFlightEntitlementsLookups, fetchEntitlements } from "../src/core/relay-account/entitlements.js";
import {
	type CachedEntitlements,
	clearCachedEntitlements,
	ENTITLEMENTS_CACHE_TTL_MS,
	type EntitlementsCacheOwner,
	entitlementsCacheOwnerKey,
	isEntitlementsCacheStale,
	loadCachedEntitlements,
	readCachedEntitlementsIgnoringOwner,
	sameEntitlementsCacheOwner,
	saveCachedEntitlements,
	toCachedEntitlements,
} from "../src/core/relay-account/entitlements-store.js";
import { refreshRelayEntitlements } from "../src/core/relay-account/refresh.js";
import { signOutOfRelay } from "../src/core/relay-account/sign-out.js";
import { resolveRelayAccountStatus } from "../src/core/relay-account/status.js";
import { clearRelayAccount, type RelayAccount, saveRelayAccount } from "../src/core/relay-account/store.js";
import { describeRelayAccount, summariseRelayAccount } from "../src/core/relay-account/summary.js";

const dirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-entitlements-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const NOW = Date.parse("2026-01-15T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * A wire that answers from a queue, so nothing here touches a socket.
 *
 * No env: EntitlementsPorts has none. Where a request goes on this path is a
 * property of the credential, and these ports could not override it if they tried.
 */
function fakePorts(responses: Array<{ status: number; body?: unknown }>) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const ports: EntitlementsPorts = {
		fetch: (async (url: string, init: RequestInit) => {
			calls.push({ url: String(url), init });
			const next = responses.shift() ?? { status: 500 };
			return {
				status: next.status,
				headers: { get: () => null },
				json: async () => {
					if (next.body === undefined) throw new Error("no body");
					return next.body;
				},
			};
		}) as unknown as typeof globalThis.fetch,
		now: () => NOW,
	};
	return { ports, calls };
}

function claim(teams: unknown, features: unknown = []): unknown {
	return {
		entitlement: {
			schema: "relay:entitlement:v1",
			iss: "https://relay.test",
			sub: "producer:abc",
			user_id: "user-1",
			teams,
			features,
			iat: "2026-01-15T12:00:00Z",
			exp: "2026-01-22T12:00:00Z",
			signature: { kid: "k1", alg: "ed25519", value: "not-checked" },
		},
		cert_bundle: { schema: "relay:cert-bundle:v1", certs: [] },
		supported_kids: ["k1"],
		server_time: "2026-01-15T12:00:00Z",
	};
}

const ACCOUNT: RelayAccount = {
	server: "https://relay.test",
	producerId: "producer:abcdef0123456789abcdef0123456789",
	token: "cli-token",
	githubLogin: "octocat",
	linkedAt: "2026-01-01T00:00:00Z",
};

/** The token and the origin that minted it, which is the only pair that exists. */
const CREDENTIAL = { server: ACCOUNT.server, token: ACCOUNT.token };

/** A parsed claim, as fetchEntitlements hands one to the cache. */
function entitlement(): RelayEntitlement {
	return {
		teams: [{ teamId: "t1", slug: "acme", role: "owner", plan: "team" }],
		features: ["ci"],
		serverTime: undefined,
		expiresAt: undefined,
		fetchedAt: new Date(NOW).toISOString(),
	};
}

function cachedWith(overrides: Partial<CachedEntitlements> = {}): CachedEntitlements {
	return {
		server: ACCOUNT.server,
		producerId: ACCOUNT.producerId,
		account: ownerKey(ACCOUNT),
		teams: [{ teamId: "t1", slug: "acme", role: "owner", plan: "team" }],
		features: ["ci", "audit"],
		fetchedAt: new Date(NOW).toISOString(),
		...overrides,
	};
}

/**
 * The key for an account that HAS a login, asserted rather than assumed.
 *
 * entitlementsCacheOwnerKey answers undefined for an account nobody can be named
 * for. Every fixture here has a login, so a test that suddenly could not form a
 * key would be testing nothing — this fails instead.
 */
function ownerKey(owner: EntitlementsCacheOwner): string {
	const key = entitlementsCacheOwnerKey(owner);
	if (key === undefined) throw new Error("fixture has no github login, so it has no cache key");
	return key;
}

function cacheFor(owner: EntitlementsCacheOwner, entitlement: RelayEntitlement): CachedEntitlements {
	const cached = toCachedEntitlements(owner, entitlement);
	if (cached === undefined) throw new Error("fixture has no github login, so it has no cache record");
	return cached;
}

describe("fetchEntitlements", () => {
	it("sends the token as a bearer to the refresh endpoint", async () => {
		const { ports, calls } = fakePorts([
			{ status: 200, body: claim([{ team_id: "t1", slug: "acme", role: "owner", plan: "team" }], ["ci"]) },
		]);
		const outcome = await fetchEntitlements(CREDENTIAL, ports);

		expect(outcome.kind).toBe("granted");
		expect(calls[0]?.url).toBe("https://relay.test/api/entitlements/refresh");
		const headers = calls[0]?.init.headers as Record<string, string>;
		expect(headers.authorization).toBe("Bearer cli-token");
	});

	it("reads the server's field names, not names we wish it used", async () => {
		const { ports } = fakePorts([
			{ status: 200, body: claim([{ team_id: "t1", slug: "acme", role: "owner", plan: "team" }], ["ci", "audit"]) },
		]);
		const outcome = await fetchEntitlements(CREDENTIAL, ports);

		expect(outcome).toMatchObject({
			kind: "granted",
			entitlement: {
				teams: [{ teamId: "t1", slug: "acme", role: "owner", plan: "team" }],
				features: ["ci", "audit"],
				serverTime: "2026-01-15T12:00:00Z",
				expiresAt: "2026-01-22T12:00:00Z",
			},
		});
	});

	it("treats a user in no teams as a valid answer, exactly as the server intends", async () => {
		const { ports } = fakePorts([{ status: 200, body: claim([], []) }]);
		const outcome = await fetchEntitlements(CREDENTIAL, ports);

		expect(outcome).toMatchObject({ kind: "granted", entitlement: { teams: [], features: [] } });
	});

	it("distinguishes a dead token from an outage — the user can act on one and not the other", async () => {
		const { ports } = fakePorts([{ status: 401, body: { error: "invalid_token" } }]);
		expect((await fetchEntitlements(CREDENTIAL, ports)).kind).toBe("unauthorized");
	});

	it("folds rate limiting and server trouble into 'no information this time'", async () => {
		for (const status of [429, 500, 503]) {
			const { ports } = fakePorts([{ status, body: { error: "slow_down" } }]);
			expect((await fetchEntitlements(CREDENTIAL, ports)).kind).toBe("unreachable");
		}
	});

	it("never throws when the network does", async () => {
		const ports: EntitlementsPorts = {
			fetch: (async () => {
				throw new Error("ENOTFOUND");
			}) as unknown as typeof globalThis.fetch,
			now: () => NOW,
		};
		expect(await fetchEntitlements(CREDENTIAL, ports)).toEqual({ kind: "unreachable", detail: "ENOTFOUND" });
	});

	it("sends the token only to the origin that minted it, whatever the environment says", async () => {
		// The reviewer's case: a staging account on a machine whose RELAY_SERVER says
		// production. The bearer below is live at exactly one of those two hosts.
		const previous = process.env.RELAY_SERVER;
		process.env.RELAY_SERVER = "https://relayevals.com";
		try {
			const { ports, calls } = fakePorts([{ status: 200, body: claim([]) }]);
			await fetchEntitlements({ server: "https://staging.example", token: "STAGING-TOKEN" }, ports);

			expect(calls[0]?.url).toBe("https://staging.example/api/entitlements/refresh");
			const sentTo = calls.map((call) => new URL(call.url).origin);
			expect(sentTo).not.toContain("https://relayevals.com");
		} finally {
			if (previous === undefined) delete process.env.RELAY_SERVER;
			else process.env.RELAY_SERVER = previous;
		}
	});

	it("asks nobody at all when the account does not record a server", async () => {
		const { ports, calls } = fakePorts([{ status: 200, body: claim([]) }]);
		const outcome = await fetchEntitlements({ server: "", token: "cli-token" }, ports);

		// No information, which is a state this whole path already supports — and a
		// great deal better than picking a host and mailing a live token to it.
		expect(outcome.kind).toBe("unreachable");
		expect(calls).toHaveLength(0);
	});

	it("refuses an origin that is not http(s), rather than handing a token to a scheme", async () => {
		const { ports, calls } = fakePorts([{ status: 200, body: claim([]) }]);

		expect((await fetchEntitlements({ server: "file:///etc", token: "cli-token" }, ports)).kind).toBe("unreachable");
		expect((await fetchEntitlements({ server: "relay.test", token: "cli-token" }, ports)).kind).toBe("unreachable");
		expect(calls).toHaveLength(0);
	});

	it("survives a 200 that is not the body it expects", async () => {
		const { ports } = fakePorts([{ status: 200, body: { unexpected: true } }]);
		expect((await fetchEntitlements(CREDENTIAL, ports)).kind).toBe("unreachable");
	});

	it("keeps the teams it can read and drops only the row it cannot", async () => {
		const { ports } = fakePorts([
			{
				status: 200,
				body: claim([{ team_id: "t1", slug: "acme", role: "owner", plan: "team" }, { slug: "no-id" }]),
			},
		]);
		const outcome = await fetchEntitlements(CREDENTIAL, ports);

		expect(outcome).toMatchObject({ kind: "granted", entitlement: { teams: [{ slug: "acme" }] } });
	});

	it("stamps the answer with this machine's clock, so the cache can age it", async () => {
		const { ports } = fakePorts([{ status: 200, body: claim([]) }]);
		const outcome = await fetchEntitlements(CREDENTIAL, ports);

		expect(outcome.kind === "granted" && outcome.entitlement.fetchedAt).toBe(new Date(NOW).toISOString());
	});
});

describe("the entitlements cache", () => {
	it("round-trips, and is not readable by anyone else", () => {
		const path = join(scratch(), "relay-account", "entitlements.json");
		saveCachedEntitlements(cachedWith(), path);

		expect(loadCachedEntitlements(ACCOUNT, path)).toMatchObject({ teams: [{ slug: "acme" }] });
		expect(statSync(path).mode & 0o077).toBe(0);
	});

	it("refuses to show one account's team to another", () => {
		const path = join(scratch(), "relay-account", "entitlements.json");
		saveCachedEntitlements(cachedWith(), path);

		expect(loadCachedEntitlements({ ...ACCOUNT, producerId: "producer:someone-else" }, path)).toBeUndefined();
		expect(loadCachedEntitlements({ ...ACCOUNT, server: "https://other.test" }, path)).toBeUndefined();
		// The one that matters, and the one the old guard could not see: same machine,
		// same server, different person.
		expect(loadCachedEntitlements({ ...ACCOUNT, githubLogin: "bob" }, path)).toBeUndefined();
		expect(loadCachedEntitlements(ACCOUNT, path)).toMatchObject({ teams: [{ slug: "acme" }] });
	});

	it("keeps the cache when the same person signs in again", () => {
		// A fresh linkedAt and a fresh token are stamped on EVERY mint, so a key that
		// folded either of them in threw the team away on every re-login by the same
		// person. The usual reason to re-login is a revoked token, often against a
		// server that is misbehaving — exactly when the last team anyone knew is the
		// most conspicuous thing to lose. refresh.ts promises only a sign-out does it.
		const path = join(scratch(), "relay-account", "entitlements.json");
		saveCachedEntitlements(cachedWith(), path);
		const again: RelayAccount = { ...ACCOUNT, token: "freshly-minted", linkedAt: "2026-02-02T00:00:00Z" };

		expect(entitlementsCacheOwnerKey(again)).toBe(entitlementsCacheOwnerKey(ACCOUNT));
		expect(loadCachedEntitlements(again, path)).toMatchObject({ teams: [{ slug: "acme" }] });
	});

	it("binds to something that actually varies between two people on one machine", () => {
		// The producer id is the sha256 of THIS machine's key, which sign-out keeps,
		// and the server is the process's origin. A key built from those alone is the
		// same string for everyone who ever signs in here, which is how a guard made
		// of them came to be inert.
		//
		// The two differ ONLY in who they are: same machine, same server, same
		// linkedAt. What the guard rests on has to be WHO, never WHEN.
		const alice: RelayAccount = { ...ACCOUNT, githubLogin: "alice" };
		const bob: RelayAccount = { ...ACCOUNT, githubLogin: "bob" };

		expect(alice.producerId).toBe(bob.producerId);
		expect(alice.server).toBe(bob.server);
		expect(alice.linkedAt).toBe(bob.linkedAt);
		expect(entitlementsCacheOwnerKey(alice)).not.toBe(entitlementsCacheOwnerKey(bob));
	});

	it("will not be read without being told whose it is", () => {
		// The unowned read still exists, because discardForeignCachedEntitlements has
		// to look at a file it is about to replace — but it has to be asked for BY
		// NAME. `loadCachedEntitlements(path)` was once both the shortest call anyone
		// would naturally write and the one that skipped the ownership check; it no
		// longer type-checks, which is the whole of the fix.
		const path = join(scratch(), "relay-account", "entitlements.json");
		saveCachedEntitlements(cachedWith(), path);

		expect(readCachedEntitlementsIgnoringOwner(path)).toMatchObject({ teams: [{ slug: "acme" }] });
		expect(loadCachedEntitlements({ ...ACCOUNT, githubLogin: "bob" }, path)).toBeUndefined();
	});

	it("treats a cache written before the binding existed as somebody else's", () => {
		const path = join(scratch(), "relay-account", "entitlements.json");
		const { account: _dropped, ...legacy } = cachedWith();
		saveCachedEntitlements(legacy as CachedEntitlements, path);

		expect(loadCachedEntitlements(ACCOUNT, path)).toBeUndefined();
	});

	it("treats a missing or corrupt cache as no information rather than an error", () => {
		const dir = scratch();
		expect(loadCachedEntitlements(ACCOUNT, join(dir, "absent.json"))).toBeUndefined();
		expect(() => clearCachedEntitlements(join(dir, "absent.json"))).not.toThrow();
	});

	it("refetches after the TTL and not before", () => {
		const fresh = cachedWith({ fetchedAt: new Date(NOW - 5 * HOUR).toISOString() });
		const old = cachedWith({ fetchedAt: new Date(NOW - 7 * HOUR).toISOString() });

		expect(ENTITLEMENTS_CACHE_TTL_MS).toBe(6 * HOUR);
		expect(isEntitlementsCacheStale(fresh, NOW)).toBe(false);
		expect(isEntitlementsCacheStale(old, NOW)).toBe(true);
		expect(isEntitlementsCacheStale(undefined, NOW)).toBe(true);
		expect(isEntitlementsCacheStale(cachedWith({ fetchedAt: "not a date" }), NOW)).toBe(true);
	});
});

describe("refreshRelayEntitlements", () => {
	function paths() {
		const dir = scratch();
		return {
			accountPath: join(dir, "relay-account", "account.json"),
			entitlementsPath: join(dir, "relay-account", "entitlements.json"),
		};
	}

	it("does nothing at all when the machine has no account", async () => {
		const { ports, calls } = fakePorts([]);
		const where = paths();

		expect(await refreshRelayEntitlements(ports, undefined, where)).toEqual({ kind: "no-account" });
		expect(calls).toHaveLength(0);
	});

	it("writes what the server said", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		const { ports } = fakePorts([
			{ status: 200, body: claim([{ team_id: "t1", slug: "acme", role: "owner", plan: "team" }], ["ci"]) },
		]);

		expect((await refreshRelayEntitlements(ports, undefined, where)).kind).toBe("granted");
		expect(loadCachedEntitlements(ACCOUNT, where.entitlementsPath)).toMatchObject({
			producerId: ACCOUNT.producerId,
			teams: [{ slug: "acme", plan: "team" }],
		});
	});

	it("leaves the cache alone when the token is revoked — it was true when it was written", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports } = fakePorts([{ status: 401, body: { error: "invalid_token" } }]);

		expect(await refreshRelayEntitlements(ports, undefined, where)).toEqual({ kind: "unauthorized" });
		expect(loadCachedEntitlements(ACCOUNT, where.entitlementsPath)).toMatchObject({ teams: [{ slug: "acme" }] });
	});

	it("leaves the cache alone when the server cannot be reached", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports } = fakePorts([{ status: 503 }]);

		expect((await refreshRelayEntitlements(ports, undefined, where)).kind).toBe("unreachable");
		expect(loadCachedEntitlements(ACCOUNT, where.entitlementsPath)).toMatchObject({ teams: [{ slug: "acme" }] });
	});

	it("posts to the server the account was created on, not the one in the environment", async () => {
		const where = paths();
		saveRelayAccount({ ...ACCOUNT, server: "https://staging.example", token: "STAGING-TOKEN" }, where.accountPath);
		const previous = process.env.RELAY_SERVER;
		process.env.RELAY_SERVER = "https://relayevals.com";
		try {
			const { ports, calls } = fakePorts([{ status: 200, body: claim([]) }]);
			await refreshRelayEntitlements(ports, undefined, where);

			expect(calls[0]?.url).toBe("https://staging.example/api/entitlements/refresh");
			expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer STAGING-TOKEN");
		} finally {
			if (previous === undefined) delete process.env.RELAY_SERVER;
			else process.env.RELAY_SERVER = previous;
		}
	});

	it("writes nothing when the account went away while the request was in flight", async () => {
		// The display-only lookup outlives the sign-in screen on purpose, so it can
		// still be running when somebody signs out. Its answer is about an account
		// this machine no longer has.
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		const { ports } = fakePorts([{ status: 200, body: claim([{ team_id: "t1", slug: "acme" }]) }]);
		const inFlight = refreshRelayEntitlements(ports, undefined, where);
		clearRelayAccount(where.accountPath);

		expect(await inFlight).toEqual({ kind: "no-account" });
		expect(existsSync(where.entitlementsPath)).toBe(false);
	});

	it("writes nothing when somebody else signed in while the request was in flight", async () => {
		const where = paths();
		saveRelayAccount({ ...ACCOUNT, githubLogin: "alice" }, where.accountPath);
		const { ports } = fakePorts([{ status: 200, body: claim([{ team_id: "t1", slug: "alice-secret-team" }]) }]);
		const inFlight = refreshRelayEntitlements(ports, undefined, where);
		// A different PERSON, and nothing else different: a new linkedAt would make
		// this pass on a guard that only notices the clock.
		saveRelayAccount({ ...ACCOUNT, githubLogin: "bob" }, where.accountPath);

		expect(await inFlight).toEqual({ kind: "no-account" });
		expect(loadCachedEntitlements(ACCOUNT, where.entitlementsPath)).toBeUndefined();
	});
});

describe("signing in as somebody else on the same machine", () => {
	function paths() {
		const dir = scratch();
		return {
			accountPath: join(dir, "relay-account", "account.json"),
			entitlementsPath: join(dir, "relay-account", "entitlements.json"),
		};
	}

	const ALICE: RelayAccount = { ...ACCOUNT, githubLogin: "alice", token: "alice-token" };
	// Bob's own token, and Alice's linkedAt: the guard must catch him on WHO he is,
	// not on the fact that his record was written at a different moment.
	const BOB: RelayAccount = { ...ACCOUNT, githubLogin: "bob", token: "bob-token" };

	it("does not show Bob the team Alice was in", () => {
		// Straight from the report. Alice signs in and her team is cached. Bob uses
		// "Sign in again" WITHOUT signing out, so account.json is overwritten with the
		// same producer id and the same server — the only two things the old guard
		// compared. If Bob's own lookup does not land, the screen must not fall back
		// to hers.
		expect(BOB.linkedAt).toBe(ALICE.linkedAt);
		const where = paths();
		saveRelayAccount(ALICE, where.accountPath);
		saveCachedEntitlements(
			cacheFor(ALICE, {
				teams: [{ teamId: "t1", slug: "alice-secret-team", role: "owner", plan: "team" }],
				features: [],
				serverTime: undefined,
				expiresAt: undefined,
				fetchedAt: new Date(NOW).toISOString(),
			}),
			where.entitlementsPath,
		);
		expect(loadCachedEntitlements(ALICE, where.entitlementsPath)).toMatchObject({
			teams: [{ slug: "alice-secret-team" }],
		});

		saveRelayAccount(BOB, where.accountPath);

		expect(loadCachedEntitlements(BOB, where.entitlementsPath)).toBeUndefined();
		// And not merely hidden from Bob: a cache cannot outlive the account it
		// describes, so the file itself is gone.
		expect(existsSync(where.entitlementsPath)).toBe(false);
	});

	it("keeps the cache when the same account is written again", () => {
		// Refreshing the record of an unchanged sign-in is not a change of person,
		// and throwing the team away there would mean a needless round trip.
		const where = paths();
		saveRelayAccount(ALICE, where.accountPath);
		saveCachedEntitlements(cacheFor(ALICE, entitlement()), where.entitlementsPath);

		saveRelayAccount(ALICE, where.accountPath);

		expect(loadCachedEntitlements(ALICE, where.entitlementsPath)).toMatchObject({ teams: [{ slug: "acme" }] });
	});

	it("keeps the cache when Alice signs in again after her token was revoked", () => {
		// The commonest reason anybody re-runs /relay login, and the case a key built
		// on linkedAt or the token got wrong: a brand-new mint for the SAME person,
		// which is not a change of account and must not cost her the cached team.
		const where = paths();
		saveRelayAccount(ALICE, where.accountPath);
		saveCachedEntitlements(cacheFor(ALICE, entitlement()), where.entitlementsPath);
		const aliceAgain: RelayAccount = { ...ALICE, token: "alice-token-2", linkedAt: "2026-03-04T05:06:07Z" };

		saveRelayAccount(aliceAgain, where.accountPath);

		expect(existsSync(where.entitlementsPath)).toBe(true);
		expect(loadCachedEntitlements(aliceAgain, where.entitlementsPath)).toMatchObject({ teams: [{ slug: "acme" }] });
	});
});

describe("signing out", () => {
	function paths() {
		const dir = scratch();
		return {
			accountPath: join(dir, "relay-account", "account.json"),
			entitlementsPath: join(dir, "relay-account", "entitlements.json"),
		};
	}

	it("takes the cached team with it — the whole of what /relay logout does", () => {
		// The one test that fails if the cache line is ever dropped from the sign-out
		// path again. It was previously unreachable inside interactive-mode.ts, so
		// deleting it left every suite green and every user staring at the team of the
		// account they had just left.
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);

		expect(signOutOfRelay(where)).toEqual({ kind: "signed-out" });
		expect(existsSync(where.accountPath)).toBe(false);
		expect(existsSync(where.entitlementsPath)).toBe(false);
		expect(loadCachedEntitlements(ACCOUNT, where.entitlementsPath)).toBeUndefined();
	});

	it("says so calmly when there was nothing to sign out of", () => {
		const where = paths();
		expect(signOutOfRelay(where)).toEqual({ kind: "not-signed-in" });
		expect(() => signOutOfRelay(where)).not.toThrow();
	});

	it("finds the cache beside the account without being told where it is", () => {
		// The default the TUI uses: one argument-free call, both files gone.
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);

		expect(signOutOfRelay({ accountPath: where.accountPath })).toEqual({ kind: "signed-out" });
		expect(existsSync(where.entitlementsPath)).toBe(false);
	});
});

describe("the ready-step line", () => {
	const line = (account: RelayAccount | undefined, cached: CachedEntitlements | undefined, now = NOW) =>
		summariseRelayAccount(account, cached, now, ENTITLEMENTS_CACHE_TTL_MS);

	it("says so plainly when there is no account, and does not nag", () => {
		const value = line(undefined, undefined);

		expect(value).toBe("not signed in");
		expect(value).not.toMatch(/required|must|please|upgrade|!/iu);
	});

	it("names the team and plan once they are known", () => {
		expect(line(ACCOUNT, cachedWith())).toBe("octocat · acme (team)");
	});

	it("states a free plan as a fact, with no hint of missing out", () => {
		const value = line(
			ACCOUNT,
			cachedWith({ teams: [{ teamId: "t1", slug: "acme", role: "member", plan: "free" }] }),
		);

		expect(value).toBe("octocat · acme (free)");
		expect(value).not.toMatch(/upgrade|unlock|limited|only|missing|pro\b/iu);
	});

	it("says 'no team' rather than inventing one", () => {
		expect(line(ACCOUNT, cachedWith({ teams: [] }))).toBe("octocat · no team");
	});

	it("counts the rest instead of overflowing the column", () => {
		const teams = [
			{ teamId: "t1", slug: "acme", role: "owner", plan: "team" },
			{ teamId: "t2", slug: "beta", role: "member", plan: "free" },
			{ teamId: "t3", slug: "gamma", role: "member", plan: "free" },
		];
		expect(line(ACCOUNT, cachedWith({ teams }))).toBe("octocat · acme (team) +2 more");
	});

	it("shows old data as old rather than as current", () => {
		expect(line(ACCOUNT, cachedWith({ fetchedAt: new Date(NOW - 3 * DAY).toISOString() }))).toBe(
			"octocat · acme (team), as of 3d ago",
		);
	});

	it("shows the signed-in name when the plan was never fetched", () => {
		expect(line(ACCOUNT, undefined)).toBe("octocat");
	});

	it("falls back to the machine when GitHub gave no login", () => {
		expect(line({ ...ACCOUNT, githubLogin: null }, undefined)).toBe("producer:abcdef012345678…");
	});
});

describe("the /relay block", () => {
	const values = (status: ReturnType<typeof describeRelayAccount>) => status.rows.map((row) => row.value);
	const text = (status: ReturnType<typeof describeRelayAccount>) => [...values(status), ...status.notes].join("\n");

	it("tells an unsigned machine it is complete as it is, and where to sign in", () => {
		const status = describeRelayAccount(undefined, undefined, NOW);

		expect(values(status)).toEqual(["not signed in"]);
		expect(text(status)).toContain("/account login");
		expect(text(status)).toContain("Relay runs the same on every plan");
		expect(text(status)).not.toMatch(/required|error|failed|warning/iu);
	});

	it("never claims the CLI does anything different on a paid plan", () => {
		const status = describeRelayAccount(ACCOUNT, cachedWith(), NOW);
		const joined = text(status);

		expect(joined).toContain("Relay runs the same on every plan; the CLI never checks a licence.");
		// The server's features are named as the website's, never as the agent's.
		expect(joined).toContain("On relayevals.com this team also gets: audit, ci.");
	});

	it("mentions pricing at most once, and only when nothing is paid for", () => {
		const free = describeRelayAccount(
			ACCOUNT,
			cachedWith({ teams: [{ teamId: "t1", slug: "acme", role: "member", plan: "free" }], features: [] }),
			NOW,
		);
		const paid = describeRelayAccount(ACCOUNT, cachedWith(), NOW);

		expect(text(free).match(/relayevals\.com\/pricing/gu)).toHaveLength(1);
		expect(text(free)).not.toMatch(/upgrade|unlock|missing|limited/iu);
		expect(text(paid)).not.toContain("relayevals.com/pricing");
	});

	it("names both servers when the environment disagrees with the account", () => {
		const status = describeRelayAccount(ACCOUNT, cachedWith(), NOW, { ambientServer: "https://relayevals.com" });
		const joined = text(status);

		// Said out loud, because the rows describe https://relay.test while a sign-in
		// would go somewhere else — and because the token behind them only ever goes
		// to the first of the two.
		expect(joined).toContain("This machine is signed in to https://relay.test");
		expect(joined).toContain("RELAY_SERVER points at https://relayevals.com");
		// A fact, not a fault: nothing here reads as something to go and fix.
		expect(joined).not.toMatch(/error|invalid|warning|must|required/iu);
	});

	it("says nothing at all when they agree, or when there is nothing to compare", () => {
		const same = describeRelayAccount(ACCOUNT, cachedWith(), NOW, { ambientServer: ACCOUNT.server });
		const unknown = describeRelayAccount(ACCOUNT, cachedWith(), NOW);

		expect(text(same)).not.toContain("RELAY_SERVER");
		expect(text(unknown)).not.toContain("RELAY_SERVER");
	});

	it("labels how old the plan data is", () => {
		const status = describeRelayAccount(
			ACCOUNT,
			cachedWith({ fetchedAt: new Date(NOW - 2 * HOUR).toISOString() }),
			NOW,
		);
		expect(values(status)).toContain("fetched 2h ago");
	});

	it("says the team is simply not known yet when nothing has been fetched", () => {
		const status = describeRelayAccount(ACCOUNT, undefined, NOW);

		expect(values(status)).toContain("not known on this machine yet");
		// The verb it names has to be one the product answers to: /relay is only an alias.
		expect(text(status)).toContain("/account refresh");
		expect(text(status)).not.toMatch(/error|failed|problem/iu);
	});

	it("lists every team, continuing under one label", () => {
		const teams = [
			{ teamId: "t1", slug: "acme", role: "owner", plan: "team" },
			{ teamId: "t2", slug: "beta", role: "member", plan: "free" },
		];
		const status = describeRelayAccount(ACCOUNT, cachedWith({ teams }), NOW);

		expect(values(status)).toContain("acme — team plan · owner");
		expect(values(status)).toContain("beta — free plan · member");
		expect(status.rows.filter((row) => row.label === "Teams")).toHaveLength(1);
	});
});

describe("an account the server named nobody for", () => {
	const NAMELESS: RelayAccount = { ...ACCOUNT, githubLogin: null, token: "token-one" };
	const ALSO_NAMELESS: RelayAccount = { ...ACCOUNT, githubLogin: null, token: "token-two" };

	function paths() {
		const dir = scratch();
		return {
			accountPath: join(dir, "relay-account", "account.json"),
			entitlementsPath: join(dir, "relay-account", "entitlements.json"),
		};
	}

	it("has no cache key at all, rather than one it shares with a stranger", () => {
		expect(entitlementsCacheOwnerKey(NAMELESS)).toBeUndefined();
		// The bug this replaces: both collapsed to "…|-" and so compared EQUAL.
		expect(sameEntitlementsCacheOwner(NAMELESS, ALSO_NAMELESS)).toBe(false);
	});

	it("is not even equal to itself, because 'we cannot tell' has to mean no", () => {
		expect(sameEntitlementsCacheOwner(NAMELESS, NAMELESS)).toBe(false);
	});

	it("writes no cache, so there is nothing for the next person to be shown", () => {
		expect(toCachedEntitlements(NAMELESS, entitlement())).toBeUndefined();
	});

	it("cannot READ a cache either, including one written under the placeholder key", () => {
		const where = paths();
		saveRelayAccount(NAMELESS, where.accountPath);
		saveCachedEntitlements(
			{ ...cacheFor(ACCOUNT, entitlement()), account: `${ACCOUNT.server}|${ACCOUNT.producerId}|-` },
			where.entitlementsPath,
		);
		expect(loadCachedEntitlements(NAMELESS, where.entitlementsPath)).toBeUndefined();
	});
});

describe("toCachedEntitlements", () => {
	it("binds the answer to the account that asked for it", () => {
		const cached = cacheFor(ACCOUNT, {
			teams: [{ teamId: "t1", slug: "acme", role: "owner", plan: "team" }],
			features: ["ci"],
			serverTime: "2026-01-15T12:00:00Z",
			expiresAt: "2026-01-22T12:00:00Z",
			fetchedAt: new Date(NOW).toISOString(),
		});

		expect(cached).toMatchObject({ server: ACCOUNT.server, producerId: ACCOUNT.producerId });
		// And to the account rather than the machine, which is the difference between
		// a guard and a decoration.
		expect(cached.account).toBe(ownerKey(ACCOUNT));
		expect(cached.account).not.toBe(ownerKey({ ...ACCOUNT, githubLogin: "someone-else" }));
	});
});

/**
 * A request that hangs until its signal aborts.
 *
 * What a server that accepted the connection and then went quiet looks like from
 * here, and the only shape that can tell a request which was ABANDONED from one
 * which was merely never made.
 */
function hangingPorts() {
	let sent: () => void = () => {};
	const inFlight = new Promise<void>((resolve) => {
		sent = resolve;
	});
	const ports: EntitlementsPorts = {
		fetch: ((_url: string, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				sent();
			})) as unknown as typeof globalThis.fetch,
		now: () => NOW,
	};
	return { ports, inFlight };
}

describe("abandoning lookups at shutdown", () => {
	function paths() {
		const dir = scratch();
		return {
			accountPath: join(dir, "relay-account", "account.json"),
			entitlementsPath: join(dir, "relay-account", "entitlements.json"),
		};
	}

	it("drops a request the server never answers, and says that is what happened", async () => {
		// Measured, not theoretical: unref-ing the six-second timer does nothing about
		// the open socket, which held a quitting process up for the rest of the six
		// seconds with nothing left to do. Masked in the TUI only by process.exit(0).
		const { ports, inFlight } = hangingPorts();
		const lookup = fetchEntitlements(CREDENTIAL, ports);
		await inFlight;

		abandonInFlightEntitlementsLookups();

		expect(await lookup).toEqual({ kind: "unreachable", detail: "abandoned at shutdown" });
	});

	it("reaches a lookup that nobody holds a handle to any more", async () => {
		// The case that made this necessary. The sign-in screen deliberately lets its
		// team lookup outlive it (relay-sign-in-flow.ts), so by the time the agent
		// quits there is no caller left to cancel anything and no signal to pass. The
		// module keeps the handle instead, and shutdown asks the module.
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports, inFlight } = hangingPorts();
		const refreshing = refreshRelayEntitlements(ports, undefined, where);
		await inFlight;

		abandonInFlightEntitlementsLookups();

		expect(await refreshing).toEqual({ kind: "unreachable", detail: "abandoned at shutdown" });
		// An answer that never arrived writes nothing, and takes nothing away either.
		expect(loadCachedEntitlements(ACCOUNT, where.entitlementsPath)).toMatchObject({ teams: [{ slug: "acme" }] });
	});

	it("distinguishes a shutdown from a timeout and from a caller who cancelled", async () => {
		const cancelled = hangingPorts();
		const caller = new AbortController();
		const lookup = fetchEntitlements(CREDENTIAL, cancelled.ports, caller.signal);
		await cancelled.inFlight;
		caller.abort();

		expect(await lookup).toEqual({ kind: "unreachable", detail: "cancelled" });
	});

	it("is a no-op with nothing in flight, and does not poison the next lookup", async () => {
		expect(() => abandonInFlightEntitlementsLookups()).not.toThrow();

		const { ports } = fakePorts([{ status: 200, body: claim([]) }]);
		expect((await fetchEntitlements(CREDENTIAL, ports)).kind).toBe("granted");
		// A finished request is off the books; abandoning again cannot touch it.
		expect(() => abandonInFlightEntitlementsLookups()).not.toThrow();

		const after = fakePorts([{ status: 200, body: claim([]) }]);
		expect((await fetchEntitlements(CREDENTIAL, after.ports)).kind).toBe("granted");
	});
});

describe("what /relay status and /relay refresh do", () => {
	function paths() {
		const dir = scratch();
		return {
			accountPath: join(dir, "relay-account", "account.json"),
			entitlementsPath: join(dir, "relay-account", "entitlements.json"),
		};
	}

	/** RELAY_SERVER pointing somewhere other than the account's own server. */
	const AMBIENT: NodeJS.ProcessEnv = { RELAY_SERVER: "https://relayevals.com" };
	const shown = (status: ReturnType<typeof describeRelayAccount>) => status.rows.map((row) => row.value);
	const text = (status: ReturnType<typeof describeRelayAccount>) => [...shown(status), ...status.notes].join("\n");

	it("names the server the request actually went to, not the one in the environment", async () => {
		const where = paths();
		saveRelayAccount({ ...ACCOUNT, server: "https://staging.example" }, where.accountPath);
		const { ports } = fakePorts([{ status: 503 }]);

		const { note } = await resolveRelayAccountStatus({ command: "refresh", ports, env: AMBIENT, paths: where });

		expect(note).toContain("Could not reach https://staging.example");
		// Reverting this line to the ambient origin sends somebody off to check a host
		// nothing was asked of, and leaves every suite green while doing it.
		expect(note).not.toContain("relayevals.com");
	});

	it("falls back to the ambient origin only when the account records no server at all", async () => {
		const where = paths();
		saveRelayAccount({ ...ACCOUNT, server: "" }, where.accountPath);
		const { ports, calls } = fakePorts([]);

		const { note } = await resolveRelayAccountStatus({ command: "refresh", ports, env: AMBIENT, paths: where });

		expect(note).toContain("Could not reach https://relayevals.com");
		// And no token went anywhere, which is why there was nothing to report.
		expect(calls).toHaveLength(0);
	});

	it("states the disagreement between the environment and the account", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports, calls } = fakePorts([]);

		const { status } = await resolveRelayAccountStatus({ command: "status", ports, env: AMBIENT, paths: where });

		// Drop the ambient origin from this call and both of these vanish, silently.
		expect(text(status)).toContain("This machine is signed in to https://relay.test");
		expect(text(status)).toContain("RELAY_SERVER points at https://relayevals.com");
		// A fresh cache is not a reason to ask anybody anything.
		expect(calls).toHaveLength(0);
	});

	it("says nothing about a second server when the two agree", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports } = fakePorts([]);

		const { status } = await resolveRelayAccountStatus({
			command: "status",
			ports,
			env: { RELAY_SERVER: ACCOUNT.server },
			paths: where,
		});

		expect(text(status)).not.toContain("RELAY_SERVER");
	});

	it("asks every time on refresh, and shows what it just got", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports, calls } = fakePorts([
			{ status: 200, body: claim([{ team_id: "t2", slug: "beta", role: "member", plan: "free" }]) },
		]);

		const { status } = await resolveRelayAccountStatus({ command: "refresh", ports, paths: where });

		expect(calls).toHaveLength(1);
		expect(shown(status)).toContain("beta — free plan · member");
		expect(shown(status)).not.toContain("acme — team plan · owner");
	});

	it("asks on status only once what it has has gone stale", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith({ fetchedAt: new Date(NOW - 7 * HOUR).toISOString() }), where.entitlementsPath);
		const { ports, calls } = fakePorts([{ status: 200, body: claim([]) }]);

		await resolveRelayAccountStatus({ command: "status", ports, paths: where });

		expect(calls).toHaveLength(1);
	});

	it("says a revoked token is a sign-in to redo, and prints the team anyway", async () => {
		const where = paths();
		saveRelayAccount(ACCOUNT, where.accountPath);
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports } = fakePorts([{ status: 401, body: { error: "invalid_token" } }]);

		const { status, note } = await resolveRelayAccountStatus({ command: "refresh", ports, paths: where });

		expect(note).toBe("This machine's sign-in is no longer valid. Run /account login to link it again.");
		expect(shown(status)).toContain("acme — team plan · owner");
	});

	it("asks nobody, and reports nothing wrong, on a machine with no account", async () => {
		const where = paths();
		const { ports, calls } = fakePorts([]);

		const { status, note } = await resolveRelayAccountStatus({
			command: "refresh",
			ports,
			env: AMBIENT,
			paths: where,
		});

		expect(calls).toHaveLength(0);
		expect(note).toBeUndefined();
		expect(shown(status)).toEqual(["not signed in"]);
		expect(text(status)).not.toMatch(/error|failed|required|warning/iu);
	});

	it("will not print a cached team that belongs to somebody else", async () => {
		const where = paths();
		saveRelayAccount({ ...ACCOUNT, githubLogin: "bob" }, where.accountPath);
		// Alice's cache, dropped beside Bob's account without going through a save.
		saveCachedEntitlements(cachedWith(), where.entitlementsPath);
		const { ports } = fakePorts([{ status: 503 }]);

		const { status } = await resolveRelayAccountStatus({ command: "status", ports, paths: where });

		expect(shown(status)).toContain("not known on this machine yet");
		expect(text(status)).not.toContain("acme");
	});
});

/**
 * What signing in costs you in privacy, said before you do it.
 *
 * THE SENTENCE THIS REPLACED. The signed-out screen promised that signing in
 * "records which team this machine belongs to, and nothing else" — true when it
 * was written, and false from the moment a signed-in machine began reporting
 * what its sessions cost. A promise the product has quietly outgrown is worse
 * than no promise, and this is the screen someone reads BEFORE deciding, which
 * makes it the one place the disclosure has to appear.
 *
 * These are pinned because the failure mode is silent: the reporting keeps
 * working perfectly with the sentence deleted, and nobody finds out until
 * somebody reads the code.
 */
describe("what the account screen admits to sending", () => {
	const notes = (status: ReturnType<typeof describeRelayAccount>) => status.notes.join("\n");

	it("tells you before you sign in, not after", () => {
		const out = notes(describeRelayAccount(undefined, undefined, NOW));

		expect(out).toContain("counts and money only");
		expect(out).toContain("never your code, file names or prompts");
		// And names the way out in the same breath.
		expect(out).toContain("/account reporting off");
	});

	it("REGRESSION GUARD: no longer claims it records nothing else", () => {
		const out = notes(describeRelayAccount(undefined, undefined, NOW));

		expect(out).not.toContain("and nothing else");
	});

	it("says what a signed-in machine is doing right now", () => {
		const on = notes(describeRelayAccount(ACCOUNT, cachedWith(), NOW, { usageReporting: true }));

		expect(on).toContain("reports what each session costs");
		expect(on).toContain("/account reporting off");
	});

	/* Someone who opted out must not read a screen telling them it is happening.
	   This is the half that is easy to leave out, because the feature works
	   either way and only the sentence is wrong. */
	it("says the opposite when somebody opted out", () => {
		const off = notes(describeRelayAccount(ACCOUNT, cachedWith(), NOW, { usageReporting: false }));

		expect(off).toContain("does not report what its sessions cost");
		expect(off).toContain("/account reporting on");
		expect(off).not.toContain("reports what each session costs");
	});

	/* Unknown is not a third state to invent wording for: the setting defaults to
	   on, so an absent value describes what will actually happen. */
	it("describes the default when the setting was not handed in", () => {
		const out = notes(describeRelayAccount(ACCOUNT, cachedWith(), NOW));

		expect(out).toContain("reports what each session costs");
	});
});
