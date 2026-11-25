/**
 * T23 · Home at 80×24. The canvas draws this window 83 columns wide (its rules and status line are 83 cells), so the
 * screen is drawn at 83: every narrow rule (under 100 columns) applies the same at 80, which the tmux capture shows.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ChatHeaderLine } from "../../../src/modes/interactive/components/chat-header.js";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { expectRewritten, outsideRewrites, type Rewrites } from "./decision-28.js";
import { arm, board, darkMode, header, hostFor, NOW, readings, statusLine, task } from "./design-data.js";
import { forceColour, goldenTextRows, loadGolden, promptRows, roleDifferences, screen, textRows } from "./screen.js";

/**
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): one glyph and word per state at every width, so the narrow rows say
 * "✗ … stopped" and "✓ … done · tests pass · ready for your review" where the canvas drew an inverse "!" and "proven ✓
 * L1 · codex"; a running row has the same words in the same order as the wide board ("working · 6m 10s · 2 agents ·
 * Claude 4% · ChatGPT 3% of 5h") and never repeats the task's name; the folded week says "done", not "proven".
 */
const DECISION_28: Rewrites = {
	3: "  ✗ #214      Login loops on Safa… stopped · 2 checks fail",
	4: "  ✓ PR #231   upload-limits        done · tests pass · ready for your review",
	7: "  ⠿ stream-exports  working · 6m 10s · 2 agents · Claude 4% · ChatGPT 3% of 5h",
	10: "  ○ #219      Dark mode flicker    queued",
	12: "… 4 more done this week · /status shows all",
};

const VIEWS = [
	task({
		id: "214",
		name: "#214",
		title: "Login loops on Safari",
		state: "stopped",
		stop: { cause: "proof failed" },
		proof: {
			checks: [
				{ name: "R1", kind: "requirement", passed: false },
				{ name: "R2", kind: "requirement", passed: false },
			],
			notVerified: [],
		},
	}),
	task({
		id: "upload-limits",
		name: "upload-limits",
		title: "upload-limits",
		state: "proven",
		proof: { level: "L1", by: "codex", checks: [], notVerified: [] },
		pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
	}),
	task({
		id: "stream-exports",
		name: "stream-exports",
		title: "Stream exports",
		state: "running",
		arms: [arm("codex", { usage5hPct: 3 }), arm("claude", { usage5hPct: 4 })],
		times: { createdAt: NOW - 20 * 60_000, startedAt: NOW - (6 * 60_000 + 10_000), updatedAt: NOW - 5_000 },
	}),
	darkMode,
];

function render(): string[] {
	const width = 83;
	const host = hostFor(width, 24, VIEWS);
	const home = new HomeBlock(host, {
		history: () => ({ sinceYesterday: [], week: { tasks: 7, proven: 5, stopped: 2 } }),
	});
	host.appendToChat(home);
	home.setBoard(board(VIEWS));
	// The window has scrolled: the shell's line and the blank above the top are gone. The top is laid out for the
	// window's stated 80 columns, where the plan names go (the canvas's 83-cell rows are its rules and status line).
	const top = [...new ChatHeaderLine(header).render(80).slice(1), ...home.render(width)];
	const bottom = [...promptRows(width), ...statusLine(VIEWS, readings([34, 52], [18, 30])).render(width)];
	home.dispose();
	return screen(24, top, bottom);
}

/**
 * Known exception, decision 28 (tui-craft-spec §1.7 and §6, 25 Nov 2026): the status line, the last row, is checked
 * against its new words rather than the canvas's: the left side says where you are and what waits for you ("1 running"
 * is not said; a done task is "ready for review", not one that needs you), and the plan meter says each plan's share of
 * its 5-hour window, "Claude 34% of 5h".
 */

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("T23 · Home at 80×24", () => {
	test("every row is the canvas's row, but for decision 28's words", () => {
		const golden = goldenTextRows(loadGolden("T23"));
		golden[23] = "scriptonia · main ·  1  needs you · 1 ready for review";
		expectRewritten("T23", golden, textRows(render()), 0, DECISION_28);
	});

	test("the narrow board marks stopped ✗ and done ✓, as the wide one does (never an inverse !)", () => {
		const rows = textRows(render());
		expect(rows.some((row) => /^ {2}✗ #214 .*stopped/u.test(row))).toBe(true);
		expect(rows.some((row) => /^ {2}✓ PR #231 .*done · tests pass · ready for your review/u.test(row))).toBe(true);
		expect(rows.join("\n")).not.toMatch(/^ {2}!|proven|\bL1\b/mu);
	});

	test("every run is in the canvas's colour role", () => {
		const roles = loadGolden("T23").roles.filter((row) => row.row !== 23);
		expect(outsideRewrites(roleDifferences(render(), roles), DECISION_28)).toEqual([]);
	});
});
