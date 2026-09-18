/**
 * The sign-in driver behind `/account login`.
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

interface FakeResponse {
	status: number;
	body?: unknown;
}

function fakePorts(responses: FakeResponse[]) {
	const urls: string[] = [];
	let clock = START_CLOCK;
	const ports: DeviceLoginPorts = {
		fetch: (async (url: string) => {
			urls.push(String(url));
			const next = responses.shift() ?? { status: 500 };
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

function harness(responses: FakeResponse[]) {
	const { ports, urls } = fakePorts(responses);
	const states: RelaySignInState[] = [];
	const opened: string[] = [];
	const driver = new RelaySignInDriver({
		ports,
		setState: (state) => states.push(state),
		openUrl: (url) => opened.push(url),
	});
	return { driver, states, opened, urls };
}

describe("RelaySignInDriver", () => {
	it("walks the whole protocol and persists the token before rendering success", async () => {
		const { driver, states, opened } = harness([CHALLENGE, STARTED, GRANTED]);

		await driver.start();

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
		driver.dispose();
	});

	it("asks the server for nothing but the sign-in itself", async () => {
		const { driver, urls } = harness([CHALLENGE, STARTED, GRANTED]);

		await driver.start();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(urls).toEqual([
			"https://relay.test/api/device/challenge",
			"https://relay.test/api/device/start",
			"https://relay.test/api/device/token",
		]);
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

	it("stays usable after a cancel, so backing out is not permanent", async () => {
		// The first attempt is abandoned mid-flight; it still spends a challenge and a
		// start, so the second attempt needs its own pair.
		const { driver, states } = harness([CHALLENGE, STARTED, CHALLENGE, STARTED, GRANTED]);

		const first = driver.start();
		driver.cancel();
		await first;
		expect(states.at(-1)?.phase).toBe("idle");

		await driver.start();
		expect(states.at(-1)?.phase).toBe("linked");
		driver.dispose();
	});

	it("renders nothing more once the screen is gone", async () => {
		const { driver, states } = harness([CHALLENGE, STARTED, GRANTED]);

		driver.dispose();
		await driver.start();

		expect(states).toEqual([]);
	});

	it("opens the verification page again on request, and not before there is one", async () => {
		const { driver, opened } = harness([CHALLENGE, STARTED, GRANTED]);

		driver.openVerificationPage();
		expect(opened).toEqual([]);

		await driver.start();
		driver.openVerificationPage();
		expect(opened).toEqual(["https://relay.test/device", "https://relay.test/device"]);
		driver.dispose();
	});
});

describe("signing out", () => {
	it("removes the account and keeps this machine's key", async () => {
		const { driver } = harness([CHALLENGE, STARTED, GRANTED]);
		await driver.start();
		driver.dispose();
		expect(loadRelayAccount()).toBeDefined();

		// signOutOfRelay is the local half of every sign-out; logout.ts asks the
		// server to revoke the token first (relay-logout.test.ts).
		expect(signOutOfRelay()).toEqual({ kind: "signed-out" });

		expect(loadRelayAccount()).toBeUndefined();
		// The producer key stays: it is this machine's identity, not the account's,
		// and signing back in should not mint a second one.
		expect(existsSync(join(agentDir, "relay-account", "producer.pem"))).toBe(true);
	});

	it("is a no-op on a machine that never signed in, and says which it was", () => {
		expect(signOutOfRelay()).toEqual({ kind: "not-signed-in" });
	});
});
