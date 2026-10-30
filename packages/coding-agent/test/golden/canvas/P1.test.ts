/**
 * P1 · Hand it off (139×38 measured). Rows 15–36: the request, what "done" means, who tries it, each plan's bars,
 * the rules and the two choices. Row 37 is the status line's.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { handoffView, usageBar } from "../../../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { drawnWidth, golden, goldenRows, plainRows, roleDiffs, rowDiffs } from "./task-in/golden.js";
import { NOW, uploadLimitsP1 } from "./task-in/samples.js";

beforeAll(() => {
	initTheme("relay");
});

describe("P1 · Hand it off", () => {
	const g = golden("P1");
	const width = drawnWidth(g, 15, 36);
	const view = () => handoffView(uploadLimitsP1(), width, 0, NOW);

	test("rows 15–36 are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(view()), goldenRows(g, 15, 36), 15)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 15, 36, view())).toEqual([]);
	});

	test("the bars fill as the canvas draws them", () => {
		const cells = (pct: number, of: number) =>
			[...usageBar(pct, of).replace(/\x1b\[[0-9;]*m/gu, "")].filter((ch) => ch === "█").length;
		expect([cells(34, 14), cells(18, 14), cells(52, 13), cells(30, 13), cells(0, 14), cells(100, 13)]).toEqual([
			5, 2, 7, 4, 0, 13,
		]);
	});
});
