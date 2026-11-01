/**
 * The status line in the T-pages form (decision 13; canvas round 2, 31 Oct 2026), against each screen's row 40 at 137
 * columns with the screen's own sample data: the task in front of the person instead of the counts (T12, T15, T22),
 * "needs your answer" for main's red tests (T22), and the prompt's keys while something is typed (T05).
 *
 * Known exception, decision 14 (design spec K17): the needs-you count is hidden at 0, so T12's and T16's "0 need you"
 * is taken out of their rows (`k17`), the rest of the row unchanged.
 *
 * Known exception, not one of decisions 9–12 (reported for the founder): T17, T19, T21, T22 and T24 draw the plan meter
 * right after the left side and "? keys" alone at the edge; T05, T12, T13, T15 and T16 draw the same state with the
 * meter at the right. One rule cannot draw both; the line keeps the second form, so for T22 only the left words are
 * compared.
 */

import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import { formatPlanMeter } from "../../../src/core/plan-usage/status.js";
import type { TaskView } from "../../../src/core/tasks/view.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { StatusLineComponent } from "../../../src/modes/interactive/components/status-line.js";
import { cardFocusWords, taskCardsPart } from "../../../src/modes/interactive/components/task-cards.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { NOW, readings, task } from "./design-data.js";
import { fakeChat } from "./results-kit.js";
import { t12View, t13View, t15View, t22View } from "./results-views.js";

beforeAll(() => {
	initTheme("relay");
});

/** Row 40 of each screen's golden.txt. */
const ROW_40 = {
	T05: "scriptonia main · idle ·  1  needs you           claude 5h 22% · wk 48%  │  codex 5h 10% · wk 27%    enter send · ctrl+j newline   ? keys",
	T12: "scriptonia main · upload-limits ⠧ verifying · 0 need you                       claude 5h 35% · wk 52%  │  codex 5h 18% · wk 30%    ? keys",
	T13: "scriptonia main · idle ·  1  needs you                                         claude 5h 43% · wk 55%  │  codex 5h 29% · wk 33%    ? keys",
	T15: "scriptonia main · #214 stopped ·  1  needs you                                 claude 5h 42% · wk 55%  │  codex 5h 24% · wk 32%    ? keys",
	T16: "scriptonia main · idle · 0 need you · 3 active lessons · 2 proposed            claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%    ? keys",
	T22: "scriptonia main · tests failing on main ·  1  needs your answer ·  claude 5h 35% · wk 52%  │  codex 5h 18% · wk 30%                ? keys",
};

/** K17 (decision 14): the canvas row without its "· 0 need you", padded back to the same width. */
function k17(row: string): string {
	const cut = " · 0 need you";
	const at = row.indexOf(cut);
	if (at < 0) return row;
	const rest = `${row.slice(0, at)}${row.slice(at + cut.length)}`;
	const gap = rest.indexOf("  ", at);
	return gap < 0 ? rest : `${rest.slice(0, gap)}${" ".repeat(cut.length)}${rest.slice(gap)}`;
}

const stopped214 = task({ id: "t214", name: "#214", title: "Login loops on Safari", state: "stopped" });

function line(
	views: TaskView[],
	meter: [[number, number], [number, number]],
	options: { surface?: ChatSurface; typing?: boolean } = {},
): string {
	const status = new StatusLineComponent(options.surface ?? new ChatSurface(), {
		cwd: () => "/Users/sathwik/code/scriptonia",
		branch: () => "main",
		board: () => ({ repo: "scriptonia", views }),
		planMeter: (columns, room) => formatPlanMeter(readings(...meter), { columns, room, now: NOW }),
		typing: () => options.typing === true,
	});
	return stripAnsi(status.render(137)[0] ?? "").replace(/\s+$/u, "");
}

/** A chat with the task cards part installed and one card put in by a board that arrives after the chat opened. */
function withCard(views: TaskView[], latest: string): ChatSurface {
	const { host } = fakeChat(NOW);
	let current: TaskView[] = views.map((view) => (view.id === latest ? { ...view, state: "queued" as const } : view));
	const surface = new ChatSurface();
	surface.attach({ ...host, board: () => ({ repo: "scriptonia", views: current }) }, [taskCardsPart]);
	surface.publishBoard({ repo: "scriptonia", views: current });
	current = views;
	surface.publishBoard({ repo: "scriptonia", views: current });
	return surface;
}

describe("the status line, T-pages form", () => {
	test("T05: typing moves the prompt's keys between the meter and '? keys'", () => {
		expect(
			line(
				[stopped214],
				[
					[22, 48],
					[10, 27],
				],
				{ typing: true },
			),
		).toBe(ROW_40.T05);
	});

	test("T13: idle with a proven task waiting for its merge", () => {
		expect(
			line(
				[t13View],
				[
					[43, 55],
					[29, 33],
				],
			),
		).toBe(ROW_40.T13);
	});

	test("T16: a segment after the counts follows 'idle'; no '0 need you' (K17)", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "lessons",
			side: "left",
			order: 40,
			render: () => theme.fg("muted", "3 active lessons · 2 proposed"),
		});
		expect(
			line(
				[],
				[
					[34, 52],
					[18, 30],
				],
				{ surface },
			),
		).toBe(k17(ROW_40.T16));
	});

	test("the focus words a card's task gives, in place of the counts", () => {
		expect(cardFocusWords(t12View, 7)).toMatch(/^upload-limits [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●] verifying$/u);
		expect(cardFocusWords(t15View, 0)).toBe("#214 stopped");
		expect(cardFocusWords(t22View, 0)).toBe("tests failing on main");
		expect(cardFocusWords(t13View, 0)).toBeUndefined();
	});

	test("T12, T15, T22: a focus segment stands in for the counts; the needs-you count follows it", () => {
		const focus = (words: string) => {
			const surface = new ChatSurface();
			surface.addStatusSegment({ id: "focus", side: "left", order: 30, focus: true, render: () => words });
			return surface;
		};
		const t12 = line(
			[t12View],
			[
				[35, 52],
				[18, 30],
			],
			{ surface: focus("upload-limits ⠧ verifying") },
		);
		expect(t12).toBe(k17(ROW_40.T12));
		expect(
			line(
				[t15View],
				[
					[42, 55],
					[24, 32],
				],
				{ surface: focus("#214 stopped") },
			),
		).toBe(ROW_40.T15);
		const t22 = line(
			[t22View],
			[
				[35, 52],
				[18, 30],
			],
			{ surface: focus("tests failing on main") },
		);
		expect(t22.startsWith(ROW_40.T22.slice(0, ROW_40.T22.indexOf(" ·  claude")))).toBe(true);
	});

	test("a quiet repository is just 'idle'; never '0 need you' (K17)", () => {
		expect(
			line(
				[],
				[
					[34, 52],
					[18, 30],
				],
			),
		).toMatch(/^scriptonia main · idle {2,}claude/u);
		const running = task({ id: "t1", name: "upload-limits", title: "x", state: "running" });
		expect(
			line(
				[running],
				[
					[34, 52],
					[18, 30],
				],
			),
		).toMatch(/^scriptonia main · 1 running {2,}claude/u);
		const verifying = { ...running, phase: "verifying" as const };
		const waiting = task({ id: "t2", name: "csv-headers", title: "y", state: "waiting" });
		expect(
			line(
				[waiting, verifying],
				[
					[34, 52],
					[18, 30],
				],
			),
		).toMatch(/^scriptonia main · 1 waiting · 1 verifying {2,}claude/u);
	});

	test("the task cards part says the last card's task on the status line", () => {
		const surface = withCard([t15View], t15View.id);
		const words = surface
			.statusSegments("left")
			.filter((segment) => segment.focus)
			.map((segment) =>
				stripAnsi(segment.render({ columns: 137, board: { repo: "scriptonia", views: [t15View] } }) ?? ""),
			);
		expect(words).toContain("#214 stopped");
	});
});
