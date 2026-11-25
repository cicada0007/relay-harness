/**
 * T17 · /why (match the canvas, 30 Oct 2026): the rows `/why 231` prints into the chat, with the design's own sample
 * data, against the design's rows 1–22 at 137 columns, and each run in the theme token for its role. Rows 37–40 (the
 * prompt and the status line) are the home lane's and are not drawn here.
 *
 * Known exception, not one of decisions 9–12 (reported for the founder): the footer names the router's real store,
 * `arm-outcomes.jsonl`; the canvas says `agent-outcomes.jsonl`, a file Relay does not have.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { type WhyEvidence, whyEvidence } from "../../../src/cli/why-evidence.js";
import { formatWhy } from "../../../src/cli/why-words.js";
import type { ArmOutcome } from "../../../src/core/meta/types.js";
import type { TaskView } from "../../../src/core/tasks/view.js";
import type { OverlayPorts } from "../../../src/modes/interactive/components/overlay-ports.js";
import { openWhy, WhyBlock } from "../../../src/modes/interactive/components/why-overlay.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { canvasHost, expectRole, goldenRange, plainRows } from "./canvas-kit.js";

const MINUTE = 60_000;

/** T17's task: upload-limits, PR #231, proven L1 by codex; claude's proof failed on R4 after one repair. */
const upload: TaskView = {
	id: "upload-limits",
	name: "upload-limits",
	title: "Per-user rate limit on POST /api/upload",
	repo: "scriptonia",
	branch: "relay/upload-limits",
	state: "proven",
	profile: { kind: "feature", difficulty: "hard" },
	requirements: [],
	arms: [
		{
			name: "codex",
			model: "gpt-6.1-sol",
			plan: { provider: "codex", name: "ChatGPT Pro" },
			sandbox: "a",
			usage5hPct: 11,
			ended: { ending: "finished", proven: true, picked: true },
		},
		{
			name: "claude",
			model: "opus-5.5",
			plan: { provider: "claude", name: "Claude Max" },
			sandbox: "b",
			usage5hPct: 9,
			checks: [{ name: "R4", kind: "requirement", requirement: "R4", passed: false }],
			ended: {
				ending: "finished",
				proven: false,
				picked: false,
				why: "R4, after one repair · anonymous uploads shared one key",
			},
		},
	],
	proof: {
		level: "L1",
		by: "codex",
		commit: "a4c9e12",
		checks: [{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0 · 14 passed · 0 failed · 3.2s" }],
		notVerified: [],
	},
	pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
	times: { createdAt: 0, updatedAt: 0 },
};

/** The router's record here before this task: codex 5 of 6, claude 5 of 8, 14 finished feature tasks in TypeScript. */
function outcomes(): ArmOutcome[] {
	const line = (taskId: string, harness: "codex" | "claude-code", proven: boolean, minutes: number): ArmOutcome => ({
		at: "2026-10-20T10:00:00Z",
		projectKey: "scriptonia",
		taskId,
		kind: "feature",
		difficulty: "hard",
		arm: { harness, model: "default", strategy: "direct", budgetUsd: 0, where: "local" },
		ending: "finished",
		verified: proven,
		proven,
		picked: proven,
		costUsd: 0,
		durationMs: minutes * MINUTE,
		language: "TypeScript",
	});
	return [
		...[1, 2, 3, 4, 5, 6].map((n) => line(`c${n}`, "codex", n <= 5, 8)),
		...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => line(`k${n}`, "claude-code", n <= 5, 10)),
		line("upload-limits", "codex", true, 9),
		line("other-kind", "codex", false, 30),
	].map((each, index) => (each.taskId === "other-kind" ? { ...each, kind: "bug", armId: `x${index}` } : each));
}

/** The board's finished tasks of the same kind: each proven one used codex 11% and claude 9% of a window. */
function views(): TaskView[] {
	const proven = (id: string, name: "codex" | "claude", pct: number): TaskView => ({
		...upload,
		id,
		name: id,
		arms: [
			{ name, model: "m", sandbox: "a", usage5hPct: pct, ended: { ending: "finished", proven: true, picked: true } },
		],
	});
	return [
		...[1, 2, 3, 4, 5].map((n) => proven(`c${n}`, "codex", 11)),
		...[1, 2, 3, 4, 5].map((n) => proven(`k${n}`, "claude", 9)),
	];
}

const EVIDENCE: WhyEvidence = {
	...whyEvidence({ view: upload, outcomes: outcomes(), views: views() })!,
	// Understand's own use is not recorded on a task yet (E4); the design's sample says claude 1%.
	understand: { agent: "claude", usage5hPct: 1 },
};

beforeAll(() => {
	initTheme("relay");
});

describe("T17 · /why", () => {
	test("the router's evidence comes from this repository's outcomes and the board", () => {
		const evidence = whyEvidence({ view: upload, outcomes: outcomes(), views: views() });
		expect(evidence).toEqual({
			kind: "feature",
			language: "TypeScript",
			tasks: 14,
			arms: [
				{ name: "codex", proven: 5, runs: 6, usagePerProvenPct: 11, medianMs: 8 * MINUTE },
				{ name: "claude", proven: 5, runs: 8, usagePerProvenPct: 9, medianMs: 10 * MINUTE },
			],
		});
	});

	test("rows 1–22 are the design's, exactly (one known exception)", () => {
		const rows = plainRows(new WhyBlock(upload, EVIDENCE).render(137));
		const golden = goldenRange("T17", 1, 22);
		// Known exception (not decisions 9–12): the router's store is arm-outcomes.jsonl, not agent-outcomes.jsonl.
		golden[21] = golden[21]!.replace("agent-outcomes.jsonl", "arm-outcomes.jsonl");
		// Decision 28 (TUI craft spec §6): the plan's rule and the weekly reserve in their one wording.
		golden[8] = "  budget   a task pauses at 25% of a 5-hour window · Relay keeps 20% of each week for you";
		// Decision 28 (§6): results say what was checked (never proven, proof or a level).
		golden[4] = "  agent    model          plan           passed    usage per pass      median time    decision";
		golden[5] = golden[5]!.replace("best proven rate", "best pass rate");
		golden[10] = "Why this pick  tests pass › complete › smallest › least usage";
		golden[12] =
			"  codex    ✓ tests pass         Relay's tests on a clean copy · exit 0 · 14 passed · 0 failed   ← settled here";
		golden[13] = "  claude   ✗ checks failed 1 failing   R4, after one repair · anonymous uploads shared one key";
		expect(rows).toEqual(golden);
	});

	test("'What it used' from what was recorded: the card's reading share and each arm's share from the pick", () => {
		const { understand: _router, ...withoutRouter } = EVIDENCE;
		const recorded = { ...upload, understandPct: 1, understandProvider: "claude" as const };
		const rows = plainRows(new WhyBlock(recorded, withoutRouter).render(137));
		expect(rows.slice(15, 19)).toEqual(goldenRange("T17", 16, 19));
		const under = plainRows(new WhyBlock({ ...recorded, understandPct: 0.4 }, withoutRouter).render(137));
		expect(under[17]).toContain("understand     claude <1%");
	});

	test("each run is drawn in its role's theme token", () => {
		const lines = new WhyBlock(upload, EVIDENCE).render(137);
		const plain = plainRows(lines);
		expectRole(lines[0], "› /why 231", "white");
		expectRole(lines[2], "Why these agents", "white");
		expectRole(lines[2], "router · feature · TypeScript · scriptonia · from 14 finished tasks", "dim");
		expectRole(lines[4], plain[4]!, "dim");
		expectRole(lines[5], "picked", "white");
		expectRole(lines[5], "  best pass rate", "dim");
		expectRole(lines[8], "  budget   ", "dim");
		expectRole(lines[10], "Why this pick", "white");
		expectRole(lines[12], "✓", "green");
		expectRole(lines[12], "Relay's tests on a clean copy · exit 0 · 14 passed · 0 failed   ← settled here", "dim");
		expectRole(lines[13], "✗", "red");
		expectRole(lines[13], " 1 failing", "text");
		expectRole(lines[15], "What it used", "white");
		expectRole(lines[17], "total", "dim");
		expectRole(lines[17], "claude 10% · codex 11%", "white");
		expectRole(lines[18], plain[18]!, "dim");
		expectRole(lines[19], plain[19]!, "dim");
		expectRole(lines[21], plain[21]!, "dim");
		expectRole(lines[13], "R4, after one repair · anonymous uploads shared one key", "dim");
	});

	test("the shell prints the same rows, naming the shell verb for the raw records", () => {
		const shell = formatWhy(upload, EVIDENCE);
		const chat = plainRows(new WhyBlock(upload, EVIDENCE).render(137)).slice(2);
		expect(shell.slice(0, -1)).toEqual(chat.slice(0, -1));
		expect(shell.at(-1)).toBe(
			"Every line here comes from the task log and arm-outcomes.jsonl.   relay why 231 --json for the raw records · relay log 231",
		);
	});

	test("nothing wraps at 80 columns", () => {
		for (const line of new WhyBlock(upload, EVIDENCE).render(80))
			expect(plainRows([line])[0]!.length).toBeLessThanOrEqual(80);
	});

	test("/why puts the block in the chat, after reading the evidence; a task not on the board says so", async () => {
		const board = { repo: "scriptonia", views: [upload] };
		const { host, appended, calls } = canvasHost({ board });
		const ports = { board: () => board } as unknown as OverlayPorts;
		openWhy({ host, ports }, "231", undefined, async () => EVIDENCE);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(appended.at(-1)).toBeInstanceOf(WhyBlock);
		openWhy({ host, ports }, "nope", undefined, async () => undefined);
		expect(calls.status).toEqual(['No task "nope" here any more.']);
	});
});
