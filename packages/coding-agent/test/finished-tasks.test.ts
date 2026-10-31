/**
 * Finished tasks kept on this machine (canvas round 2): Home's week and T23's "… N more proven this week" stay true
 * after a task leaves the queue.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	type FinishedTask,
	finishedFile,
	finishedOffBoard,
	noteFinished,
	readFinished,
} from "../src/core/tasks/finished.js";
import { boardLines, historyOf } from "../src/modes/interactive/components/home-render.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { task } from "./golden/canvas/design-data.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 27, 9, 41);
const dirs: string[] = [];

beforeAll(() => initTheme("relay"));

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function file(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-finished-"));
	dirs.push(dir);
	return finishedFile(dir, "/Users/sathwik/code/scriptonia");
}

const entry = (id: string, over: Partial<FinishedTask> = {}): FinishedTask => ({
	id,
	label: id,
	proven: true,
	createdAt: NOW - 2 * DAY,
	finishedAt: NOW - DAY,
	...over,
});

describe("finished tasks kept on this machine", () => {
	it("lives under the agent folder, named for the repository, never in it", () => {
		const path = finishedFile("/agent", "/Users/sathwik/code/scriptonia");
		expect(path).toMatch(/^\/agent\/history\/scriptonia-[0-9a-f]{10}\.jsonl$/u);
		expect(finishedFile("/agent", "/a/api")).not.toBe(finishedFile("/agent", "/b/api"));
	});

	it("notes each task once, again when it changes, and reads the newest line", () => {
		const path = file();
		noteFinished(path, [entry("a"), entry("b", { proven: false })], NOW);
		noteFinished(path, [entry("a"), entry("b", { proven: false })], NOW);
		expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
		noteFinished(path, [entry("a", { merged: true, label: "PR #229" })], NOW);
		expect(readFinished(path).find((each) => each.id === "a")).toMatchObject({ merged: true, label: "PR #229" });
	});

	it("drops lines older than five weeks, and skips a broken line", () => {
		const path = file();
		noteFinished(path, [entry("old", { createdAt: NOW - 40 * DAY, finishedAt: NOW - 40 * DAY })], NOW - 40 * DAY);
		writeFileSync(path, `${readFileSync(path, "utf8")}{"id":"cut`);
		noteFinished(path, [entry("new")], NOW);
		expect(readFinished(path).map((each) => each.id)).toEqual(["new"]);
	});

	it("counts the week with what left the board, and says the merged ones since yesterday", () => {
		const onBoard = task({
			id: "on",
			name: "upload-limits",
			title: "upload-limits",
			state: "proven",
			times: { createdAt: NOW - DAY, updatedAt: NOW },
		});
		const kept = [
			entry("on"),
			entry("p1"),
			entry("p2", { merged: true, label: "PR #229", finishedAt: NOW - 3 * 60 * 60 * 1000 }),
			entry("s1", { proven: false }),
			entry("ancient", { createdAt: NOW - 9 * DAY }),
		];
		const off = finishedOffBoard(kept, [onBoard], NOW);
		expect(off.map((each) => each.id)).toEqual(["p1", "p2", "s1"]);
		const history = historyOf([onBoard], NOW, off);
		expect(history.week).toEqual({ tasks: 4, proven: 3, stopped: 1 });
		expect(history.sinceYesterday).toEqual([{ proven: true, label: "PR #229", what: "merged" }]);
		// T23 (narrow): the proven ones not drawn fold into one row.
		const lines = boardLines([onBoard], {
			now: NOW,
			width: 80,
			motion: { tick: 0, live: false },
			foldAfter: 6,
			hints: false,
			history,
		}).map((line) => line.replace(/\x1b\[[0-9;]*m/gu, ""));
		expect(lines.at(-1)).toBe("… 2 more proven this week · /status shows all");
	});
});
