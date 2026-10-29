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
import {
	EMAIL_UNAVAILABLE,
	emailSentLine,
	RelaySignInDriver,
	wrongCodeLine,
} from "../src/modes/interactive/relay-sign-in-flow.js";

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
	it("adds ?via= to the opened page, beside the code, and keeps it for Try again", async () => {
		const prefilled = {
			...STARTED,
			body: { ...STARTED.body, verification_uri_complete: "https://relay.test/device?code=RLAY-A1B2-C3D4" },
		};
		const { driver, states, opened, urls } = harness([{ status: 503 }, CHALLENGE, prefilled, GRANTED]);
		await driver.start("google");
		expect(states.at(-1)).toMatchObject({ phase: "failed" });
		await driver.start();
		expect(opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4&via=google"]);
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
		expect(chosen.opened).toEqual(["https://relay.test/device?via=agentid"]);
		const plain = harness([CHALLENGE, STARTED, GRANTED]);
		await plain.driver.start();
		expect(plain.opened).toEqual(["https://relay.test/device"]);
	});

	it("leaves a page it cannot read as it is", () => {
		expect(signInPageFor("not a url", "email")).toBe("not a url");
		expect(signInPageFor("https://relayevals.com/device?code=X", undefined)).toBe(
			"https://relayevals.com/device?code=X",
		);
		expect(signInPageFor("https://relayevals.com/device?via=github", "email")).toBe(
			"https://relayevals.com/device?via=email",
		);
	});
});

/* D-81, amended 24 Oct 2026: the email way against a stand-in relayevals.com. The address is posted with the device
   code, the code typed is checked, and the token is polled all along, so the link in the email works too. A site with
   no email way (404) is one line with the way on, never an error dump. */
describe("the email way in", () => {
	/** A stand-in site that answers by path, recording what was posted. */
	function site(routes: Record<string, FakeResponse[]>, tokenAfterApproval = true) {
		const posted: Array<{ path: string; body: unknown }> = [];
		let approved = false;
		let clock = START_CLOCK;
		const ports: DeviceLoginPorts = {
			fetch: (async (url: string, init?: { body?: string }) => {
				const path = new URL(String(url)).pathname;
				posted.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
				if (path === "/api/device/token") {
					return approved && tokenAfterApproval
						? { status: 200, headers: { get: () => null }, json: async () => GRANTED.body }
						: {
								status: 400,
								headers: { get: () => null },
								json: async () => ({ error: "authorization_pending" }),
							};
				}
				const next = routes[path]?.shift() ?? { status: 404 };
				if (path === "/api/device/email/verify" && next.status === 200) approved = true;
				return { status: next.status, headers: { get: () => null }, json: async () => next.body ?? {} };
			}) as unknown as typeof globalThis.fetch,
			// The poll waits on a short real tick, so the email steps run between polls.
			sleep: (ms: number, signal?: AbortSignal) =>
				new Promise<void>((resolve) => {
					clock += ms;
					const timer = setTimeout(resolve, 5);
					signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						resolve();
					});
				}),
			now: () => clock,
			env: { RELAY_SERVER: "https://relay.test" },
		};
		const states: RelaySignInState[] = [];
		const opened: string[] = [];
		const driver = new RelaySignInDriver({
			ports,
			setState: (state) => states.push(state),
			openUrl: (url) => opened.push(url),
		});
		const last = () => states.at(-1);
		return { driver, states, opened, posted, last };
	}

	/** A fresh start each time: the stand-in's answers are used up as they are given. */
	const start = () => ({
		"/api/device/challenge": [CHALLENGE],
		"/api/device/start": [STARTED],
	});

	it("asks for the address instead of opening a browser, sends it, takes the code, and links the machine", async () => {
		const { driver, opened, posted, last } = site({
			...start(),
			"/api/device/email": [{ status: 200, body: { sent: true, expires_in: 900, code_length: 6 } }],
			"/api/device/email/verify": [
				{ status: 400, body: { error: "invalid_code" } },
				{ status: 200, body: { approved: true } },
			],
		});
		const run = driver.start("email");
		await vi.waitFor(() => expect(last()).toMatchObject({ phase: "email", step: "address", triesLeft: 5 }));
		expect(opened).toEqual([]);

		await driver.submitEmail("not an address");
		expect(last()).toMatchObject({ step: "address", message: "That doesn't look like an email address." });

		await driver.submitEmail(" dana@acme.dev ");
		expect(last()).toMatchObject({ step: "code", sentTo: "dana@acme.dev", codeLength: 6 });
		expect(emailSentLine("dana@acme.dev")).toBe(
			"Sent a 6-digit code to dana@acme.dev. Type it here, or use the link in the email.",
		);
		expect(posted.find((each) => each.path === "/api/device/email")?.body).toEqual({
			device_code: "dc",
			email: "dana@acme.dev",
		});

		await driver.submitCode("111111");
		expect(last()).toMatchObject({ step: "code", triesLeft: 4, message: "That code isn't right. 4 tries left." });
		await driver.submitCode("123 456");
		expect(posted.filter((each) => each.path === "/api/device/email/verify").at(-1)?.body).toEqual({
			device_code: "dc",
			code: "123456",
		});
		await run;
		expect(last()).toMatchObject({ phase: "linked", account: "octocat" });
		expect(loadRelayAccount()).toMatchObject({ githubLogin: "octocat" });
	});

	it("says so plainly when the site has no email way yet, and offers GitHub", async () => {
		const { driver, last } = site({ ...start(), "/api/device/email": [{ status: 404 }] });
		const run = driver.start("email");
		await vi.waitFor(() => expect(last()).toMatchObject({ phase: "email", step: "address" }));
		await driver.submitEmail("dana@acme.dev");
		await run;
		expect(last()).toEqual({ phase: "failed", message: EMAIL_UNAVAILABLE });
		expect(EMAIL_UNAVAILABLE).toBe("Email sign-in isn't available yet; press g for GitHub.");
		expect(loadRelayAccount()).toBeUndefined();
	});

	it("stops taking codes after the fifth wrong one, and r asks for a new code", async () => {
		const { driver, last } = site(
			{
				...start(),
				"/api/device/email": [{ status: 200, body: { sent: true, expires_in: 900, code_length: 6 } }],
				"/api/device/email/verify": [
					{ status: 400, body: { error: "invalid_code" } },
					{ status: 429, body: { error: "too_many_attempts" } },
				],
			},
			false,
		);
		void driver.start("email");
		await vi.waitFor(() => expect(last()).toMatchObject({ phase: "email", step: "address" }));
		await driver.submitEmail("dana@acme.dev");
		await driver.submitCode("000000");
		await driver.submitCode("000001");
		expect(last()).toMatchObject({ step: "code", triesLeft: 0, message: wrongCodeLine(0) });
		expect(wrongCodeLine(0)).toBe(
			"That was the fifth wrong code. Use the link in the email, or press r for a new code.",
		);
		// No more codes are sent once none are left.
		await driver.submitCode("000002");
		expect(last()).toMatchObject({ step: "code", triesLeft: 0 });
		driver.dispose();
	});
});
