/**
 * T02 · First run in a repo, against the canvas: the design's own sample data at 137×40, row for row and colour by
 * role, and the keys its bottom row and GitHub question name.
 */

import chalk from "chalk";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type RepoFirstRunData,
	renderRepoFirstRun,
	repoFirstRunKey,
	snapshotStepRow,
	spinnerAt,
} from "../../../src/modes/interactive/components/repo-first-run.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { block, designRows, goldenBlock, plain, roleMismatches } from "./canvas-golden.js";

const T02_DATA: RepoFirstRunData = {
	version: "0.7.0",
	repoName: "scriptonia",
	branch: "main",
	agents: [
		{ name: "claude", installed: true, signedIn: true, plan: "Claude Max", model: "opus-5.5" },
		{ name: "codex", installed: true, signedIn: true, plan: "ChatGPT Pro", model: "gpt-6.1-sol" },
		{ name: "gemini", installed: false, signedIn: false, declared: true },
	],
	proof: { commands: ["pnpm test", "pnpm lint", "pnpm typecheck"], source: "package.json" },
	snapshot: {
		commit: "a41e1c",
		elapsedMs: 64_000,
		steps: [
			{ label: "install", state: "passed", ms: 41_000, exitCode: 0 },
			{ label: "test", state: "running", passed: 312, failed: 0, total: 412 },
			{ label: "build", state: "queued" },
		],
	},
	github: true,
	saved: true,
	usage: [
		{ provider: "claude", fiveHourPct: 12, weekPct: 40 },
		{ provider: "codex", fiveHourPct: 3, weekPct: 22 },
	],
	spinner: "⠸",
};

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("T02 · first run in a repo (canvas)", () => {
	const screen = () => ["~/code/scriptonia $ relay", ...renderRepoFirstRun(T02_DATA, 137, 40)];

	it("draws the design's rows exactly at 137×40", () => {
		expect(block(screen())).toEqual(goldenBlock("T02"));
	});

	it("colours every run in its role", () => {
		const rendered = screen();
		expect(roleMismatches(designRows("T02"), rendered, { skipRows: [0] })).toEqual([]);
	});

	it("fits 80×24 with the bottom row last", () => {
		const rows = renderRepoFirstRun(T02_DATA, 80, 24);
		for (const row of rows) expect(plain(row).length).toBeLessThanOrEqual(80);
		// Wrapped under the label column, never cut with an ellipsis.
		for (const row of rows) expect(plain(row)).not.toContain("…");
		expect(plain(rows.at(-1) ?? "")).toMatch(/^scriptonia main · setting up · step 6 of 6/);
	});

	it("ends at step 5 with Enter to go on where there is no GitHub app to install", () => {
		const rows = renderRepoFirstRun({ ...T02_DATA, github: false }, 137, 40).map(plain);
		expect(rows.some((row) => row.includes("GitHub"))).toBe(false);
		expect(rows.at(-1)).toMatch(/step 5 of 5 .*enter continue · esc skip, use defaults$/);
	});
});

describe("T02 snapshot rows", () => {
	it("say each step's state", () => {
		expect(plain(snapshotStepRow({ label: "build", state: "queued" }, "⠸"))).toBe("build      ○ queued");
		expect(plain(snapshotStepRow({ label: "install", state: "passed", ms: 41_000 }, "⠸"))).toBe("install    41s   ✓");
		expect(
			plain(
				snapshotStepRow({ label: "test", state: "failed", ms: 3_000, exitCode: 1, passed: 410, failed: 2 }, "⠸"),
			),
		).toBe("test       3s    ✗ exit 1 · 410 passed · 2 failed");
		expect(spinnerAt(0)).toBe("⠋");
		expect(spinnerAt(450)).toBe("⠼");
	});
});

describe("T02 keys", () => {
	it("Y installs the app, n is not now, esc skips with the defaults", () => {
		expect(repoFirstRunKey("Y", true)).toBe("install-app");
		expect(repoFirstRunKey("y", true)).toBe("install-app");
		expect(repoFirstRunKey("n", true)).toBe("not-now");
		expect(repoFirstRunKey("\u001b", true)).toBe("defaults");
		expect(repoFirstRunKey("\r", true)).toBeUndefined();
		expect(repoFirstRunKey("\r", false)).toBe("continue");
		expect(repoFirstRunKey("Y", false)).toBeUndefined();
	});
});
