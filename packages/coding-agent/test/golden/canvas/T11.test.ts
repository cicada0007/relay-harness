/**
 * T11 · Detach (^D) and queue from the shell. This lane draws the live rows (rows 0–2, in T08.test.ts), the note the
 * shell is told on the second ^D (rows 4–6), and routes `relay queue "<text>"` to a new task. `relay status` (rows
 * 14–27) is the task verbs' own board.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { isQueuedTaskText } from "../../../src/cli/public-command.js";
import { detachNote, workedTasks } from "../../../src/modes/interactive/components/arm-blocks.js";
import { t10Board } from "./running-fixtures.js";
import { expectGoldenRows, useRelayTheme } from "./running-golden.js";

beforeAll(() => {
	useRelayTheme();
});

describe("T11 · detach and queue from the shell", () => {
	test("the note on the second ^D is the design's rows 4–6, with decision 11's bell", () => {
		const note = detachNote(workedTasks(t10Board())).replace(/\n$/u, "").split("\n");
		expectGoldenRows("T11", note, {
			at: 4,
			exceptions: [
				{ row: 6, decision: 11, why: "bell and desktop until phone push exists, not 'bell, desktop and phone'" },
			],
		});
		expect(note[2]).toContain("bell and desktop, naming the task and agent.");
	});

	test("a sentence or an issue after `relay queue` is a task; one unknown word is still a mistyped command", () => {
		expect(isQueuedTaskText("remove the 4 dependencies knip reports as unused")).toBe(true);
		expect(isQueuedTaskText("#219")).toBe(true);
		expect(isQueuedTaskText("ad")).toBe(false);
	});
});
