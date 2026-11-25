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
			// 20 Nov 2026: Relay's own models are launched, so the welcome names them beside claude and codex.
			// 25 Nov 2026 (the TUI craft spec): plain words for the checks, and no "You can walk away".
			"  Give it a task. It works with Relay's own models or your claude or codex,",
			"  checks the work with your tests, and opens a PR.",
			"",
			"  ● Sign in   ○ Connect agents   ○ Pick a repo   ○ First task        step 1 of 4 · about 2 min",
			"",
			"  Sign in to start. It's free.",
			"  ╭────────────────────────────────────────────╮",
			"  │ ❯ 1. Continue with GitHub                  │",
			"  │   2. Continue with Google                  │",
			"  │   3. Continue with Agent ID                │",
			"  ╰────────────────────────────────────────────╯",
			// 20 Nov 2026: "Relay never sees your code, prompts or files" was not so on Relay's models.
			"  Opens relayevals.com in your browser. Claude and ChatGPT logins stay yours.",
			"  On your own plan or API key, Relay never sees your code or prompts.",
			"  On Relay's models they go via Relay to Amazon Bedrock. Relay keeps no text.",
			"",
			`↑↓ choose · enter continue · ctrl+c quit${" ".repeat(83)}~ · relay 0.6.122`,
		]);
	});

	it("draws one welcome whether or not Relay's models have answered: nothing swaps under the reader (25 Nov 2026)", () => {
		const before = o03().map((row) => stripAnsi(row));
		setRelayWelcome(true);
		try {
			const rows = o03().map((row) => stripAnsi(row));
			const at = rows.indexOf("  Welcome to Relay  v0.6.122");
			expect(rows.slice(at, at + 4)).toEqual(before.slice(at, at + 4));
			expect(rows.join("\n")).not.toContain("any key skips");
			// The ways in, listed after Esc only, still say what comes next on Relay's models.
			expect(rows).toContain("  Opens relayevals.com in your browser.");
			expect(rows).toContain("  On Relay's models they go via Relay to Amazon Bedrock. Relay keeps no text.");
			expect(rows.join("\n")).not.toContain("logins stay yours");
		} finally {
			setRelayWelcome(false);
		}
	});

	it("paints the capsule in Relay's violets, lit from above, and the way the cursor is on in green", () => {
		const rows = o03();
		expect(rows[3]).toContain("\x1b[38;2;185;173;255m");
		expect(rows[7]).toContain("\x1b[38;2;110;86;207m");
		expect(stripAnsi(rows[21])).toContain("❯ 1. Continue with GitHub");
		expect(rows[21]).not.toBe(stripAnsi(rows[21]));
	});
});
