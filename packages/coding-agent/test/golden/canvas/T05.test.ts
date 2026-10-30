/**
 * T05 · Writing a task, @ file completion (137×40). Rows 30–35: the @ list. The Needs-you block above (rows 4–6) is
 * the Home block's, the prompt with its paste marker (36–38) the prompt's, and the status line (39) the status line's.
 */

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agoWords, FileCompletionList, fileEntryFacts, fileFacts } from "@relay/tui";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { getSelectListTheme, initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { golden, goldenRows, plainRows, roleDiffs, rowDiffs } from "./task-in/golden.js";

beforeAll(() => {
	initTheme("relay");
});

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 30, 18);

describe("T05 · Writing a task, @ file completion", () => {
	const g = golden("T05");
	const list = () =>
		new FileCompletionList(
			[
				{
					value: "@src/api/upload.ts",
					label: "src/api/upload.ts",
					description: fileFacts({ folder: false, lines: 142, changedMs: NOW - 3 * DAY }, NOW),
				},
				{
					value: "@src/api/upload.test.ts",
					label: "src/api/upload.test.ts",
					description: fileFacts({ folder: false, lines: 88, changedMs: NOW - 3 * DAY - 3_600_000 }, NOW),
				},
				{
					value: "@src/api/upload-url.ts",
					label: "src/api/upload-url.ts",
					description: fileFacts({ folder: false, lines: 31, changedMs: NOW - 36 * DAY }, NOW),
				},
				{
					value: "@src/api/uploads/",
					label: "src/api/uploads/",
					description: fileFacts({ folder: true, files: 4 }, NOW),
				},
			],
			5,
			getSelectListTheme(),
			"src/api/up",
		).render(g.size.cols);

	test("rows 30–35, the @ list, are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(list()), goldenRows(g, 30, 35), 30)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 30, 35, list())).toEqual([]);
	});

	test("the ages read the way the canvas says them", () => {
		expect([agoWords(3 * DAY), agoWords(36 * DAY), agoWords(30_000), agoWords(2 * 3_600_000)]).toEqual([
			"3 days ago",
			"5 weeks ago",
			"just now",
			"2 hours ago",
		]);
	});
});

describe("the @ suggestions carry the whole path and what each file is", () => {
	const root = mkdtempSync(join(tmpdir(), "t05-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("lines and change time from the file, a folder's file count", () => {
		mkdirSync(join(root, "src", "api", "uploads"), { recursive: true });
		writeFileSync(join(root, "src", "api", "upload.ts"), "a\nb\nc\n");
		for (const name of ["a.ts", "b.ts"]) writeFileSync(join(root, "src", "api", "uploads", name), "");
		const old = (Date.now() - 3 * DAY - 60_000) / 1000;
		utimesSync(join(root, "src", "api", "upload.ts"), old, old);
		expect(fileFacts(fileEntryFacts(join(root, "src", "api", "upload.ts"), false), Date.now())).toBe(
			"  3 lines   changed 3 days ago",
		);
		expect(fileFacts(fileEntryFacts(join(root, "src", "api", "uploads"), true), Date.now())).toBe(
			" folder · 2 files",
		);
	});
});
