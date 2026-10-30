/**
 * T06 · Understood, and the one question (137×40). Rows 0–22: the request, "Understood in 6s · …" and the fields;
 * row 37: the one question in the input slot. Rows 36, 38 (the input's rules) and 39 (the status line) are the
 * prompt's and the status line's.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { fieldsQuestion, fieldsView } from "../../../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { golden, goldenRows, plainRows, roleDiffs, rowDiffs } from "./task-in/golden.js";
import { uploadLimitsT06 } from "./task-in/samples.js";

beforeAll(() => {
	initTheme("relay");
});

describe("T06 · Understood, and the one question", () => {
	const g = golden("T06");
	const width = g.size.cols;
	const fields = () => fieldsView(uploadLimitsT06(), width, { question: false });
	const question = () => [fieldsQuestion(uploadLimitsT06(), width)];

	test("rows 0–22 and the question (row 37) are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(fields()), goldenRows(g, 0, 22), 0)).toEqual([]);
		expect(rowDiffs(plainRows(question()), goldenRows(g, 37, 37), 37)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 0, 22, fields())).toEqual([]);
		expect(roleDiffs(g, 37, 37, question())).toEqual([]);
	});

	test("ctrl+o's full transcript names every file read", () => {
		const full = plainRows(fieldsView(uploadLimitsT06(), 200, { question: false, fullRead: true }))[2];
		expect(full).toContain(
			"Read src/api/upload.ts, src/lib/redis.ts, src/lib/share.ts, src/middleware.ts, package.json",
		);
	});
});
