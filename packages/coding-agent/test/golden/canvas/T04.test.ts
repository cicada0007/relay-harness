/**
 * T04 · Home, a normal day (137×40): the one-line top, Home's sections with the canvas's own tasks, Since yesterday,
 * This week, the prompt between its rules and the status line. Golden: `T04/golden.txt`, `T04/golden.roles.json`.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ChatHeaderLine } from "../../../src/modes/interactive/components/chat-header.js";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import type { HomeHistory } from "../../../src/modes/interactive/components/home-render.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { expectRewritten, outsideRewrites, type Rewrites } from "./decision-28.js";
import { board, header, hostFor, readings, statusLine, T04_VIEWS } from "./design-data.js";
import {
	forceColour,
	goldenTextRows,
	loadGolden,
	promptRows,
	roleDifferences,
	screen,
	shellLine,
	textRows,
} from "./screen.js";

const HISTORY: HomeHistory = {
	sinceYesterday: [
		{ proven: true, label: "PR #229", what: "merged without edits", detail: "codex +1 on fixes here" },
		{ proven: false, label: "PR #226", what: "reverted by you", detail: "1 lesson proposed · /lessons" },
	],
	week: {
		tasks: 7,
		proven: 5,
		stopped: 2,
		used: [
			{ plan: "Claude", pct: 31 },
			{ plan: "ChatGPT", pct: 12 },
		],
	},
};

/**
 * Known differences, each allowed by a decision:
 * - Decision 11 (bell only, until phone exists): "bell + phone sent" reads "bell sent".
 * - Decision 19 (1 Nov 2026, founder screenshot 6): a row's keys start three columns after the board's longest row
 *   instead of at column 104 of 137, so at a wide terminal they sit next to the content. The rows are compared with
 *   the gap before the keys made one width; the keys' colour is checked where they are drawn.
 * - Decision 28 (tui-craft-spec §1.7 and §6, 25 Nov 2026): the status line, row 39, says where you are and what waits
 *   for you ("1 running" is not said; the done task is "ready for review", not one that needs you), and each plan's
 *   share of its 5-hour window, "Claude 34% of 5h". It is checked against those words rather than the canvas's.
 */
const KEYS = /\s{2,}(↵ answer|↵ see why|o open|w watch)/u;
const keysTogether = (row: string) => row.replace(KEYS, "   $1");
const EXCEPTIONS: Record<number, { decision: number; design: string; ours: string }> = {
	6: { decision: 11, design: "bell + phone sent", ours: "bell sent" },
};
const STATUS_ROW = 39;
const STATUS_LEFT = "scriptonia · main ·  2  need you · 1 ready for review";
const STATUS_RIGHT = "Claude 34% of 5h · ChatGPT 18% of 5h";
const STATUS = `${STATUS_LEFT}${" ".repeat(137 - STATUS_LEFT.length - STATUS_RIGHT.length)}${STATUS_RIGHT}`;

/**
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): one glyph and word per state (? needs you, ✗ stopped, ✓ done, ● working,
 * ○ waiting); "needs your answer · claude · "…"" reads "needs you · claude asks "…""; the row under a question says
 * when it was asked and the plan share in §6's short form, never "parked … nothing else waited on it · bell sent"; a
 * done row says what was checked ("done · tests pass · ready for your review"); a running row says "working" first, in
 * the same order at every width, with "ChatGPT" for the codex plan; an agent's row says "Checking the work…" from "said
 * done" until Relay's checks end; the week counts "done", not "proven".
 */
const DECISION_28: Rewrites = {
	5: '  ? #230      Export timezones         needs you · claude asks "UTC or the viewer\'s timezone?"   ↵ answer',
	6: "              asked 12m ago · Claude 4% of 5h",
	8: "  ✓ PR #231   upload-limits            done · tests pass · ready for your review · +74 −2   o open   d diff",
	11: "  ⠿ stream-exports                     working · 6m 03s · 2 agents · Claude 8% · ChatGPT 5% of 5h   w watch   s stop",
	12: "      codex    ⠿ Checking the work…  running pnpm test on a clean copy",
	22: "This week    7 tasks · 5 done · 2 stopped · Relay used 31% of your Claude week, 12% of ChatGPT",
};

function render(): string[] {
	const width = 137;
	const host = hostFor(width, 40, T04_VIEWS);
	const home = new HomeBlock(host, { history: () => HISTORY });
	host.appendToChat(home);
	home.setBoard(board(T04_VIEWS));
	const top = [shellLine(), ...new ChatHeaderLine(header).render(width), ...home.render(width)];
	const bottom = [...promptRows(width), ...statusLine(T04_VIEWS, readings([34, 52], [18, 30])).render(width)];
	home.dispose();
	return screen(40, top, bottom);
}

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("T04 · Home, a normal day", () => {
	test("every row is the canvas's row", () => {
		const golden = goldenTextRows(loadGolden("T04"));
		const ours = textRows(render());
		const expected = golden.map((row, index) => {
			if (index === STATUS_ROW) return STATUS;
			const exception = EXCEPTIONS[index];
			return keysTogether(exception ? row.replace(exception.design, exception.ours) : row);
		});
		expectRewritten("T04", expected, ours.map(keysTogether), 0, DECISION_28);
	});

	test("every run is in the canvas's colour role", () => {
		const golden = loadGolden("T04");
		const keyRows = goldenTextRows(golden).flatMap((row, index) => (KEYS.test(row) ? [index] : []));
		const moved = (difference: string) =>
			keyRows.some((row) => difference.startsWith(`row ${row} `)) && /"(↵ |o open|w watch)/u.test(difference);
		expect(
			outsideRewrites(
				roleDifferences(
					render(),
					golden.roles.filter((row) => row.row !== STATUS_ROW),
					{ exceptRows: Object.keys(EXCEPTIONS).map(Number) },
				),
				DECISION_28,
			)
				.filter((difference) => !moved(difference))
				// Decision 28 (§1.1): a state's colour is on its glyph only, so "stopped" is plain text after the red ✗.
				.filter((difference) => difference !== 'row 7 col 39 "stopped": red → plain'),
		).toEqual([]);
	});

	test("the keys are quiet, wherever decision 19 puts them", () => {
		const rows = render();
		const keyed = rows.filter((row) => KEYS.test(textRows([row])[0] ?? ""));
		expect(keyed.length).toBeGreaterThan(0);
		for (const row of keyed) {
			const [keys] = (textRows([row])[0] ?? "").match(/(↵ \w[\w ]*|o open {3}d diff|w watch {3}s stop)$/u) ?? [];
			expect(keys).toBeDefined();
			// Painted in the muted role: the key words follow a muted foreground escape.
			expect(row).toMatch(new RegExp(`\\x1b\\[[0-9;]*m${(keys ?? "").split(" ")[0]}`, "u"));
		}
	});
});
