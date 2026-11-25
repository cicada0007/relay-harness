/**
 * One check for each first-run screen: its rows, the bottom of the screen, equal the design's block, except the rows
 * a founder's decision changes (each named with its number), and every run the design colours has the same role.
 */

import { expect } from "vitest";
import { block, designRows, goldenBlock, roleMismatches } from "./canvas-golden.js";

export interface Exception {
	/** The row in the design's block (from its first row with text). */
	row: number;
	/** What the row is instead; null when the decision removes the row. */
	instead: string | null;
	/**
	 * The founder's decision that changes the row, or "board" where the board's own copy (design-spec, 1 Nov 2026)
	 * differs from the kit's golden: a row the kit's sampling put there that the board does not draw; "K23" where the
	 * board's own logo gives way to the master logo (01-foundations §12 K23: the install's capsule, O01); "D-116" where
	 * the words said both agents race, and since 17 Nov 2026 a task starts one attempt and races only with `meta.race`;
	 * "D-119" where Relay's own models are ready, so first run asks for nothing and claude and codex are optional (zero
	 * setup, 18 Nov 2026); 28 where the TUI craft spec (25 Nov 2026) rewords a row.
	 */
	decision: 9 | 10 | 11 | 12 | 27 | 28 | "board" | "K23" | "D-116" | "D-119";
}

export interface ScreenOptions {
	exceptions?: readonly Exception[];
	/** Design rows at the bottom drawn by another part (the chat's status line). */
	dropTail?: number;
	/** Design rows at the top drawn by another program (the shell, the installer). */
	dropHead?: number;
}

export function expectScreen(id: string, rendered: readonly string[], options: ScreenOptions = {}): void {
	const all = goldenBlock(id);
	const head = options.dropHead ?? 0;
	const design = all.slice(head, all.length - (options.dropTail ?? 0));
	const byRow = new Map((options.exceptions ?? []).map((e) => [e.row - head, e]));
	// Each kept design row, with where it lands in the rendered block.
	const kept: Array<{ designRow: number; text: string }> = [];
	design.forEach((text, index) => {
		const exception = byRow.get(index);
		if (exception?.instead === null) return;
		kept.push({ designRow: index, text: exception ? exception.instead : text });
	});
	const actual = block(rendered);
	const offset = actual.length - kept.length;
	const got = actual.slice(Math.max(0, offset));
	const differ = kept
		.map((row, index) => ({ row: row.designRow + head, design: row.text, drawn: got[index] }))
		.filter((row) => row.design !== row.drawn);
	expect(differ).toEqual([]);
	expect(got.length).toBe(kept.length);
	const trimmedEnd = rendered.length - (rendered.length - rendered.map((r) => r.trim() !== "").lastIndexOf(true) - 1);
	const ansi = rendered.slice(trimmedEnd - kept.length, trimmedEnd);
	const at = new Map(kept.map((row, index) => [row.designRow, index]));
	const rows = designRows(id)
		.map((row) => ({ ...row, row: row.row - head }))
		.filter((row) => at.has(row.row) && !byRow.has(row.row))
		.map((row) => ({ ...row, row: at.get(row.row) as number }));
	expect(roleMismatches(rows, ansi)).toEqual([]);
}

/** A keys row without "s skip" (decision 9), its right part left where it was. */
export function noSkip(row: string): string {
	return row.replace(" · s skip", "").replace(/ {2,}/u, (gap) => `${gap}${" ".repeat(9)}`);
}
