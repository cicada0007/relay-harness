/**
 * M03 · Status line, title, notifications: an explanation board. Each snippet it draws is checked against what Relay
 * says for the same values.
 *
 * Known differences:
 * - Decision 11 (bell only, until phone exists): snippet 9, the phone push, is not sent; its words are the same line the
 *   bell and desktop notification say (`formatNotification`), which this test checks.
 * - Canvas conflict: snippets 1–3 draw the status line's left side "scriptonia · main · 2 need you · auto"; T00 and the
 *   T-series draw "scriptonia main · …", which Relay follows (see T03, T04, T23). Their meters are checked here.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { formatNotification } from "../../../src/core/notify/notifier.js";
import { formatWindowTitle } from "../../../src/core/notify/title.js";
import { formatPlanMeter } from "../../../src/core/plan-usage/status.js";
import type { PlanReading } from "../../../src/core/plan-usage/types.js";
import { awayLine, type RecapData } from "../../../src/modes/interactive/components/away-recap.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { NOW } from "./design-data.js";
import { forceColour, loadSnippets, roleDifferences, textRows } from "./screen.js";

const snippets = () => loadSnippets("M03");
const snippet = (n: number) => {
	const found = snippets().find((each) => each.n === n);
	if (!found) throw new Error(`no snippet ${n}`);
	return found;
};

function at(hours: number, minutes: number): number {
	const date = new Date(NOW);
	date.setHours(hours, minutes, 0, 0);
	return date.getTime() > NOW ? date.getTime() : date.getTime() + 86_400_000;
}

function reading(provider: "claude" | "codex", fiveHour: number, week: number, resetsAt?: number): PlanReading {
	return { provider, fiveHourPct: fiveHour, weekPct: week, resetsAt, at: NOW };
}

const BOTH = [reading("claude", 34, 52), reading("codex", 18, 30)];

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("M03 · Status line, title, notifications", () => {
	// Decision 28 (tui-craft-spec §6, 25 Nov 2026): each plan's share of its 5-hour window in the short form, "Claude
	// 34% of 5h", in place of the canvas's "claude 52%" (the higher of the two windows); the week is said only when it is
	// what runs out.
	test("the meter: each plan's share of its 5-hour window, in the short form", () => {
		expect(formatPlanMeter(BOTH, { columns: 92, now: NOW })).toBe("Claude 34% of 5h · ChatGPT 18% of 5h");
		expect(formatPlanMeter(BOTH, { columns: 92, room: 16, now: NOW })).toBe("");
		const hot = [reading("claude", 86, 61, at(21, 0)), reading("codex", 18, 30)];
		expect(formatPlanMeter(hot, { columns: 92, room: 16, now: NOW })).toBe("Claude 86% of 5h");
	});

	test("snippet 8: the bell and desktop notification name the task and the agent", () => {
		const line = formatNotification({
			kind: "needs-answer",
			task: "#230",
			agent: "claude",
			question: "UTC or the viewer's timezone?",
		});
		expect(line).toBe(snippet(8).rows.join(" "));
	});

	test("snippet 9 (decision 11: no phone yet): the same words the bell says", () => {
		const line = formatNotification({
			kind: "proven",
			task: "PR #231",
			agent: "codex",
			level: "L2",
			detail: "14 passed",
		});
		expect(line).toBe(snippet(9).rows[0]);
	});

	test("snippet 10: the first line back after three minutes away", () => {
		const data: RecapData = {
			awayMs: 42 * 60_000,
			since: NOW - 42 * 60_000,
			rows: [],
			counts: { proven: 1, needsYou: 1, stopped: 1 },
			used: [
				{ provider: "claude", pct: 9, reset: false },
				{ provider: "codex", pct: 6, reset: false },
			],
			week: [],
			choices: [],
		};
		const line = awayLine(data, NOW);
		expect(textRows([line])).toEqual(snippet(10).rows);
		expect(roleDifferences([line], snippet(10).roles)).toEqual([]);
	});

	test("snippets 11–13: the window title, counts only", () => {
		expect(formatWindowTitle("scriptonia")).toBe(snippet(11).rows[0]);
		expect(formatWindowTitle("scriptonia", { working: 1 })).toBe(snippet(12).rows[0]);
		expect(formatWindowTitle("scriptonia", { needYou: 2, working: 1 })).toBe(snippet(13).rows[0]);
	});
});
