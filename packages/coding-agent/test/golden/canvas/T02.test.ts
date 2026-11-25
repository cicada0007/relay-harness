/**
 * T02 · the first `relay` in a repository, as the TUI craft spec (25 Nov 2026, §5 tweak 2) has it: a few plain rows of
 * what Relay found, a question before .relay/config.toml is written, and a missing tool said as missing. The canvas's
 * six-section screen (numbered Agents, Proof, Scope, Budget, Snapshot, GitHub) is retired with it.
 */

import chalk from "chalk";
import { beforeAll, describe, expect, it } from "vitest";
import {
	mainWords,
	type RepoFirstRunData,
	renderRepoFirstRun,
	repoFirstRunKey,
	spinnerAt,
} from "../../../src/modes/interactive/components/repo-first-run.js";
import { ink } from "../../../src/modes/interactive/components/repo-screen-parts.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { plain } from "./canvas-golden.js";

/** What a person saw on 25 Nov in shop: Relay's models, python3 -m pytest, 2 of 4 tests failing on main. */
const SHOP: RepoFirstRunData = {
	repoName: "shop",
	branch: "main",
	agents: [
		{ name: "claude", installed: false, signedIn: false },
		{ name: "codex", installed: false, signedIn: false },
	],
	proof: { commands: ["python3 -m pytest"], source: "test_textutil.py" },
	snapshot: {
		commit: "125ec1",
		elapsedMs: 1_000,
		steps: [{ label: "test", state: "failed", command: "python3 -m pytest", exitCode: 1, passed: 2, failed: 2 }],
		done: { green: false },
	},
	github: false,
	question: "save",
	relayModels: true,
	keepsAwake: false,
};

const text = (data: RepoFirstRunData, width = 120) => renderRepoFirstRun(data, width).map(plain);

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("T02 · the first relay in a repository", () => {
	it("says what Relay found in a few plain rows, then asks before saving (120 columns)", () => {
		expect(text(SHOP)).toEqual([
			"",
			"  shop · main",
			"",
			"  Tests    python3 -m pytest · 2 of 4 pass on main right now",
			"  AI       Relay's models, paid from your credits",
			"           code and prompts go via Relay to Amazon Bedrock · Relay keeps no text",
			"  Rules    edits code and tests on its own copy · never pushes to main or reads ~ or .env",
			"",
			"  Save these to .relay/config.toml so your team gets them too?",
			"  y or enter save · n not now",
		]);
	});

	it("fits 80 columns, wrapped under its own column, never cut", () => {
		const rows = text(SHOP, 80);
		for (const row of rows) expect(row.length).toBeLessThanOrEqual(80);
		for (const row of rows) expect(row).not.toContain("…");
		expect(rows).toContain("  Rules    edits code and tests on its own copy · never pushes to main or reads");
		expect(rows).toContain("           ~ or .env");
		expect(rows.at(-1)).toBe("  y or enter save · n not now");
	});

	it("never says the old screen's words", () => {
		const all = [
			text(SHOP),
			text({ ...SHOP, github: true, question: "github", saved: "saved", keepsAwake: true }),
			text({ ...SHOP, relayModels: false, agents: [{ name: "claude", installed: true, signedIn: true }] }),
		]
			.flat()
			.join("\n");
		for (const gone of [
			"Proof",
			"Scope",
			"Snapshot",
			"parked",
			"sandboxed",
			"first run",
			"setting up",
			/step \d of \d/u,
			/^\s*\d {2}\w/mu,
			"allowed",
			"main is red",
			"Saved to .relay/config,",
			"|",
			"—",
		]) {
			expect(all).not.toMatch(gone);
		}
	});

	it("colours only the glyph, never the words (spec §1 rule 1)", () => {
		const saved = renderRepoFirstRun({ ...SHOP, saved: "saved", question: undefined }, 120).at(-1) ?? "";
		expect(plain(saved)).toBe("  ✓ Saved .relay/config.toml. Commit it to share with your team.");
		// The tick is green; the words after it are plain text.
		expect(saved).toContain(ink.green("✓"));
		expect(saved).toContain(ink.text("Saved .relay/config.toml. Commit it to share with your team."));
		const row = renderRepoFirstRun(SHOP, 120)[3] ?? "";
		expect(row).toContain(ink.dim(" · 2 of 4 pass on main right now"));
	});

	it("names the plans that do the work when claude or codex is signed in, and what a task may use", () => {
		const rows = text({
			...SHOP,
			relayModels: false,
			agents: [
				{ name: "claude", installed: true, signedIn: true, plan: "Claude Max" },
				{ name: "codex", installed: true, signedIn: true, plan: "ChatGPT Pro" },
				{ name: "gemini", installed: false, signedIn: false, declared: true },
			],
			proof: { commands: ["pnpm test", "pnpm lint", "pnpm typecheck"], source: "package.json" },
		});
		expect(rows).toContain("  AI       Claude Code on your Claude Max plan · Codex CLI on your ChatGPT Pro plan");
		expect(rows).toContain("           a task pauses at 25% of a 5-hour window · no API keys, no API bill");
		expect(rows).toContain("           also runs pnpm lint · pnpm typecheck");
		expect(rows.join("\n")).not.toContain("gemini");
	});

	it("says Relay keeps the laptop awake only on a Mac", () => {
		expect(text({ ...SHOP, keepsAwake: true })).toContain(
			"           Keep the laptop plugged in; Relay keeps it awake.",
		);
		expect(text(SHOP).join("\n")).not.toContain("awake");
	});

	it("asks the GitHub question as one row, after the save question, where there is an app to install", () => {
		const rows = text({ ...SHOP, github: true, question: "github", saved: "saved" });
		expect(rows.slice(-4)).toEqual([
			"",
			"  ✓ Saved .relay/config.toml. Commit it to share with your team.",
			"  Install the Relay app on shop so @relay works on issues?",
			"  y yes · n not now",
		]);
		expect(text(SHOP).join("\n")).not.toContain("GitHub");
		expect(text(SHOP).join("\n")).not.toContain("Relay app");
	});

	it("says what was done with the answer", () => {
		expect(text({ ...SHOP, question: undefined, saved: "not-now" }).at(-1)).toBe(
			"  Nothing saved. relay init saves these any time.",
		);
		expect(text({ ...SHOP, question: undefined, saved: "kept" }).at(-1)).toBe(
			"  ✓ .relay/config.toml is already here, so it was kept as it is.",
		);
	});
});

describe("T02 · how main stands", () => {
	const test = (step: Partial<NonNullable<RepoFirstRunData["snapshot"]>["steps"][number]>, done = true) => ({
		elapsedMs: 1,
		steps: [{ label: "test" as const, state: "failed" as const, command: "python3 -m pytest", ...step }],
		...(done ? { done: { green: step.state === "passed" } } : {}),
	});

	it("is calm while it checks", () => {
		expect(mainWords(undefined)).toBe("● checking main…");
		expect(mainWords(test({ state: "running", passed: 3, failed: 0 }, false))).toBe("● checking main…");
		expect(text({ ...SHOP, snapshot: undefined })[3]).toBe("  Tests    python3 -m pytest · ● checking main…");
	});

	it("keeps the counts of real failures, and says a pass plainly", () => {
		expect(mainWords(test({ exitCode: 1, passed: 2, failed: 2 }))).toBe("2 of 4 pass on main right now");
		expect(mainWords(test({ exitCode: 1, passed: 410, failed: 2, total: 412 }))).toBe(
			"410 of 412 pass on main right now",
		);
		expect(mainWords(test({ exitCode: 1 }))).toBe("the tests fail on main right now");
		expect(mainWords(test({ state: "passed", exitCode: 0, passed: 4, failed: 0 }))).toBe(
			"all 4 pass on main right now",
		);
		expect(mainWords(test({ exitCode: null, timedOut: true }))).toBe("the tests didn't finish on main in 15 minutes");
	});

	it("says a missing tool is missing, with the one next step, and never calls main red", () => {
		const missing = test({ exitCode: 1, missing: { tool: "pytest", next: "pip install pytest" } });
		expect(mainWords(missing)).toBe("pytest isn't installed here, so the tests can't run yet · → pip install pytest");
		const rows = text({ ...SHOP, snapshot: missing }, 120);
		expect(rows[3]).toBe(
			"  Tests    python3 -m pytest · pytest isn't installed here, so the tests can't run yet · → pip install pytest",
		);
		expect(rows.join("\n")).not.toMatch(/\bred\b|fail/u);
		// An install step that could not run, or failed, keeps the tests from running.
		expect(
			mainWords({
				elapsedMs: 1,
				steps: [
					{ label: "install", state: "failed", command: "pnpm install", exitCode: 127, missing: { tool: "pnpm" } },
					{ label: "test", state: "queued" },
				],
				done: { green: false },
			}),
		).toBe("pnpm isn't installed here, so the tests can't run yet");
		expect(
			mainWords({
				elapsedMs: 1,
				steps: [
					{ label: "install", state: "failed", command: "npm ci", exitCode: 1 },
					{ label: "test", state: "queued" },
				],
				done: { green: false },
			}),
		).toBe("npm ci fails on main right now, so the tests can't run yet");
	});

	it("says no tests were found where there are none", () => {
		expect(text({ ...SHOP, proof: { commands: [] }, snapshot: undefined })[3]).toBe(
			"  Tests    none found in this repository yet",
		);
	});
});

describe("T02 keys", () => {
	it("y saves, n and esc are not now, ctrl+c quits; the GitHub question takes y and n the same way", () => {
		expect(repoFirstRunKey("y", "save")).toBe("save");
		expect(repoFirstRunKey("Y", "save")).toBe("save");
		expect(repoFirstRunKey("n", "save")).toBe("not-now");
		expect(repoFirstRunKey("\u001b", "save")).toBe("not-now");
		expect(repoFirstRunKey("\r", "save")).toBe("save");
		expect(repoFirstRunKey("\r", "github")).toBeUndefined();
		expect(repoFirstRunKey("\u0003", "save")).toBe("quit");
		expect(repoFirstRunKey("y", "github")).toBe("install-app");
		expect(repoFirstRunKey("n", "github")).toBe("not-now");
		expect(spinnerAt(0)).toBe("⠋");
		expect(spinnerAt(450)).toBe("⠼");
	});
});
