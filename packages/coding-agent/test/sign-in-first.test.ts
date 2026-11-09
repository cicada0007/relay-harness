/**
 * Sign in first (D-81), on by default since 24 Oct 2026 and off with RELAY_SIGN_IN_FIRST=0: the switch, the machine's
 * place under it, the gate it feeds for every way Relay runs, and D-71's $20 retired while it is on. No network:
 * relayevals.com's answering is the catalogue's record on disk.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getModelCatalogCachePath } from "../src/core/model-catalog-cache.js";
import {
	SIGN_IN_FIRST_DEFAULT,
	SIGN_IN_FIRST_ENV,
	signInFirstEnabled,
} from "../src/core/relay-account/sign-in-first.js";
import {
	checkInMayStart,
	personPresent,
	spendGateHolds,
	spendGateNeedsYou,
	spendGateQueueRefusal,
	spendGateRefusalLines,
	spendGateState,
	spendGateWarning,
	spendLedgerPath,
	spendRunDecision,
	spendRunVerdict,
} from "../src/core/relay-account/spend.js";
import { clearRelayAccount, relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";

const dirs: string[] = [];
const switchBefore = process.env[SIGN_IN_FIRST_ENV];
afterEach(() => {
	if (switchBefore === undefined) delete process.env[SIGN_IN_FIRST_ENV];
	else process.env[SIGN_IN_FIRST_ENV] = switchBefore;
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-first-"));
	dirs.push(dir);
	return dir;
}

/** A ledger whose backfill settled, as every start since 0.6.113 leaves it. */
function seed(dir: string, totalUsd: number, extra: Record<string, string> = {}): void {
	const since = new Date(Date.now() - 86_400_000).toISOString();
	writeFileSync(
		spendLedgerPath(dir),
		JSON.stringify({ v: 1, totalUsd, countedSince: since, backfilledAt: since, ...extra }),
	);
}

function signIn(dir: string): void {
	saveRelayAccount(
		{
			server: "https://relayevals.com",
			producerId: `producer:${"a".repeat(64)}`,
			token: "tok_test_not_real",
			githubLogin: "dana",
			linkedAt: "2026-10-01T00:00:00.000Z",
		},
		relayAccountPath(dir),
	);
}

/** relayevals.com stopped answering: the catalogue's last attempt failed, with nothing since. */
function offline(dir: string): void {
	const now = Date.now();
	mkdirSync(join(dir, "catalog"), { recursive: true });
	writeFileSync(
		getModelCatalogCachePath(dir),
		JSON.stringify({
			version: 1,
			url: "https://relayevals.com/harness/models/catalog.v1.json",
			checkedAt: now - 60_000,
			fetchedAt: now - 3 * 3_600_000,
		}),
	);
}

describe("the switch", () => {
	it("is on by default, and RELAY_SIGN_IN_FIRST turns it on or off", () => {
		expect(SIGN_IN_FIRST_DEFAULT).toBe(true);
		expect(signInFirstEnabled({})).toBe(true);
		for (const on of ["1", "true", "yes", "on", " ON "])
			expect(signInFirstEnabled({ RELAY_SIGN_IN_FIRST: on })).toBe(true);
		for (const off of ["0", "false", "no", "off"])
			expect(signInFirstEnabled({ RELAY_SIGN_IN_FIRST: off })).toBe(false);
		expect(signInFirstEnabled({ RELAY_SIGN_IN_FIRST: "maybe" })).toBe(true);
	});
});

describe("off: exactly D-71", () => {
	it("records nothing, and a fresh machine is free until $10", () => {
		process.env[SIGN_IN_FIRST_ENV] = "0";
		const dir = agentDir();
		seed(dir, 0);
		expect(spendGateState({ agentDir: dir })).toMatchObject({ state: "free", rule: "spend" });
		expect(spendRunDecision(true, { agentDir: dir })).toBe("allow");
		expect(checkInMayStart({ agentDir: dir })).toBe(true);
	});

	it("ignores a record an earlier start made while it was on", () => {
		process.env[SIGN_IN_FIRST_ENV] = "0";
		const dir = agentDir();
		seed(dir, 12, { signInFirstSince: new Date(Date.now() - 30 * 86_400_000).toISOString() });
		expect(spendGateState({ agentDir: dir })).toMatchObject({ state: "footer", rule: "spend" });
		expect(spendRunDecision(true, { agentDir: dir })).toBe("allow");
	});

	it("keeps D-71's words", () => {
		expect(spendGateRefusalLines()[0]).toBe(
			"You've done $20 of work with Relay on this machine, so it's time to sign in.",
		);
		expect(spendGateWarning()).toContain("you've done $20 of work on this machine without signing in");
		expect(spendGateQueueRefusal()).toContain("You've done $20 of work with Relay on this machine");
		expect(spendGateNeedsYou()).toContain("One minute with GitHub.");
	});
});

describe("on, a fresh machine", () => {
	it("is asked before any work", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		const dir = agentDir();
		seed(dir, 0);
		const state = spendGateState({ agentDir: dir });
		expect(state).toMatchObject({ state: "gated", rule: "first", offline: false, totalUsd: 0 });
		expect(spendGateHolds(state)).toBe(true);
	});

	it("refuses with a person at the terminal, and warns once without one, in its own words", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		const dir = agentDir();
		seed(dir, 0);
		expect(spendRunVerdict(true, { agentDir: dir })).toEqual({ decision: "refuse", rule: "first" });
		expect(spendRunVerdict(false, { agentDir: dir })).toEqual({ decision: "warn", rule: "first" });
		expect(spendGateRefusalLines("first")).toEqual([
			"Sign in to Relay first. It's free and takes a minute.",
			"Run relay login once at a terminal, then run this again.",
		]);
		expect(spendGateWarning("first")).toBe(
			"Relay: this machine is not signed in. Run relay login at a terminal. Not blocking, since no one is at this terminal.",
		);
		expect(spendGateQueueRefusal("first")).toBe(
			"Sign in to Relay first. Run relay login, then start the run again. Your queue is waiting where you left it.",
		);
		expect(spendGateNeedsYou("first")).toBe(
			"Sign in before your next run: relay login. It takes a minute. Your queue is waiting where you left it.",
		);
	});

	it("CI is nobody at the terminal: one warning, and the run goes on", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		const dir = agentDir();
		seed(dir, 0);
		const present = personPresent({ CI: "true" }, { isTTY: true }, { isTTY: true });
		expect(present).toBe(false);
		expect(spendRunDecision(present, { agentDir: dir })).toBe("warn");
	});

	it("offline, nobody is held up", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		const dir = agentDir();
		seed(dir, 0);
		offline(dir);
		const state = spendGateState({ agentDir: dir });
		expect(state).toMatchObject({ state: "gated", rule: "first", offline: true });
		expect(spendGateHolds(state)).toBe(false);
		expect(spendRunDecision(true, { agentDir: dir })).toBe("allow");
		expect(checkInMayStart({ agentDir: dir })).toBe(true);
	});

	it("signing in removes it, and signing out brings it back", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		const dir = agentDir();
		seed(dir, 0);
		signIn(dir);
		expect(spendGateState({ agentDir: dir })).toMatchObject({ state: "free", signedIn: true });
		expect(spendRunDecision(true, { agentDir: dir })).toBe("allow");
		clearRelayAccount(relayAccountPath(dir));
		expect(spendGateState({ agentDir: dir })).toMatchObject({ state: "gated", rule: "first" });
	});

	it("holds scheduled check-ins back until the sign-in", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		const dir = agentDir();
		seed(dir, 0);
		expect(checkInMayStart({ agentDir: dir })).toBe(false);
	});
});

describe("on, a machine that already uses Relay", () => {
	it("has no days of grace: it is asked now, even with a grace an earlier version recorded", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		const now = Date.parse("2026-10-23T12:00:00.000Z");
		const dir = agentDir();
		seed(dir, 3.5, {
			signInFirstSince: new Date(now - 86_400_000).toISOString(),
			signInFirstGraceUntil: new Date(now + 6 * 86_400_000).toISOString(),
		});
		const state = spendGateState({ agentDir: dir, now });
		expect(state).toMatchObject({ state: "gated", rule: "first" });
		expect(state.graceUntil).toBeUndefined();
		expect(spendRunDecision(true, { agentDir: dir, now })).toBe("refuse");
	});

	it("retires the $20: the rule is sign in first's at any spend", () => {
		process.env[SIGN_IN_FIRST_ENV] = "1";
		for (const spent of [0, 12, 16, 40]) {
			const dir = agentDir();
			seed(dir, spent);
			expect(spendGateState({ agentDir: dir })).toMatchObject({ state: "gated", rule: "first" });
		}
	});
});
