/**
 * T00 · TUI kit: an explanation board. Its glyph table and the bottom three rows are checked against what Relay draws.
 *
 * Known differences (canvas conflicts, not decisions):
 * - Snippet 16's header says the folder as "scriptonia"; T03, T04 and C01 say "~/code/scriptonia", which Relay follows.
 * - Snippet 18's status line reads "scriptonia · main · 1 working ·  2  need you"; T03, T04 and T23 read "scriptonia
 *   main · 1 running ·  2  need you", which Relay follows (T04.test.ts checks it).
 */

import { beforeAll, describe, expect, test } from "vitest";
import { type RowOptions, wideRow } from "../../../src/modes/interactive/components/home-render.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { arm, NOW, task } from "./design-data.js";
import { cellClass, cellsOf, forceColour, loadSnippets, promptRows, roleClass, textRows } from "./screen.js";

const live: RowOptions = { now: NOW, width: 137, motion: { tick: 0, live: true }, index: 0, hints: true };

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

/** The cell of a glyph in T00's table: its role class. */
function tableClass(glyph: string): string {
	const table = loadSnippets("T00").find((snippet) => snippet.n === 15);
	for (const row of table?.roles ?? []) {
		for (const run of row.runs) if (run.text.trim().startsWith(glyph)) return roleClass(run.role);
	}
	throw new Error(`${glyph} is not in T00's table`);
}

describe("T00 · the kit", () => {
	test("the six task states and the stalled and static glyphs, each in its colour", () => {
		const rows: Array<[string, string, number]> = [
			["○", wideRow(task({ id: "q", name: "#1", title: "q", state: "queued" }), live)[0] ?? "", 2],
			// Decision 28 (TUI craft spec §6): waiting is ○, the same glyph and quiet colour as queued.
			["○", wideRow(task({ id: "w", name: "#2", title: "w", state: "waiting" }), live)[0] ?? "", 2],
			["?", wideRow(task({ id: "a", name: "#3", title: "a", state: "needs-answer" }), live)[0] ?? "", 2],
			["✗", wideRow(task({ id: "s", name: "#4", title: "s", state: "stopped" }), live)[0] ?? "", 2],
			["✓", wideRow(task({ id: "p", name: "#5", title: "p", state: "proven" }), live)[0] ?? "", 2],
			[
				"◌",
				wideRow(
					task({
						id: "st",
						name: "st",
						title: "st",
						state: "running",
						arms: [arm("claude", { phase: "stalled" })],
					}),
					live,
				)[1] ?? "",
				15,
			],
			[
				"●",
				wideRow(task({ id: "r", name: "r", title: "r", state: "running" }), {
					...live,
					motion: { tick: 0, live: false },
				})[0] ?? "",
				2,
			],
		];
		for (const [glyph, line, col] of rows) {
			const cell = cellsOf(line)[col];
			expect(cell?.char, glyph).toBe(glyph);
			expect(cellClass(cell!), glyph).toBe(tableClass(glyph));
		}
	});

	test("the bottom three rows: the input between two rules, in the rule colour", () => {
		const rows = promptRows(137);
		expect(textRows(rows)).toEqual([
			"─".repeat(137),
			"›  describe a task, or / for commands · enter send · ctrl+j newline · ctrl+g editor",
			"─".repeat(137),
		]);
		expect(cellClass(cellsOf(rows[0] ?? "")[0]!)).toBe("quiet");
		const cursor = cellsOf(rows[1] ?? "")[2];
		expect(cursor?.inverse).toBe(true);
	});
});
