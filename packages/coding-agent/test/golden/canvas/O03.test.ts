/**
 * O03, first run's first screen. The canvas drew a white capsule, three lines of welcome and "Press enter to sign in";
 * since 12 Nov 2026 (decision 27, "make it tasteful") the capsule is in Relay's violets with its baton at rest, the
 * welcome is tighter, and the ways in are listed by name. The rows below are that design, row for row.
 */

import chalk from "chalk";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, it } from "vitest";
import { setRelayWelcome } from "../../../src/modes/interactive/relay-welcome.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { o03 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O03", () => {
	it("draws the welcome, the stepper and the ways in", () => {
		expect(o03().map((row) => stripAnsi(row))).toEqual([
			"          ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·",
			"    ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·",
			"  ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·",
			"    ·   ·   ·   ·      ▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄      ·   ·   ·   ·",
			"  ·   ·   ·   ·      ▄▀                   ▀▄  ·   ·   ·   ·",
			"    ·   ·   ·   ·    █      · · →          █    ·   ·   ·   ·",
			"  ·   ·   ·   ·      ▀▄        ▄▄▄        ▄▀  ·   ·   ·   ·",
			"    ·   ·   ·   ·      ▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀      ·   ·   ·   ·",
			"  ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·",
			"    ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·",
			"          ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·   ·",
			"",
			"  Welcome to Relay  v0.6.122",
			"",
			// D-116 (17 Nov 2026): a task starts one attempt; "in parallel" was no longer true.
			"  Give it a task. It runs claude or codex on it,",
			"  proves the result with your tests, and opens a PR.",
			"  You can walk away.",
			"",
			"  ● Sign in   ○ Connect agents   ○ Pick a repo   ○ First task        step 1 of 4 · about 2 min",
			"",
			"  Sign in to start. It's free.",
			"  ╭────────────────────────────────────────────╮",
			"  │ ❯ 1. Continue with GitHub                  │",
			"  │   2. Continue with Google                  │",
			"  │   3. Continue with Agent ID                │",
			"  ╰────────────────────────────────────────────╯",
			"  Opens relayevals.com in your browser. Relay never sees your code,",
			"  prompts or files. Your Claude and ChatGPT logins come next and stay yours.",
			"",
			`↑↓ choose · enter continue · ctrl+c quit${" ".repeat(83)}~ · relay 0.6.122`,
		]);
	});

	it("D-119: with Relay's models known to be on, says they need nothing set up, and claude and codex are extras", () => {
		setRelayWelcome(true);
		try {
			const rows = o03().map((row) => stripAnsi(row));
			const at = rows.indexOf("  Welcome to Relay  v0.6.122");
			expect(rows.slice(at + 2, at + 5)).toEqual([
				"  Give it a task. It does the work with Relay's own models,",
				"  proves the result with your tests, and opens a PR.",
				"  Nothing to set up. It uses Claude Code or Codex too, if you have them.",
			]);
			expect(rows).toContain("  prompts or files.");
			expect(rows.join("\n")).not.toContain("logins come next");
		} finally {
			setRelayWelcome(false);
		}
	});

	it("paints the capsule in Relay's violets, lit from above, and the way the cursor is on in green", () => {
		const rows = o03();
		expect(rows[3]).toContain("\x1b[38;2;185;173;255m");
		expect(rows[7]).toContain("\x1b[38;2;110;86;207m");
		expect(stripAnsi(rows[22])).toContain("❯ 1. Continue with GitHub");
		expect(rows[22]).not.toBe(stripAnsi(rows[22]));
	});
});
