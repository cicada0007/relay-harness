/**
 * Goldens with the written design spec's resolutions (design-spec/01-foundations.md §12, decision 14, 1 Nov 2026).
 *
 * The canvas rows stay the reference. Where the spec resolved a conflict between boards (K17 hide needs-you at 0,
 * K18 green only for Relay's checks, K19 the safe choice is the default), the row is compared against the amended text
 * and colours instead, and the amendment is named with its K-number in the test. Every other row is the canvas's.
 */

import { expect } from "vitest";
import { cellsOf, expectGoldenRows, type GoldenRun, golden, roleClass } from "./running-golden.js";

export interface SpecAmendment {
	/** The design row (0-based). */
	row: number;
	/** The spec conflict that changes it (decision 14). */
	k: "K17" | "K18" | "K19";
	/** The row as the spec's resolution draws it. */
	text: string;
	/** Its coloured runs (role names as in the goldens: green, dim, text, white, red, …); unset keeps none checked. */
	runs?: GoldenRun[];
}

/** `expectGoldenRows`, with the spec's amendments in place of the rows they change. */
export function expectSpecRows(
	id: string,
	rendered: readonly string[],
	options: { at: number; amend: readonly SpecAmendment[]; skipRows?: readonly number[] },
): void {
	const amended = new Map(options.amend.map((each) => [each.row, each]));
	expectGoldenRows(id, rendered, { at: options.at, skipRows: [...(options.skipRows ?? []), ...amended.keys()] });
	const { rows } = golden(id);
	const wrong: string[] = [];
	rendered.forEach((line, index) => {
		const row = options.at + index;
		const amendment = amended.get(row);
		if (!amendment) return;
		const cells = cellsOf(line);
		if (cells.text.trimEnd() !== amendment.text.trimEnd()) {
			wrong.push(`row ${row} (${amendment.k}): want "${amendment.text}", drawn "${cells.text.trimEnd()}"`);
			return;
		}
		// The amendment changes only what its K-number says: the row is still the canvas's elsewhere.
		if (rows[row] === undefined) wrong.push(`row ${row}: no design row`);
		for (const run of amendment.runs ?? []) {
			let column = run.col;
			for (const char of run.text) {
				if (char.trim() !== "" && (cells.classes[column] ?? "text") !== roleClass(run.role)) {
					wrong.push(`row ${row} col ${column} "${char}" (${amendment.k}): want ${roleClass(run.role)}`);
					break;
				}
				column += 1;
			}
		}
	});
	expect(wrong).toEqual([]);
}
