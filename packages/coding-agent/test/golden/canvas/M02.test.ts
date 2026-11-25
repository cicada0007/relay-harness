/**
 * M02 · State changes, needs you, stalled: an explanation board. Its state table (glyph · colour · word) is checked
 * against the rows Home draws for each state, and its rules (urgency order, the pinned selection, the counts before
 * the rows) are covered in chat-home.test.ts.
 *
 * Known differences (canvas conflicts, not decisions):
 * - M02 draws "?" in amber; T00's kit and T04 draw it inverse ("inverse means waiting for you"), which Relay follows.
 * - M02's board snippets (1, 2) lay rows out with an agent column ("#230  export-tz  claude  queued · …") and a
 *   header "relay 0.7 · scriptonia · main   1 needs you · 1 stopped · 1 proven · 1 working"; Home follows T04's rows
 *   and T03's one-line top, which draw the same states another way.
 *
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): one glyph and word per state: waiting is ○ (the canvas's ◷), a task
 * Relay's checks passed is "done" (not "proven"), a running task "working", and an agent from "said done" until its
 * checks end reads "Checking the work…" with the moving cell (the canvas's "◇ said done · not verified yet" and
 * "Verifying"). Those rows take their colour from the canvas's entry for the same role (`tableGlyph`).
 */

import { beforeAll, describe, expect, test } from "vitest";
import { type RowOptions, wideRow } from "../../../src/modes/interactive/components/home-render.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { arm, NOW, task } from "./design-data.js";
import { cellClass, cellsOf, forceColour, loadSnippets, roleClass } from "./screen.js";

const options: RowOptions = { now: NOW, width: 137, motion: { tick: 0, live: true }, index: 0, hints: true };

/**
 * Each state as a row, and the cell its glyph is drawn in (column 2 of a task row, 15 of an agent's row). `tableGlyph` is
 * the canvas table's glyph whose colour it takes, when decision 28 draws another glyph.
 */
const STATES: Array<{ glyph: string; tableGlyph?: string; word: string; lines: string[]; row: number; col: number }> =
	[];

beforeAll(() => {
	forceColour();
	initTheme("relay");
	const make = (state: Parameters<typeof task>[0]) => wideRow(task(state), options);
	STATES.push(
		{
			glyph: "○",
			word: "queued",
			lines: make({ id: "235", name: "#235", title: "avatar-resize", state: "queued" }),
			row: 0,
			col: 2,
		},
		{
			glyph: "⠹",
			word: "Working",
			lines: make({
				id: "227",
				name: "search-index",
				title: "search-index",
				state: "running",
				arms: [arm("claude")],
			}),
			row: 1,
			col: 15,
		},
		{
			glyph: "○",
			tableGlyph: "◷",
			word: "waiting",
			lines: make({
				id: "228",
				name: "docs-links",
				title: "docs-links",
				state: "waiting",
				resumesAt: NOW + 3_600_000,
			}),
			row: 0,
			col: 2,
		},
		{
			glyph: "✗",
			word: "stopped",
			lines: make({ id: "224", name: "#224", title: "csv-unicode", state: "stopped" }),
			row: 0,
			col: 2,
		},
		{
			glyph: "✓",
			word: "done",
			lines: make({
				id: "231",
				name: "upload-limits",
				title: "upload-limits",
				state: "proven",
				proof: { level: "L2", checks: [], notVerified: [] },
			}),
			row: 0,
			col: 2,
		},
		{
			glyph: "⠼",
			tableGlyph: "⠼",
			word: "Checking the work…",
			lines: make({
				id: "a",
				name: "a",
				title: "a",
				state: "running",
				arms: [arm("codex", { phase: "said-done" })],
			}),
			row: 1,
			col: 15,
		},
		{
			glyph: "⠼",
			word: "Checking the work…",
			lines: make({
				id: "b",
				name: "b",
				title: "b",
				state: "running",
				arms: [arm("codex", { phase: "verifying" })],
			}),
			row: 1,
			col: 15,
		},
		{
			glyph: "◌",
			word: "no output for 1m30s",
			lines: make({
				id: "c",
				name: "c",
				title: "c",
				state: "running",
				arms: [arm("claude", { phase: "stalled" })],
				times: { createdAt: NOW - 600_000, updatedAt: NOW - 90_000 },
			}),
			row: 1,
			col: 15,
		},
	);
});

describe("M02 · States", () => {
	test("each state has its glyph, its word and its colour, as the board's table says", () => {
		const table = loadSnippets("M02").find((snippet) => snippet.n === 3);
		expect(table).toBeDefined();
		const spinner = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u;
		for (const state of STATES) {
			const entry = table!.roles.find((row) => row.runs[0]?.text === (state.tableGlyph ?? state.glyph));
			expect(entry, state.glyph).toBeDefined();
			const cells = cellsOf(state.lines[state.row] ?? "");
			const cell = cells[state.col];
			const drawn = cell?.char ?? "";
			expect(
				spinner.test(state.glyph) ? spinner.test(drawn) : drawn === state.glyph,
				`${state.glyph} drawn as ${drawn}`,
			).toBe(true);
			expect(cellClass(cell!), state.glyph).toBe(roleClass(entry!.runs[0]!.role));
			expect(cells.map((each) => each.char).join("")).toContain(state.word);
		}
	});

	test("a question is drawn inverse, as T00 and T04 draw it (M02's amber is the canvas conflict)", () => {
		const lines = wideRow(
			task({
				id: "230",
				name: "#230",
				title: "export-tz",
				state: "needs-answer",
				question: { text: "…", choices: [] },
			}),
			options,
		);
		const cell = cellsOf(lines[0] ?? "")[2];
		expect(cell?.char).toBe("?");
		expect(cellClass(cell!)).toBe("inverse");
	});
});
