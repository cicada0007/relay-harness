/**
 * T11 · Detach (^D) and queue from the shell. This lane draws the live rows (rows 0–2, in T08.test.ts), the note the
 * shell is told on the second ^D (rows 4–6), and routes `relay queue "<text>"` to a new task. `relay status` (rows
 * 14–27) is the task verbs' own board.
 */

import type { QueueFile, Task } from "@relay/supervisor";
import { beforeAll, describe, expect, test } from "vitest";
import { isQueuedTaskText } from "../../../src/cli/public-command.js";
import { queuedRow, startsWords } from "../../../src/cli/queued-row.js";
import { reattachLines } from "../../../src/cli/task-words.js";
import { detachNote, workedTasks } from "../../../src/modes/interactive/components/arm-blocks.js";
import { t10Board } from "./running-fixtures.js";
import { expectGoldenRows, golden, useRelayTheme } from "./running-golden.js";
import { expectSpecRows } from "./spec-golden.js";

/** K18 (design spec §12): the canvas's green "✓ Queued" is a quiet "● Queued"; queuing is not one of Relay's checks. */
function queuedAmend(row: number) {
	const text = golden("T11").rows[row]!.replace(/^✓/u, "●").trimEnd();
	return [{ row, k: "K18" as const, text, runs: [{ col: 0, text: "●", role: "dim" }] }];
}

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

	test('`relay queue "…"` says the design\'s Queued rows 9 and 12 (a quiet ●, K18): name, what is known, when it starts', () => {
		const task = (id: string, extra: Record<string, unknown>) =>
			({ id, slug: id, title: id, status: "queued", ...extra }) as unknown as Task;
		const knip = task("knip-cleanup", {});
		const running = task("upload-limits", { status: "running" });
		const idle = { tasks: [knip] } as unknown as QueueFile;
		expectSpecRows(
			"T11",
			[queuedRow(knip, true, idle, { runAlive: true, understood: ["small", "1 agent", "R1–R2", "~2% of Codex"] })],
			{ at: 9, amend: queuedAmend(9) },
		);
		const issue = task("t219", {
			title: "Dark mode flicker",
			source: {
				kind: "issue",
				repo: "relayevals/scriptonia",
				number: 219,
				url: "https://github.com/x/y/issues/219",
			},
		});
		const busy = { tasks: [running, issue] } as unknown as QueueFile;
		expectSpecRows(
			"T11",
			[queuedRow(issue, true, busy, { runAlive: true, understood: ["medium", "1 agent", "~6% of Claude"] })],
			{ at: 12, amend: queuedAmend(12) },
		);
		// Behind a queued task, it starts after it; with no run, or paused, it says how to start the queue.
		const behind = { tasks: [running, knip, issue] } as unknown as QueueFile;
		expect(startsWords(issue, behind, true)).toBe("starts after knip-cleanup");
		expect(startsWords(knip, idle, false)).toBe("not started · relay queue run starts it");
		expect(startsWords(knip, { ...idle, paused: { at: 1 } } as unknown as QueueFile, true)).toBe(
			"queue paused · relay queue resume starts it",
		);
	});

	test('`relay queue "…"` in a bare shell (no theme yet) says its row instead of a theme error', () => {
		const key = Symbol.for("@relay/coding-agent:theme");
		const globals = globalThis as unknown as Record<symbol, unknown>;
		const kept = globals[key];
		delete globals[key];
		try {
			const knip = { id: "knip-cleanup", slug: "knip-cleanup", title: "knip", status: "queued" } as unknown as Task;
			const row = queuedRow(knip, true, { tasks: [knip] } as unknown as QueueFile, { runAlive: true });
			expect(row.replace(/\x1b\[[0-9;]*m/gu, "")).toBe("● Queued  knip-cleanup  starts now in its own sandbox");
		} finally {
			globals[key] = kept;
		}
	});

	test("`relay status` in a shell ends with the design's Re-attach block (rows 26–27), naming the agent still working", () => {
		const views = workedTasks(t10Board()).map((task) => task.view);
		expectGoldenRows("T11", reattachLines(views), { at: 26, colours: false });
		expect(reattachLines([])).toEqual([]);
	});
});
