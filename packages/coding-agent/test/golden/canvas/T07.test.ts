/**
 * T07 · Editing requirements (e) (137×40). Rows 0–17: the folded card, the answered question and the list being
 * edited; row 37: its keys in the input slot. Rows 36, 38 and 39 are the prompt's rules and the status line.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { changedWords, editingView } from "../../../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import {
	golden,
	goldenRows,
	plainRows,
	type RowException,
	roleDiffs,
	rowDiffs,
	withExceptions,
} from "./task-in/golden.js";

/** Decision 28 (TUI craft spec §6, 25 Nov 2026): the plan share in §6's short form. */
const exceptions: RowException[] = [
	{
		row: 2,
		instead: "Understood in 6s · Claude under 1% of 5h · feature · hard",
		decision: "decision 28",
	},
];

import { T07_EDIT, uploadLimitsT06 } from "./task-in/samples.js";

beforeAll(() => {
	initTheme("relay");
});

describe("T07 · Editing requirements (e)", () => {
	const g = golden("T07");
	const width = g.size.cols;
	const view = () => editingView(uploadLimitsT06(), T07_EDIT, width);

	test("rows 0–17 and the keys (row 37) are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(view().slice(0, 18)), withExceptions(goldenRows(g, 0, 17), 0, exceptions), 0)).toEqual(
			[],
		);
		expect(rowDiffs(plainRows(view().slice(-1)), goldenRows(g, 37, 37), 37)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 0, 17, view().slice(0, 18), exceptions)).toEqual([]);
		expect(roleDiffs(g, 37, 37, view().slice(-1))).toEqual([]);
	});

	test("without a model the changed line says the new words; the model's own words take its place when it answers", () => {
		const before = uploadLimitsT06().requirements;
		expect(changedWords(before, T07_EDIT.texts)).toEqual([
			"R4  now anonymous uploads are limited by IP, 5 per minute",
		]);
		expect(changedWords(before, T07_EDIT.texts.slice(0, 3))).toEqual([
			"R4  removed: anonymous uploads are limited by IP",
		]);
	});
});
