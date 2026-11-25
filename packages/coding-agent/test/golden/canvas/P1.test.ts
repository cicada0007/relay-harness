/**
 * P1 · Hand it off (139×38 measured). Rows 15–36: the request, what "done" means, who tries it, each plan's bars,
 * the rules and the two choices. Row 37 is the status line's.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { handoffView, usageBar } from "../../../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import {
	drawnWidth,
	golden,
	goldenRows,
	plainRows,
	type RowException,
	roleDiffs,
	rowDiffs,
	withExceptions,
} from "./task-in/golden.js";
import { NOW, uploadLimitsP1 } from "./task-in/samples.js";

beforeAll(() => {
	initTheme("relay");
});

describe("P1 · Hand it off", () => {
	const g = golden("P1");
	const width = drawnWidth(g, 15, 36);
	const view = () => handoffView(uploadLimitsP1(), width, 0, NOW);

	// D-116 (17 Nov 2026): one attempt first; the two agents race only with meta.race.
	const exceptions: RowException[] = [
		{
			row: 24,
			instead: "  2 agents, one at a time · about 10 minutes · the second only if the first fails Relay's checks",
			decision: "D-116",
		},
		// Decision 28 (TUI craft spec §6, §2.3, 25 Nov 2026): the plan share and the pause rule in §6's words, and no
		// internal words (snapshot, parked, proven).
		{
			row: 28,
			instead:
				"  A task pauses at 25% of a 5-hour window. If a limit runs out, work is saved and it resumes after the reset.",
			decision: "decision 28",
		},
		{
			row: 30,
			instead:
				"  Same rules as always: its own copy · branch and draft PR · never main, secrets, packages, internet.",
			decision: "decision 28",
		},
		{
			row: 31,
			instead: "  If it has a question, it asks you. It won't guess, and it won't wait on you.",
			decision: "decision 28",
		},
	];

	test("rows 15–36 are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(view()), withExceptions(goldenRows(g, 15, 36), 15, exceptions), 15)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 15, 36, view(), exceptions)).toEqual([]);
	});

	test("with meta.race on, the canvas's words in the craft spec's: the better result that passes wins", () => {
		const raced = handoffView({ ...uploadLimitsP1(), race: true }, width, 0, NOW);
		const racedRows: RowException[] = [
			...exceptions.filter((each) => each.decision === "decision 28"),
			{
				row: 24,
				instead: "  2 agents try it separately · about 10 minutes · the better result that passes wins",
				decision: "decision 28",
			},
		];
		expect(rowDiffs(plainRows(raced), withExceptions(goldenRows(g, 15, 36), 15, racedRows), 15)).toEqual([]);
	});

	test("the bars fill as the canvas draws them", () => {
		const cells = (pct: number, of: number) =>
			[...usageBar(pct, of).replace(/\x1b\[[0-9;]*m/gu, "")].filter((ch) => ch === "█").length;
		expect([cells(34, 14), cells(18, 14), cells(52, 13), cells(30, 13), cells(0, 14), cells(100, 13)]).toEqual([
			5, 2, 7, 4, 0, 13,
		]);
	});
});
