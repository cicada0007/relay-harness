/**
 * Sign in first (D-81) through the real CLI: `relay -p` with nobody at the terminal (a spawned process has none) warns
 * once on stderr and runs, as D-71 does; a machine that already used Relay gets its seven days; unset is on (24 Oct
 * 2026); off, nothing changes.
 * The faux provider answers, and the loopback guard proves nothing reaches the network.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	cleanupIsolatedCli,
	createIsolatedCliWorkspace,
	type IsolatedCliWorkspace,
	readLines,
	runIsolatedCli,
} from "./fixtures/isolated-cli.js";

const WARNING =
	"Relay: this machine is not signed in. Run relay login at a terminal. Not blocking, since no one is at this terminal.";

const savedSwitch = process.env.RELAY_SIGN_IN_FIRST;
afterEach(async () => {
	await cleanupIsolatedCli();
	if (savedSwitch === undefined) delete process.env.RELAY_SIGN_IN_FIRST;
	else process.env.RELAY_SIGN_IN_FIRST = savedSwitch;
});

function workspace(settings: Record<string, unknown> = {}): IsolatedCliWorkspace {
	const created = createIsolatedCliWorkspace("relay-sign-in-first-");
	writeFileSync(
		join(created.agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "faux-default", defaultModel: "model", ...settings }),
	);
	return created;
}

function ledger(dir: IsolatedCliWorkspace): Record<string, unknown> {
	return JSON.parse(readFileSync(join(dir.agentDir, "spend.json"), "utf8")) as Record<string, unknown>;
}

const print = ["--print", "--model", "faux-default/model", "hello"];

describe("relay -p with sign in first", () => {
	it("off (RELAY_SIGN_IN_FIRST=0), says nothing about signing in and records nothing", async () => {
		process.env.RELAY_SIGN_IN_FIRST = "0";
		const fresh = workspace();
		const result = await runIsolatedCli(fresh, print, { daemon: false });
		expect(result, result.stderr).toMatchObject({ code: 0 });
		expect(result.stdout).toContain("faux-default answered");
		expect(result.stderr).not.toContain("not signed in");
		expect(ledger(fresh).signInFirstSince).toBeUndefined();
		expect(readLines(fresh.networkLog)).toEqual([]);
	}, 60_000);

	it("on, a new machine with nobody at the terminal warns once and runs", async () => {
		process.env.RELAY_SIGN_IN_FIRST = "1";
		const fresh = workspace();
		const result = await runIsolatedCli(fresh, print, { daemon: false });
		expect(result, result.stderr).toMatchObject({ code: 0 });
		expect(result.stdout).toContain("faux-default answered");
		expect(result.stderr.split("\n").filter((line) => line === WARNING)).toHaveLength(1);
		const saved = ledger(fresh);
		expect(saved.signInFirstSince).toEqual(expect.any(String));
		expect(saved.signInFirstGraceUntil).toBeUndefined();
		expect(readLines(fresh.networkLog)).toEqual([]);
	}, 60_000);

	it("unset, it is on: a new machine is warned once and runs", async () => {
		delete process.env.RELAY_SIGN_IN_FIRST;
		const fresh = workspace();
		const result = await runIsolatedCli(fresh, print, { daemon: false });
		expect(result, result.stderr).toMatchObject({ code: 0 });
		expect(result.stderr.split("\n").filter((line) => line === WARNING)).toHaveLength(1);
		expect(ledger(fresh).signInFirstSince).toEqual(expect.any(String));
		expect(readLines(fresh.networkLog)).toEqual([]);
	}, 60_000);

	it("on, a machine that already used Relay has seven days, and is not warned in them", async () => {
		process.env.RELAY_SIGN_IN_FIRST = "1";
		const used = workspace({ onboardingShown: true });
		const result = await runIsolatedCli(used, print, { daemon: false });
		expect(result, result.stderr).toMatchObject({ code: 0 });
		expect(result.stderr).not.toContain("not signed in");
		const saved = ledger(used);
		const days =
			(Date.parse(String(saved.signInFirstGraceUntil)) - Date.parse(String(saved.signInFirstSince))) / 86_400_000;
		expect(days).toBe(7);
	}, 60_000);
});
