/**
 * T08 · Running, live region (137×40), and the same rows at T10 and T11's later moment. This lane draws the task's
 * steps in the chat under the request (rows 1–5, the race block at this size) and the live region above the prompt:
 * the task's line, one row per agent, and the keys (rows 29–35). Row 0 is the task card folded to its request
 * (task-card.test.ts); rows 7–13 (the side question) and 36–39 (the composer and status line) are other lanes'.
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import {
	type ArmActivity,
	ArmBlocks,
	rowState,
	wordCell,
	workedTasks,
} from "../../../src/modes/interactive/components/arm-blocks.js";
import { RaceBlock } from "../../../src/modes/interactive/components/race-block.js";
import { d28, T08_28, T10_28, T11_28 } from "./decision-28.js";
import { at, liveHost, SNAPSHOT, t08Board, t10Board } from "./running-fixtures.js";
import { expectGoldenRows, golden, useRelayTheme } from "./running-golden.js";
import { expectSpecRows } from "./spec-golden.js";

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
		// Decision 28 (TUI craft spec §6): the plan's rule in its one wording.
		expectGoldenRows("T08", stepsAt(t08Board, at(4, 12)), {
			at: 1,
			exceptions: [
				d28(2, "§6", "● Understood    feature · hard · R1–R4                          /why shows details"),
				d28(3, "§2.3", "● Setup         ready · cached"),
				d28(4, "§6", "● Route         codex + claude · a task pauses at 25% of a 5-hour window"),
				d28(
					5,
					"§6",
					"● Started       2 agents · codex, claude on this machine · 09:14 · gpt-6.1-sol and opus-5.5, as configured",
				),
			],
		});
	});

	test("the task's line, a row per agent and the keys are the design's rows 29–35", () => {
		const blocks = new ArmBlocks(liveHost(t08Board, at(4, 12)));
		blocks.setBoard(t08Board());
		expectGoldenRows("T08", blocks.render(137), { at: 29, exceptions: T08_28 });
	});

	test("once codex said done, the rows compare the agents' work (T11 rows 0–2)", () => {
		const blocks = new ArmBlocks(liveHost(() => t10Board("writing the test for R3", 4), at(7, 41)));
		blocks.setBoard(t10Board("writing the test for R3", 4));
		const rows = blocks.render(137);
		expectGoldenRows("T11", rows.slice(1, 2), { at: 0, exceptions: T11_28 });
		expectGoldenRows("T11", rows.slice(3, 5), { at: 1, exceptions: T11_28 });
	});
});

describe("T10 · stopping an agent (s)", () => {
	test("once an agent said done, the steps stay quiet dots, without /why to expand (rows 1–5; K18)", () => {
		// K18 (design spec §12, decision 14): green only for Relay's checks. T10 draws these finished steps as green
		// ticks; the spec's resolution is a quiet "●", so each row is the canvas's with its tick a quiet dot.
		const design = golden("T10").rows;
		expectSpecRows(
			"T10",
			stepsAt(() => t10Board(), at(7, 20)),
			{
				at: 1,
				amend: [2, 3, 4, 5].map((row) => {
					// Row 4 also takes decision 28's words: the plan's rule in its one wording (§6).
					const text =
						(
							{
								3: "● Setup         ready · cached",
								4: "● Route         codex + claude · a task pauses at 25% of a 5-hour window",
							} as Record<number, string>
						)[row] ??
						design[row]!.replace(/^✓/u, "●")
							.replace("sandbox a, b on this machine", "codex, claude on this machine")
							.trimEnd();
					const label = text.slice(2, 16).trimEnd();
					return {
						row,
						k: "K18" as const,
						text,
						runs: [
							{ col: 0, text: "●", role: "dim" },
							{ col: 2, text: label, role: "dim" },
						],
					};
				}),
			},
		);
	});

	test("s asks which agent, claude first, and says what stopping keeps (rows 25–35, question row 37)", () => {
		const verbs: string[] = [];
		const blocks = new ArmBlocks(liveHost(() => t10Board(), at(7, 20), verbs));
		blocks.setBoard(t10Board());
		expect(blocks.handleKey("s", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		const rows = blocks.render(137);
		expectGoldenRows("T10", rows.slice(0, 11), { at: 25, exceptions: T10_28 });
		expectGoldenRows("T10", rows.slice(11, 12), { at: 37, exceptions: T10_28 });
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

describe("the live rows against the written spec (1 Nov 2026)", () => {
	test("a state word is never cut: a long one is whole, then two spaces", () => {
		expect(wordCell("Working", 16)).toBe(`Working${" ".repeat(9)}`);
		expect(wordCell("no output for 1m30s", 16)).toBe("no output for 1m30s  ");
		expect(wordCell("Checking the work…", 11)).toBe("Checking the work…  ");
	});

	test("said done while Relay's checks run on a clean copy is one wording, Checking the work…, and its cell moves (§6)", () => {
		const activity = {
			arm: { name: "codex", phase: "said-done", checks: [{ name: "pnpm test", passed: null }] },
			entries: [],
		} as unknown as ArmActivity;
		expect(rowState(activity, 0)).toEqual({ word: "Checking the work…", moving: true, stalled: false });
		const verifying = { arm: { name: "codex", phase: "verifying" }, entries: [] } as unknown as ArmActivity;
		expect(rowState(verifying, 0).word).toBe("Checking the work…");
		const waiting = { arm: { name: "codex", phase: "said-done" }, entries: [] } as unknown as ArmActivity;
		expect(rowState(waiting, 0).moving).toBe(false);
	});

	test("the Started step's models follow its text with one space, whatever the machine is called", () => {
		const task = workedTasks(t08Board())[0]!;
		const rows = new RaceBlock({
			task: () => task,
			now: () => at(4, 12),
			tick: () => 1,
			columns: () => 137,
			rows: () => 40,
			base: () => "main",
			machine: () => "laptop",
			snapshot: () => SNAPSHOT,
		}).render(137);
		const started = rows.map((row) => row.replace(/\x1b\[[0-9;]*m/gu, "")).find((row) => row.startsWith("● Started"));
		expect(started).toMatch(/on this laptop · \d\d:\d\d · gpt-6\.1-sol/u);
	});
});
