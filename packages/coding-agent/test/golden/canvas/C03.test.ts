/**
 * C03 · A task, understood (140×44; the canvas draws its rows 145 wide, so they are rendered at 145). Rows 9–37: the
 * person's message, the card and the numbered question. Rows 38–40 (the prompt box) and 42 (the status line) are the
 * prompt's and the status line's, held to the canvas by their own tests; row 7 is C02's answer line (C02.test.ts).
 */

import { beforeAll, describe, expect, test } from "vitest";
import { cardView, requestRow } from "../../../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { drawnWidth, golden, goldenRows, plainRows, roleDiffs, rowDiffs } from "./task-in/golden.js";
import { uploadLimits } from "./task-in/samples.js";

beforeAll(() => {
	initTheme("relay");
});

describe("C03 · A task, understood", () => {
	const g = golden("C03");
	const width = drawnWidth(g, 9, 37);
	const render = () => {
		const draft = uploadLimits();
		return [requestRow(draft.request, width), "", ...cardView(draft, width, 0)];
	};

	test("rows 9–37 are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(render()), goldenRows(g, 9, 37), 9)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 9, 37, render())).toEqual([]);
	});
});
