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
import { formatPlanMeter, type MeterRole } from "../../../src/core/plan-usage/status.js";
import type { PlanReading } from "../../../src/core/plan-usage/types.js";
import { awayLine, type RecapData } from "../../../src/modes/interactive/components/away-recap.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { NOW } from "./design-data.js";
import { forceColour, loadSnippets, roleDifferences, textRows } from "./screen.js";

const snippets = () => loadSnippets("M03");
const snippet = (n: number) => {
	const found = snippets().find((each) => each.n === n);
	if (!found) throw new Error(`no snippet ${n}`);
	return found;
};

const ROLES: Record<MeterRole, "muted" | "warning" | "error" | "text"> = {
	quiet: "muted",
	warn: "warning",
	alert: "error",
	dim: "muted",
	bright: "text",
};
const paint = (role: MeterRole, text: string) => theme.fg(ROLES[role], text);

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
	test("snippets 1–3: the meter at full (92), compact (68) and minimal (50) widths", () => {
		const full = formatPlanMeter(BOTH, { columns: 92, now: NOW });
		expect(snippet(1).rows[0]).toContain(full);
		expect(full).toBe("claude 5h 34% · wk 52% │ codex 5h 18% · wk 30%");
		const compact = formatPlanMeter(BOTH, { columns: 68, now: NOW });
		expect(snippet(2).rows[0]).toContain(compact);
		// Minimal: under 80% is hidden; once claude reaches 86%, it alone shows.
		expect(formatPlanMeter(BOTH, { columns: 50, now: NOW })).toBe("");
		const high = formatPlanMeter([reading("claude", 86, 61), reading("codex", 18, 30)], { columns: 50, now: NOW });
		expect(snippet(3).rows[1]?.trimEnd().endsWith(high)).toBe(true);
	});

	test("snippets 4–7: each value escalates on its own, and the reset time appears from 50%", () => {
		const cases: Array<[number, PlanReading]> = [
			[4, reading("claude", 34, 52)],
			[5, reading("claude", 62, 52, at(21, 0))],
			[6, reading("claude", 86, 61, at(21, 0))],
			[7, reading("codex", 97, 88, at(19, 40))],
		];
		for (const [n, value] of cases) {
			const line = formatPlanMeter([value], { columns: 137, now: NOW, paint });
			expect(textRows([line])).toEqual(snippet(n).rows);
			expect(roleDifferences([line], snippet(n).roles)).toEqual([]);
		}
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
