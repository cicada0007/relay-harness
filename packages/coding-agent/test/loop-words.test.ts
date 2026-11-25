/**
 * The active loop's shared words (TUI craft spec §6, 25 Nov 2026): one fact, one wording, on the board, the agents'
 * rows and the cards. The checking phase is said one way everywhere, the plan share in its two forms from the plan's
 * constant, and an agent's end in plain words, never the engine's enum.
 */

import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import { PLAN_TASK_SHARE_PCT } from "../src/core/plan-usage/budget.js";
import {
	planShareShortWords,
	planSharesShortWords,
	planShareWords,
	planTaskRuleShortWords,
	planTaskRuleWords,
	weeklyReserveWords,
} from "../src/core/plan-usage/words.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { type ArmActivity, rowState, stopWords } from "../src/modes/interactive/components/arm-blocks.js";
import { narrowRow, wideRow } from "../src/modes/interactive/components/home-render.js";
import { CHECKING_WORK, doneWords, endingWords } from "../src/modes/interactive/components/loop-words.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const NOW = Date.UTC(2026, 10, 25, 9, 0);

function running(phase: "said-done" | "verifying"): TaskView {
	return {
		id: "t",
		repo: "shop",
		name: "upload-limits",
		title: "upload-limits",
		state: "running",
		branch: "relay/upload-limits",
		requirements: [],
		arms: [
			{
				name: "codex",
				model: "gpt-6.1-sol",
				sandbox: "a",
				phase,
				checks: phase === "verifying" ? [{ name: "pnpm test", kind: "project", passed: null }] : [],
			},
		],
		times: { createdAt: NOW - 600_000, startedAt: NOW - 300_000, updatedAt: NOW - 1_000 },
	} as unknown as TaskView;
}

const RETIRED =
	/said done · not verified|not verified yet|Verifying|Relay's check is running|Relay checking a clean copy/u;

beforeAll(() => {
	initTheme("relay");
});

describe("the checking phase has one wording (§6)", () => {
	test("from said done until Relay's checks end, the board, the agents' rows and the stop picker say Checking the work…", () => {
		const options = { now: NOW, width: 137, motion: { tick: 0, live: false }, index: 0 };
		for (const phase of ["said-done", "verifying"] as const) {
			const view = running(phase);
			const board = wideRow(view, options).map(stripAnsi).join("\n");
			expect(board).toContain(CHECKING_WORK);
			expect(board).not.toMatch(RETIRED);
			const activity = { arm: view.arms[0], entries: [], tools: [] } as unknown as ArmActivity;
			expect(rowState(activity, NOW).word).toBe(CHECKING_WORK);
			expect(stopWords(activity)).toContain(CHECKING_WORK);
			expect(stopWords(activity)).not.toMatch(RETIRED);
		}
	});

	test("a running task reads the same at 137 and 80 columns: working, its time, then the shares", () => {
		const view: TaskView = {
			...running("verifying"),
			arms: [
				{ name: "codex", model: "m", sandbox: "a", usage5hPct: 3, plan: { provider: "codex" } },
				{ name: "claude", model: "m", sandbox: "b", usage5hPct: 4, plan: { provider: "claude" } },
			],
		} as TaskView;
		const options = { now: NOW, motion: { tick: 0, live: false }, index: 0 };
		const wide = stripAnsi(wideRow(view, { ...options, width: 137 })[0] ?? "");
		const narrow = stripAnsi(narrowRow(view, { ...options, width: 80 })[0] ?? "");
		const words = "working · 5m 00s · 2 agents · Claude 4% · ChatGPT 3% of 5h";
		expect(wide).toContain(words);
		expect(narrow).toContain(words);
		expect(narrow.match(/upload-limits/gu)).toHaveLength(1);
	});
});

describe("the plan share and the rule (§6)", () => {
	test("long and short forms, and the rule from the plan's constant, never a hard-coded 25 (one source: words.ts)", () => {
		expect(planShareWords("claude", 12)).toBe("12% of your Claude 5-hour window");
		expect(planShareShortWords("claude", 12)).toBe("Claude 12% of 5h");
		expect(
			planSharesShortWords([
				["claude", 8],
				["codex", 5],
			]),
		).toBe("Claude 8% · ChatGPT 5% of 5h");
		expect(planShareWords("codex", 10, { about: true })).toBe("~10% of your ChatGPT 5-hour window");
		expect(planShareShortWords("claude", 0.4, { underOne: true })).toBe("Claude under 1% of 5h");
		expect(planTaskRuleWords()).toBe(`a task pauses at ${PLAN_TASK_SHARE_PCT}% of a 5-hour window`);
		expect(planTaskRuleShortWords()).toBe(`pauses at ${PLAN_TASK_SHARE_PCT}% of 5h`);
		expect(weeklyReserveWords()).toBe("keeps 20% of each week for you");
	});
});

describe("results and endings in plain words (§6)", () => {
	test("a done task says what was checked, with your CI once it passed, never a level", () => {
		const done = { proof: { level: "L1", checks: [], notVerified: [] } } as unknown as TaskView;
		expect(doneWords(done)).toBe("Done · tests pass · ready for your review");
		const ci = {
			proof: { level: "L1", ci: { state: "passed" }, checks: [], notVerified: [] },
		} as unknown as TaskView;
		expect(doneWords(ci)).toBe("Done · tests pass · your CI passed · ready for your review");
	});

	test("an agent's end is never the engine's enum", () => {
		expect(endingWords("superseded", "codex")).toBe("stopped when codex passed");
		expect(endingWords("stopped-at-budget")).toBe(`paused at ${PLAN_TASK_SHARE_PCT}% of 5h`);
		expect(endingWords("timed-out")).toBe("ran out of time");
		for (const ending of [
			"finished",
			"stopped-at-budget",
			"timed-out",
			"failed",
			"cancelled",
			"paused",
			"superseded",
		]) {
			expect(endingWords(ending as Parameters<typeof endingWords>[0])).not.toMatch(/superseded|-/u);
		}
	});
});
