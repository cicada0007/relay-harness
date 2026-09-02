/**
 * The sign-in driver shared by first-run onboarding and `/relay login`.
 *
 * Injected ports, a clock only the test moves, no network. The agent directory is
 * redirected at the env var the rest of the suite uses, so a test never writes a
 * key or a token anywhere near a real machine's config.
 */

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { abandonInFlightEntitlementsLookups } from "../src/core/relay-account/entitlements.js";
import { loadCachedEntitlements, relayEntitlementsPath } from "../src/core/relay-account/entitlements-store.js";
import { signOutOfRelay } from "../src/core/relay-account/sign-out.js";
import { loadRelayAccount, relayAccountPath } from "../src/core/relay-account/store.js";
import type { RelaySignInState } from "../src/modes/interactive/components/relay-sign-in.js";
import { RelaySignInDriver } from "../src/modes/interactive/relay-sign-in-flow.js";

const START_CLOCK = Date.parse("2026-01-15T12:00:00Z");

let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "relay-sign-in-"));
	previousAgentDir = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

/**
 * A response that is still in flight for a turn of the event loop, and that fails
 * if its signal aborts — which is what a real fetch does, and the only way a test
 * can tell a cancelled request from one that was allowed to finish.
 */
function inFlight(signal: AbortSignal | null | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const timer = setTimeout(resolve, 0);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new Error("aborted"));
			},
			{ once: true },
		);
	});
}

interface FakeResponse {
	status: number;
	body?: unknown;
	/** Keep this one pending across a tick, so the test can interrupt it. */
	hold?: boolean;
}

function fakePorts(responses: FakeResponse[]) {
	const urls: string[] = [];
	let clock = START_CLOCK;
	const ports: DeviceLoginPorts = {
		fetch: (async (url: string, init?: RequestInit) => {
			urls.push(String(url));
			const next = responses.shift() ?? { status: 500 };
			if (next.hold) await inFlight(init?.signal);
			return {
				status: next.status,
				headers: { get: () => null },
				json: async () => next.body ?? {},
			};
		}) as unknown as typeof globalThis.fetch,
		// Time only moves when the client sleeps, so a whole poll runs in microseconds.
		sleep: async (ms: number) => {
			clock += ms;
		},
		now: () => clock,
		env: { RELAY_SERVER: "https://relay.test" },
	};
	return { ports, urls };
}

/**
 * Wait for work that no longer reports to anyone.
 *
 * A lookup that outlives the screen has no callback left to await — that is the
 * whole point of it — so the only observable is the disk. Bounded, and it stops as
 * soon as the answer is there.
 */
async function settledOnDisk(done: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 50 && !done(); attempt += 1) {
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

/**
 * The account the fake mint produces, as the cache's ownership check sees it.
 *
 * Spelled out because the check is not optional any more: there is no call that
 * reads this cache without saying whose it is meant to be.
 */
const OCTOCAT = { server: "https://relay.test", producerId: "producer:abc", githubLogin: "octocat" };

const CHALLENGE = { status: 200, body: { nonce: "nonce-value-long-enough" } };
const STARTED = {
	status: 200,
	body: {
		device_code: "dc",
		user_code: "RLAY-A1B2-C3D4",
		verification_uri: "https://relay.test/device",
		expires_in: 900,
		interval: 5,
	},
};
const GRANTED = {
	status: 200,
	body: { access_token: "cli-token", producer_id: "producer:abc", github_login: "octocat" },
};
const ENTITLED = {
	status: 200,
	body: {
		entitlement: {
			schema: "relay:entitlement:v1",
			teams: [{ team_id: "t1", slug: "acme", role: "owner", plan: "team" }],
			features: ["ci"],
			exp: "2026-01-22T12:00:00Z",
		},
		server_time: "2026-01-15T12:00:00Z",
	},
};

interface Harness {
	driver: RelaySignInDriver;
	states: RelaySignInState[];
	opened: string[];
	entitlementsSettled: Promise<void>;
}

function harness(responses: FakeResponse[]): Harness & { urls: string[] } {
	const { ports, urls } = fakePorts(responses);
	const states: RelaySignInState[] = [];
	const opened: string[] = [];
	let settle: () => void = () => {};
	const entitlementsSettled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	const driver = new RelaySignInDriver({
		ports,
		setState: (state) => states.push(state),
		openUrl: (url) => opened.push(url),
		onEntitlementsSettled: () => settle(),
	});
	return { driver, states, opened, entitlementsSettled, urls };
}

describe("RelaySignInDriver", () => {
	it("walks the whole protocol and persists the token before rendering success", async () => {
		const { driver, states, opened, entitlementsSettled, urls } = harness([CHALLENGE, STARTED, GRANTED, ENTITLED]);

		await driver.start();
		await entitlementsSettled;

		expect(states.map((state) => state.phase)).toEqual(["starting", "waiting", "linked"]);
		expect(states[1]).toMatchObject({ userCode: "RLAY-A1B2-C3D4", verificationUri: "https://relay.test/device" });
		// The page is opened only after the code is on screen.
		expect(opened).toEqual(["https://relay.test/device"]);
		expect(loadRelayAccount()).toMatchObject({
			server: "https://relay.test",
			producerId: "producer:abc",
			token: "cli-token",
			githubLogin: "octocat",
		});
		expect(statSync(relayAccountPath(agentDir)).mode & 0o077).toBe(0);
		expect(urls).toEqual([
			"https://relay.test/api/device/challenge",
			"https://relay.test/api/device/start",
			"https://relay.test/api/device/token",
			"https://relay.test/api/entitlements/refresh",
		]);
		driver.dispose();
	});

	it("caches the team, after the screen already said linked", async () => {
		const { driver, states, entitlementsSettled } = harness([CHALLENGE, STARTED, GRANTED, ENTITLED]);

		await driver.start();
		// "linked" is rendered before the display-only lookup has even been asked for.
		expect(states.at(-1)?.phase).toBe("linked");
		await entitlementsSettled;

		expect(loadCachedEntitlements(OCTOCAT)).toMatchObject({
			producerId: "producer:abc",
			teams: [{ slug: "acme", plan: "team", role: "owner" }],
			features: ["ci"],
		});
		driver.dispose();
	});

	it("is signed in even when the team lookup fails — the account is not conditional on it", async () => {
		const { driver, states, entitlementsSettled } = harness([CHALLENGE, STARTED, GRANTED, { status: 503 }]);

		await driver.start();
		await entitlementsSettled;

		expect(states.at(-1)).toMatchObject({ phase: "linked", account: "octocat" });
		expect(loadRelayAccount()).toBeDefined();
		expect(loadCachedEntitlements(OCTOCAT)).toBeUndefined();
		driver.dispose();
	});

	it("reports a refused claim without writing anything", async () => {
		const { driver, states } = harness([CHALLENGE, { status: 401, body: { error: "invalid_claim" } }]);

		await driver.start();

		expect(states.at(-1)?.phase).toBe("failed");
		expect(loadRelayAccount()).toBeUndefined();
		driver.dispose();
	});

	it("never throws out of a keypress handler when the network is gone", async () => {
		const ports: DeviceLoginPorts = {
			fetch: (async () => {
				throw new Error("ENOTFOUND");
			}) as unknown as typeof globalThis.fetch,
			sleep: async () => {},
			now: () => START_CLOCK,
			env: {},
		};
		const states: RelaySignInState[] = [];
		const driver = new RelaySignInDriver({ ports, setState: (state) => states.push(state), openUrl: () => {} });

		await expect(driver.start()).resolves.toBeUndefined();
		expect(states.at(-1)?.phase).toBe("failed");
		driver.dispose();
	});

	it("stays usable after a cancel, so skipping a step is not permanent", async () => {
		// The first attempt is abandoned mid-flight; it still spends a challenge and a
		// start, so the second attempt needs its own pair.
		const { driver, states } = harness([CHALLENGE, STARTED, CHALLENGE, STARTED, GRANTED, ENTITLED]);

		const first = driver.start();
		driver.cancel();
		await first;
		expect(states.at(-1)?.phase).toBe("idle");

		// A second attempt on the same driver — the path a user takes when they skip
		// and come back, and the reason cancel() does not dispose.
		await driver.start();
		expect(states.at(-1)?.phase).toBe("linked");
		driver.dispose();
	});

	it("renders nothing more once the screen is gone", async () => {
		const { driver, states } = harness([CHALLENGE, STARTED, GRANTED, ENTITLED]);

		driver.dispose();
		await driver.start();

		expect(states).toEqual([]);
	});

	it("lets the display-only team lookup finish after the screen is gone", async () => {
		// Pressing Enter on "Continue" is the normal thing to do, and showRelaySignIn's
		// finish() disposes the driver when you do — moments after the lookup went out.
		// Cancelling it there wrote no cache, so /session showed no team until the user
		// happened to run /relay status. The lookup is display-only: it gets a lifetime
		// of its own.
		const { driver } = harness([CHALLENGE, STARTED, GRANTED, { ...ENTITLED, hold: true }]);

		await driver.start();
		driver.dispose();
		await settledOnDisk(() => loadCachedEntitlements(OCTOCAT) !== undefined);

		expect(loadCachedEntitlements(OCTOCAT)).toMatchObject({ teams: [{ slug: "acme", plan: "team" }] });
	});

	it("lets shutdown drop that lookup, so quitting is never delayed by it", async () => {
		// The bill for giving it its own lifetime. dispose() deliberately does not
		// cancel this request, so at exit nobody holds a handle to it and there is no
		// signal left to pass — only the module that opened the socket can let it go.
		// Unref-ing its timeout never could: an open socket holds the event loop up by
		// itself, measured at six seconds of a process with nothing else to do.
		const { driver } = harness([CHALLENGE, STARTED, GRANTED, { ...ENTITLED, hold: true }]);

		await driver.start();
		driver.dispose();
		abandonInFlightEntitlementsLookups();
		await settledOnDisk(() => false);

		// The held response would otherwise have landed and been cached — that is the
		// test directly above. Nothing here is waiting on it, so nothing is lost.
		expect(loadCachedEntitlements(OCTOCAT)).toBeUndefined();
	});

	it("writes nothing for an account that was signed out while the lookup was in flight", async () => {
		// The other half of giving it its own lifetime: outliving the screen must not
		// mean outliving the account.
		const { driver } = harness([CHALLENGE, STARTED, GRANTED, { ...ENTITLED, hold: true }]);

		await driver.start();
		driver.dispose();
		expect(signOutOfRelay()).toEqual({ kind: "signed-out" });
		await settledOnDisk(() => false);

		expect(loadCachedEntitlements(OCTOCAT)).toBeUndefined();
		expect(existsSync(relayEntitlementsPath(agentDir))).toBe(false);
	});

	it("opens the verification page again on request, and not before there is one", async () => {
		const { driver, opened } = harness([CHALLENGE, STARTED, GRANTED, ENTITLED]);

		driver.openVerificationPage();
		expect(opened).toEqual([]);

		await driver.start();
		driver.openVerificationPage();
		expect(opened).toEqual(["https://relay.test/device", "https://relay.test/device"]);
		driver.dispose();
	});
});

describe("signing out", () => {
	it("removes the account and the cached team together", async () => {
		const { driver, entitlementsSettled } = harness([CHALLENGE, STARTED, GRANTED, ENTITLED]);
		await driver.start();
		await entitlementsSettled;
		driver.dispose();

		expect(loadRelayAccount()).toBeDefined();
		expect(loadCachedEntitlements(OCTOCAT)).toBeDefined();

		// signOutOfRelay IS what /relay logout runs — the whole of it. Delete the
		// cache line from it and this fails, which was the point of lifting it out of
		// interactive-mode.ts, where nothing could reach it and nothing did.
		expect(signOutOfRelay()).toEqual({ kind: "signed-out" });

		expect(loadRelayAccount()).toBeUndefined();
		expect(loadCachedEntitlements(OCTOCAT)).toBeUndefined();
		expect(existsSync(relayEntitlementsPath(agentDir))).toBe(false);
		// The producer key stays: it is this machine's identity, not the account's,
		// and signing back in should not mint a second one.
		expect(existsSync(join(agentDir, "relay-account", "producer.pem"))).toBe(true);
	});

	it("is a no-op on a machine that never signed in, and says which it was", () => {
		expect(signOutOfRelay()).toEqual({ kind: "not-signed-in" });
	});
});
