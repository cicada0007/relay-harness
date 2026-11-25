/**
 * C01 · Welcome (the first start after an update). The canvas draws the banner 145 cells wide in a window it calls
 * 140×44, so the banner is drawn at 145 here; in a real window it takes the window's width.
 *
 * Rows 0–17 (the shell's line, the banner and the note under it) are this screen's own and must equal the canvas.
 * The bottom rows are the prompt and the status line every screen shares, and C01 draws them unlike every T-series
 * screen and T00's kit (a boxed prompt; "scriptonia ⎇ main · 1 working · 2 need you · ? shortcuts"); Relay draws them
 * as T00 and T03/T04/T23 do. Those rows are a canvas conflict, listed in `CONFLICTS`, not a difference this test hides.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { headerText, updateNews } from "../../../src/modes/interactive/components/chat-header.js";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { expectRewritten, outsideRewrites, type Rewrites } from "./decision-28.js";
import { arm, board, header, hostFor, NOW, task } from "./design-data.js";
import { forceColour, goldenTextRows, loadGolden, roleDifferences, shellLine, textRows } from "./screen.js";

const VIEWS = [
	task({
		id: "214",
		name: "#214",
		title: "Login loops on Safari",
		state: "stopped",
		stop: { cause: "needs WebKit, not in the sandbox you allowed" },
	}),
	task({
		id: "upload-limits",
		name: "upload-limits",
		title: "upload-limits",
		state: "proven",
		proof: { level: "L2", by: "codex", checks: [], notVerified: [] },
		pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
	}),
	task({
		id: "stream-exports",
		name: "stream-exports",
		title: "Stream exports",
		state: "running",
		arms: [arm("codex", { usage5hPct: 4, phase: "verifying" }), arm("claude", { usage5hPct: 6 })],
		times: { createdAt: NOW - 20 * 60_000, startedAt: NOW - (6 * 60_000 + 10_000), updatedAt: NOW - 5_000 },
	}),
];

/** The news as the chat builds it after an update: two lines of the changelog entry, then the ^D tip (round 2). */
const NEWS = updateNews(
	[
		"- Refactors in TypeScript repos now try claude first. The router learned it from your outcomes.",
		"- `/why` explains any route or pick, with the numbers behind it.",
		"- A third line the banner has no room for.",
	].join("\n"),
);

/** Canvas conflicts: the rows C01 draws unlike T00 and the T-series, and which they follow. */
const CONFLICTS = {
	codexShare: "C01 says 'Claude 6% · codex 4%'; T04 capitalises both ('Claude 8% · Codex 5%'), which Relay follows",
	prompt: "C01 boxes the prompt (╭ › Ask anything… ╮); T00 draws it between two rules, which Relay follows",
	statusLine:
		"decision 13: the T-pages form everywhere ('scriptonia main · 1 running ·  2  need you … ? keys'), not C01's 'scriptonia ⎇ main · 1 working · 2 need you · ? shortcuts'",
};

/**
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): the rule a task pauses by in §6's words ("a task pauses at 25% of a
 * 5-hour window"); each Needs you row with its state's glyph and word ("✗ stopped", "✓ done · tests pass · your CI
 * passed · ready for your review", never "proven ✓ L2 by codex · Relay's tests + your CI · ready to merge"); the
 * running row in the board's words and "Checking the work…" for "Verifying codex's final commit"; and the note under
 * the box without "first run" as a label.
 */
const DECISION_28: Rewrites = {
	4: "│                                          │   #214     Login loops on Safari — ✗ stopped · needs WebKit, not in the sandbox you allowed        │",
	5: "│               Updated to 0.7             │   PR #231  upload-limits — ✓ done · tests pass · your CI passed · ready for your review            │",
	8: "│             claude ✓ Claude Max          │   ⠿ stream-exports  working · 6m 10s · Checking the work… · Claude 6% · ChatGPT 4% of 5h           │",
	10: "│         a task pauses at 25% of 5h       │   What's new in 0.7                                                                                │",
	16: "  This shows once after an install or an update. Next time, the top is one line:",
};

function render(): string[] {
	const width = 145;
	const host = hostFor(width, 44, VIEWS);
	const home = new HomeBlock(host, {
		welcome: () => ({
			version: "0.7.0",
			kind: "updated",
			agents: header.agents(),
			cwd: header.cwd(),
			news: NEWS,
			nextTop: theme.fg("muted", headerText(header, width - 2)),
		}),
	});
	host.appendToChat(home);
	home.setBoard(board(VIEWS));
	const rows = [shellLine(), ...home.render(width)];
	home.dispose();
	return rows;
}

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("C01 · Welcome", () => {
	test("the canvas conflicts on this screen are written down", () => {
		expect(Object.keys(CONFLICTS)).toEqual(["codexShare", "prompt", "statusLine"]);
	});

	test("the banner and the note under it are the canvas's rows", () => {
		const golden = goldenTextRows(loadGolden("C01")).slice(0, 18);
		const expected = golden.map((row) => row.replace("Claude 6% · codex 4%", "Claude 6% · Codex 4%"));
		expectRewritten("C01", expected, textRows(render()).slice(0, 18), 0, DECISION_28);
	});

	test("every run of the banner is in the canvas's colour role", () => {
		// Row 0 is the person's shell prompt, coloured by their shell, not by Relay.
		const roles = loadGolden("C01").roles.filter((row) => row.row >= 1 && row.row < 18);
		expect(outsideRewrites(roleDifferences(render(), roles), DECISION_28)).toEqual([]);
	});
});
