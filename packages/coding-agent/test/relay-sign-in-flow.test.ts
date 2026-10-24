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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { type DeviceLoginPorts, signInPageFor } from "../src/core/relay-account/device-login.js";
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

	it("opens the page with the code filled in where the server sends one, and shows the short page", async () => {
		const prefilled = {
			status: 200,
			body: { ...STARTED.body, verification_uri_complete: "https://relay.test/device?code=RLAY-A1B2-C3D4" },
		};
		const { driver, states, opened } = harness([CHALLENGE, prefilled, GRANTED]);

		await driver.start();
		driver.openVerificationPage();

		expect(states[1]).toMatchObject({
			phase: "waiting",
			verificationUri: "https://relay.test/device",
			verificationUriComplete: "https://relay.test/device?code=RLAY-A1B2-C3D4",
		});
		// The first page on its own, and "Open the page again" opens the same one.
		expect(opened).toEqual([
			"https://relay.test/device?code=RLAY-A1B2-C3D4",
			"https://relay.test/device?code=RLAY-A1B2-C3D4",
		]);
		driver.dispose();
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

/** PROV-06: a new code on one key, the code on the clipboard, and never two codes polled at once. */
describe("RelaySignInDriver: new codes and the clipboard", () => {
	const STARTED_AGAIN = {
		status: 200,
		body: { ...STARTED.body, device_code: "dc-2", user_code: "RLAY-E5F6-G7H8" },
	};

	it("ends an expired code on a screen that offers a new one, and the new one signs in", async () => {
		const { driver, states } = harness([
			CHALLENGE,
			STARTED,
			{ status: 400, body: { error: "expired_token" } },
			CHALLENGE,
			STARTED_AGAIN,
			GRANTED,
		]);

		await driver.start();
		expect(states.at(-1)).toEqual({
			phase: "failed",
			message: "The code expired before it was approved.",
			codeEnded: "expired",
		});

		await driver.start();
		expect(states.at(-1)?.phase).toBe("linked");
		expect(states.filter((state) => state.phase === "waiting").map((state) => state.userCode)).toContain(
			"RLAY-E5F6-G7H8",
		);
		driver.dispose();
	});

	it("says a declined code was declined, and offers a new one the same way", async () => {
		const { driver, states } = harness([CHALLENGE, STARTED, { status: 400, body: { error: "access_denied" } }]);

		await driver.start();

		expect(states.at(-1)).toEqual({
			phase: "failed",
			message: "The code was declined on the sign-in page.",
			codeEnded: "denied",
		});
		driver.dispose();
	});

	it("keeps other failures as they were, with no new-code offer", async () => {
		const { driver, states } = harness([
			CHALLENGE,
			STARTED,
			{ status: 409, body: { error: "producer_already_claimed" } },
		]);

		await driver.start();

		const last = states.at(-1);
		expect(last?.phase).toBe("failed");
		expect(last && "codeEnded" in last).toBe(false);
		driver.dispose();
	});

	it("puts the code on the clipboard as it appears, and the waiting screen says where it went", async () => {
		const { ports } = fakePorts([
			CHALLENGE,
			STARTED,
			{ status: 400, body: { error: "authorization_pending" } },
			{ status: 400, body: { error: "authorization_pending" } },
			GRANTED,
		]);
		const states: RelaySignInState[] = [];
		const copied: string[] = [];
		const driver = new RelaySignInDriver({
			ports,
			setState: (state) => states.push(state),
			openUrl: () => {},
			copyCode: async (code) => {
				copied.push(code);
				return "terminal";
			},
		});

		await driver.start();

		expect(copied).toEqual(["RLAY-A1B2-C3D4"]);
		expect(states).toContainEqual(expect.objectContaining({ phase: "waiting", codeCopied: "terminal" }));
		expect(states.at(-1)?.phase).toBe("linked");
		driver.dispose();
	});

	it("stops the old poll and its countdown when a new code is asked for while it still waits", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const polled: string[] = [];
			const responses: FakeResponse[] = [CHALLENGE, STARTED, CHALLENGE, STARTED_AGAIN, GRANTED];
			// Each attempt's first sleep waits for the test, and ignores the abort, so the old attempt can be made to
			// finish after the new one is already counting down: the order that would stop the wrong countdown.
			const sleeps: Array<() => void> = [];
			const ports: DeviceLoginPorts = {
				fetch: (async (url: string, init?: RequestInit) => {
					if (String(url).endsWith("/token")) polled.push(JSON.parse(String(init?.body)).device_code);
					const next = responses.shift() ?? { status: 500 };
					return { status: next.status, headers: { get: () => null }, json: async () => next.body ?? {} };
				}) as unknown as typeof globalThis.fetch,
				sleep: () =>
					new Promise<void>((resolve) => {
						sleeps.push(resolve);
					}),
				now: () => START_CLOCK,
				env: { RELAY_SERVER: "https://relay.test" },
			};
			const states: RelaySignInState[] = [];
			const driver = new RelaySignInDriver({ ports, setState: (state) => states.push(state), openUrl: () => {} });

			const first = driver.start();
			await vi.waitFor(() => expect(sleeps).toHaveLength(1));
			const second = driver.start();
			await vi.waitFor(() => expect(sleeps).toHaveLength(2));

			// The old attempt wakes only now, after the new code is on screen and counting.
			sleeps[0]?.();
			await first;
			const before = states.length;
			vi.advanceTimersByTime(3000);
			const ticks = states.slice(before);
			expect(ticks).toHaveLength(3);
			expect(ticks.every((state) => state.phase === "waiting" && state.userCode === "RLAY-E5F6-G7H8")).toBe(true);

			sleeps[1]?.();
			await second;
			expect(states.at(-1)?.phase).toBe("linked");
			// Only the new code was ever polled, and no countdown is left running.
			expect(polled).toEqual(["dc-2"]);
			expect(vi.getTimerCount()).toBe(0);
			driver.dispose();
		} finally {
			vi.useRealTimers();
		}
	});
});

/* D-81, amended 24 Oct 2026: the way in the person picked (GitHub, Google, Agent ID, email) goes to the site on the page
   the browser opens, so it shows that one first. The short page on screen stays short; nothing else changes. */
describe("the way in, on the page", () => {
	it("adds ?provider= to the opened page, beside the code, and keeps it for Try again", async () => {
		const prefilled = {
			...STARTED,
			body: { ...STARTED.body, verification_uri_complete: "https://relay.test/device?code=RLAY-A1B2-C3D4" },
		};
		const { driver, states, opened, urls } = harness([{ status: 503 }, CHALLENGE, prefilled, GRANTED]);
		await driver.start("google");
		expect(states.at(-1)).toMatchObject({ phase: "failed" });
		await driver.start();
		expect(opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4&provider=google"]);
		// The short page shown is untouched, and the site is not told the choice any other way.
		expect(states.find((state) => state.phase === "waiting")).toMatchObject({
			verificationUri: "https://relay.test/device",
		});
		expect(urls.every((url) => !url.includes("provider"))).toBe(true);
		driver.dispose();
	});

	it("opens the short page with the choice when the site sends no prefilled page, and nothing extra with no choice", async () => {
		const chosen = harness([CHALLENGE, STARTED, GRANTED]);
		await chosen.driver.start("agentid");
		expect(chosen.opened).toEqual(["https://relay.test/device?provider=agentid"]);
		const plain = harness([CHALLENGE, STARTED, GRANTED]);
		await plain.driver.start();
		expect(plain.opened).toEqual(["https://relay.test/device"]);
	});

	it("leaves a page it cannot read as it is", () => {
		expect(signInPageFor("not a url", "email")).toBe("not a url");
		expect(signInPageFor("https://relayevals.com/device?code=X", undefined)).toBe(
			"https://relayevals.com/device?code=X",
		);
		expect(signInPageFor("https://relayevals.com/device?provider=github", "email")).toBe(
			"https://relayevals.com/device?provider=email",
		);
	});
});
