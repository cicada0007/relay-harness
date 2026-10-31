/**
 * T08 · Running, live region (137×40), and the same rows at T10 and T11's later moment. This lane draws the task's
 * steps in the chat under the request (rows 1–5, the race block at this size) and the live region above the prompt:
 * the task's line, one row per agent, and the keys (rows 29–35). Row 0 is the task card folded to its request
 * (task-card.test.ts); rows 7–13 (the side question) and 36–39 (the composer and status line) are other lanes'.
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { ArmBlocks, workedTasks } from "../../../src/modes/interactive/components/arm-blocks.js";
import { RaceBlock } from "../../../src/modes/interactive/components/race-block.js";
import { at, liveHost, SNAPSHOT, t08Board, t10Board } from "./running-fixtures.js";
import { expectGoldenRows, useRelayTheme } from "./running-golden.js";

beforeAll(() => {
	process.env.TZ = "UTC";
	useRelayTheme();
	setMotionMode("full");
});

/** The race block in the chat at T08's size: the task's steps under the request (rows 1–5). */
function stepsAt(board: () => ReturnType<typeof t08Board>, now: number): string[] {
	const task = workedTasks(board())[0];
	return new RaceBlock({
		task: () => task,
		now: () => now,
		tick: () => 1,
		columns: () => 137,
		rows: () => 40,
		base: () => "main",
		machine: () => "machine",
		snapshot: () => SNAPSHOT,
	}).render(137);
}

describe("T08 · running, live region", () => {
	test("under the request, the task's steps while every agent works: quiet dots (rows 1–5)", () => {
		expectGoldenRows("T08", stepsAt(t08Board, at(4, 12)), { at: 1 });
	});

	test("the task's line, a row per agent and the keys are the design's rows 29–35", () => {
		const blocks = new ArmBlocks(liveHost(t08Board, at(4, 12)));
		blocks.setBoard(t08Board());
		expectGoldenRows("T08", blocks.render(137), { at: 29 });
	});

	test("once codex said done, the rows compare the agents' work (T11 rows 0–2)", () => {
		const blocks = new ArmBlocks(liveHost(() => t10Board("writing the test for R3", 4), at(7, 41)));
		blocks.setBoard(t10Board("writing the test for R3", 4));
		const rows = blocks.render(137);
		expectGoldenRows("T11", rows.slice(1, 2), { at: 0 });
		expectGoldenRows("T11", rows.slice(3, 5), { at: 1 });
	});
});

describe("T10 · stopping an agent (s)", () => {
	test("once an agent said done, the steps stay quiet dots (rows 1–5; K18)", () => {
		expectGoldenRows(
			"T10",
			stepsAt(() => t10Board(), at(7, 20)),
			// Decision 14, K18: the design's green ticks on these setup steps are quiet dots; green is for Relay's checks.
			{ at: 1, k18Rows: [2, 3, 4, 5] },
		);
	});

	test("s asks which agent, claude first, and says what stopping keeps (rows 25–35, question row 37)", () => {
		const verbs: string[] = [];
		const blocks = new ArmBlocks(liveHost(() => t10Board(), at(7, 20), verbs));
		blocks.setBoard(t10Board());
		expect(blocks.handleKey("s", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		const rows = blocks.render(137);
		expectGoldenRows("T10", rows.slice(0, 11), { at: 25 });
		expectGoldenRows("T10", rows.slice(11, 12), { at: 37 });
		// y stops the selected agent through the task verb, as `relay stop upload-limits claude` does.
		expect(blocks.handleKey("y", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		expect(verbs).toEqual(["stop upload-limits claude"]);
	});

	test("↓ moves to codex; N keeps it running; another letter was typing", () => {
		const typed: string[] = [];
		const host = { ...liveHost(() => t10Board(), at(7, 20)), typeIntoEditor: (data: string) => typed.push(data) };
		const blocks = new ArmBlocks(host);
		blocks.setBoard(t10Board());
		blocks.handleKey("s", { editorFocused: true, editorEmpty: true, streaming: false });
		blocks.handleKey("\x1b[B", { editorFocused: true, editorEmpty: false, streaming: false });
		expect(blocks.render(137).join("\n")).toContain("? Stop codex?");
		blocks.handleKey("N", { editorFocused: true, editorEmpty: false, streaming: false });
		expect(blocks.pendingKind()).toBeUndefined();
		blocks.handleKey("s", { editorFocused: true, editorEmpty: true, streaming: false });
		blocks.handleKey("o", { editorFocused: true, editorEmpty: false, streaming: false });
		expect(typed).toEqual(["s", "o"]);
	});
});
