/**
 * ACCT-03: `relay upgrade` signs the machine in first, at a plain terminal (LOGIN_PLAN §3 P1).
 *
 * The sign-in is the real driver against a fake server whose clock only moves when the client sleeps; the keys, the
 * clipboard and the browser are stand-ins; the account is written to a scratch agent folder. Nothing reaches
 * relayevals.com, GitHub or this machine's clipboard.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runUpgradeCommand, type UpgradeCommandOptions } from "../src/cli/plan-command.js";
import { signInAtTerminal, type TerminalKeys, type TerminalSignInOutcome } from "../src/cli/relay-sign-in-terminal.js";
import { APP_NAME, ENV_AGENT_DIR } from "../src/config.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { loadRelayAccount } from "../src/core/relay-account/store.js";
import { RELAY_CODE_REQUEST } from "../src/modes/interactive/relay-sign-in-flow.js";
import type { ClipboardTarget } from "../src/utils/clipboard.js";

const START_CLOCK = Date.parse("2026-09-19T12:00:00Z");

let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "relay-upgrade-"));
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
const STARTED_AGAIN = { status: 200, body: { ...STARTED.body, device_code: "dc-2", user_code: "RLAY-E5F6-G7H8" } };
const PENDING = { status: 400, body: { error: "authorization_pending" } };
const GRANTED = {
	status: 200,
	body: { access_token: "cli-token", producer_id: "producer:abc", github_login: "octocat" },
};

/**
 * A fake server. With `hold`, a sleep waits for the abort a cancel sends, so a test can press a key while the sign-in
 * is waiting; otherwise time only moves when the client sleeps.
 */
function fakePorts(responses: FakeResponse[], options: { hold?: boolean } = {}): DeviceLoginPorts {
	let clock = START_CLOCK;
	return {
		fetch: (async () => {
			const next = responses.shift() ?? { status: 500 };
			return { status: next.status, headers: { get: () => null }, json: async () => next.body ?? {} };
		}) as unknown as typeof globalThis.fetch,
		sleep: (ms: number, signal?: AbortSignal) =>
			options.hold
				? new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
				: Promise.resolve().then(() => {
						clock += ms;
					}),
		now: () => clock,
		env: { RELAY_SERVER: "https://relay.test" },
	};
}

/** Keys a test presses, and whether the sign-in stopped listening. */
function fakeKeys() {
	let handler: ((key: string) => void) | undefined;
	let stopped = false;
	const keys: TerminalKeys = {
		listen(onKey) {
			handler = onKey;
			return () => {
				stopped = true;
				handler = undefined;
			};
		},
	};
	return { keys, press: (key: string) => handler?.(key), stopped: () => stopped };
}

function terminal(
	responses: FakeResponse[],
	options: { hold?: boolean; copy?: (code: string) => Promise<ClipboardTarget | undefined> } = {},
) {
	let output = "";
	const opened: string[] = [];
	const { keys, press, stopped } = fakeKeys();
	const outcome = signInAtTerminal({
		ports: fakePorts(responses, options),
		write: (text) => {
			output += text;
		},
		keys,
		openUrl: (url) => opened.push(url),
		...(options.copy ? { copyCode: options.copy } : {}),
		redraw: true,
	});
	// Without the redraws: what a person reads once the line settles.
	const plain = () => output.replace(/\r\u001b\[2K/gu, "\n");
	return { outcome, output: plain, opened, press, stopped };
}

describe("the Relay sign-in at a plain terminal", () => {
	it("prints the page, the code and the wait, copies the code, and ends signed in", async () => {
		const copied: string[] = [];
		const run = terminal([CHALLENGE, STARTED, PENDING, PENDING, GRANTED], {
			copy: async (code) => {
				copied.push(code);
				return "system";
			},
		});

		await expect(run.outcome).resolves.toEqual({ kind: "linked", account: "octocat" });
		const text = run.output();
		expect(text).toContain("  Open   https://relay.test/device   (on any device)");
		expect(text).toContain("  Code   RLAY-A1B2-C3D4");
		expect(text).toContain("Waiting for approval");
		expect(text).toContain("Code copied to the clipboard.");
		expect(text).toContain("Signed in to Relay as @octocat.");
		expect(copied).toEqual(["RLAY-A1B2-C3D4"]);
		expect(run.opened).toEqual(["https://relay.test/device"]);
		expect(loadRelayAccount()).toMatchObject({ token: "cli-token", githubLogin: "octocat" });
		expect(run.stopped()).toBe(true);
	});

	it("asks for a new code on r when the code expired, says what it asked for, and signs in with the new one", async () => {
		const run = terminal([
			CHALLENGE,
			STARTED,
			{ status: 400, body: { error: "expired_token" } },
			CHALLENGE,
			STARTED_AGAIN,
			GRANTED,
		]);

		await vi.waitFor(() => expect(run.output()).toContain("Press r or Enter for a new code, or q to stop."));
		expect(run.output()).toContain("The code expired before it was approved.");
		expect(run.output()).toContain(RELAY_CODE_REQUEST);
		run.press("x");
		run.press("r");

		await expect(run.outcome).resolves.toMatchObject({ kind: "linked" });
		expect(run.output()).toContain("  Code   RLAY-E5F6-G7H8");
	});

	it("asks for a new code on Enter after a declined one too", async () => {
		const run = terminal([
			CHALLENGE,
			STARTED,
			{ status: 400, body: { error: "access_denied" } },
			CHALLENGE,
			STARTED_AGAIN,
			GRANTED,
		]);

		await vi.waitFor(() => expect(run.output()).toContain("The code was declined on the sign-in page."));
		run.press("\r");
		await expect(run.outcome).resolves.toMatchObject({ kind: "linked" });
	});

	it("stops on q at a code that ended, and writes no account", async () => {
		const run = terminal([CHALLENGE, STARTED, { status: 400, body: { error: "expired_token" } }]);

		await vi.waitFor(() => expect(run.output()).toContain("Press r or Enter"));
		run.press("q");

		await expect(run.outcome).resolves.toEqual({ kind: "cancelled" });
		expect(loadRelayAccount()).toBeUndefined();
		expect(run.stopped()).toBe(true);
	});

	it("stops on Esc or Ctrl+C while it waits, and the wait ends at once", async () => {
		for (const key of ["\u001b", "\u0003"]) {
			const run = terminal([CHALLENGE, STARTED], { hold: true });
			await vi.waitFor(() => expect(run.output()).toContain("Waiting for approval"));
			run.press(key);
			await expect(run.outcome).resolves.toEqual({ kind: "cancelled" });
		}
		expect(loadRelayAccount()).toBeUndefined();
	});

	it("ends on any other failure with the sign-in's own words", async () => {
		const run = terminal([CHALLENGE, { status: 401, body: { error: "invalid_claim" } }]);

		const outcome = await run.outcome;
		expect(outcome.kind).toBe("failed");
		expect(run.output()).toContain("Sign-in was refused");
	});
});

describe("relay upgrade", () => {
	function capture(options: UpgradeCommandOptions = {}) {
		const logs: string[] = [];
		const errors: string[] = [];
		const opened: string[] = [];
		const signIn = vi.fn(async (): Promise<TerminalSignInOutcome> => ({ kind: "linked", account: "octocat" }));
		const refreshPlan = vi.fn();
		const merged: UpgradeCommandOptions = {
			log: (line) => logs.push(line),
			error: (line) => errors.push(line),
			openUrl: (url) => opened.push(url),
			signIn,
			refreshPlan,
			env: {},
			...options,
		};
		return { options: merged, logs, errors, opened, signIn, refreshPlan };
	}

	it("opens the page as before on a machine already signed in, and signs nothing in", async () => {
		const run = capture({ signedIn: () => true, interactive: false });

		expect(await runUpgradeCommand([], run.options)).toBe(0);

		expect(run.signIn).not.toHaveBeenCalled();
		expect(run.opened).toEqual(["https://relayevals.com/upgrade?plan=pro&interval=month"]);
		expect(run.logs).toContain("  https://relayevals.com/upgrade?plan=pro&interval=month");
		expect(run.refreshPlan).toHaveBeenCalledOnce();
	});

	it("signs a signed-out machine in first, then opens the page", async () => {
		let signedIn = false;
		const run = capture({
			signedIn: () => signedIn,
			interactive: true,
			signIn: async () => {
				signedIn = true;
				return { kind: "linked", account: "octocat" };
			},
		});

		expect(await runUpgradeCommand(["team", "--yearly"], run.options)).toBe(0);

		expect(run.logs[0]).toBe("Sign in to Relay with GitHub first, so the plan reaches this machine.");
		expect(run.logs).toContain("Starting Team:");
		expect(run.opened).toEqual(["https://relayevals.com/upgrade?plan=team&interval=year"]);
	});

	it("opens nothing when the sign-in is stopped or fails, and says how to start again", async () => {
		for (const outcome of [
			{ kind: "cancelled" },
			{ kind: "failed", message: "Sign-in was refused." },
		] satisfies TerminalSignInOutcome[]) {
			const run = capture({ signedIn: () => false, interactive: true, signIn: async () => outcome });

			expect(await runUpgradeCommand([], run.options)).toBe(1);

			expect(run.opened).toEqual([]);
			expect(run.refreshPlan).not.toHaveBeenCalled();
			expect(run.errors).toEqual([`Not signed in, so nothing was opened. \`${APP_NAME} upgrade\` starts again.`]);
		}
	});

	it("refuses a run nobody is watching, names the command to run in a terminal, and opens nothing", async () => {
		const run = capture({ signedIn: () => false, interactive: false });

		expect(await runUpgradeCommand(["pro", "--yearly"], run.options)).toBe(1);

		expect(run.signIn).not.toHaveBeenCalled();
		expect(run.opened).toEqual([]);
		expect(run.logs).toEqual([]);
		expect(run.errors.join("\n")).toContain(`Run \`${APP_NAME} upgrade pro --yearly\` in a terminal`);
		expect(run.errors.join("\n")).toContain("/account login");
	});

	it("reads CI as nobody watching, even at a terminal", async () => {
		const run = capture({ signedIn: () => false, env: { CI: "true" } });
		// Both ends a terminal, as a CI job with a pseudo-terminal has them: only CI says nobody is there.
		const saved = [process.stdin, process.stdout].map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
		for (const stream of [process.stdin, process.stdout]) {
			Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
		}
		try {
			expect(await runUpgradeCommand(["--pack"], run.options)).toBe(1);
		} finally {
			[process.stdin, process.stdout].forEach((stream, index) => {
				const descriptor = saved[index];
				if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
				else Reflect.deleteProperty(stream, "isTTY");
			});
		}
		expect(run.signIn).not.toHaveBeenCalled();
		expect(run.opened).toEqual([]);
	});
});
