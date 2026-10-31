/**
 * The status line in T-pages form on every screen (decision 13, canvas round 2, 31 Oct 2026):
 *
 *   - round 2b: a card's or menu's key hint sits on the left after the needs-you count, in place of the counts and
 *     the task's words, with no "? keys" (C03, C06, C08, C10–C12, P1, P3–P5); only the typing keys (T05) stay on the
 *     right; the meter narrows by M03's steps, then the hint's last items go;
 *   - the task in focus speaks where "1 running" or "idle" would be (T12 "upload-limits ⠧ verifying", T15 "#214
 *     stopped ·  1  needs you"); T16's lessons follow "idle".
 *
 * Known exception, decision 14 (design spec K17): T12 and T16 draw "0 need you"; the count is hidden at 0.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { StatusLineComponent } from "../../../src/modes/interactive/components/status-line.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import {
	exportTimezones,
	loginLoops,
	NOW,
	readings,
	statusLine,
	streamExports,
	task,
	uploadLimits,
} from "./design-data.js";
import { forceColour, textRows } from "./screen.js";

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

function line(surface: ChatSurface, views = [exportTimezones, loginLoops, uploadLimits, streamExports], width = 140) {
	return textRows(statusLine(views, readings([42, 53], [26, 31]), surface).render(width))[0] ?? "";
}

describe("the status line, T-pages form (decision 13)", () => {
	test("C06 (round 2b): a card's keys follow the needs-you count on the left, the meter whole on the right", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "card",
			side: "keys",
			order: 40,
			render: () => theme.fg("muted", "↑↓ or 1–4 choose · enter answer · esc answer later"),
		});
		// The task's own words give way to the keys, as C06, C10 and P5 draw it.
		surface.addStatusSegment({ id: "focus", side: "left", order: 10, focus: true, render: () => "x stopped" });
		const row = line(surface);
		// C06 row 43: "scriptonia ⎇ main · 3 need you · ↑↓ or 1–4 choose · enter answer · esc answer later   claude 5h 42% …"
		expect(row).toBe(
			`scriptonia main ·  3  need you · ↑↓ or 1–4 choose · enter answer · esc answer later${" ".repeat(9)}claude 5h 42% · wk 53%  │  codex 5h 26% · wk 31%`,
		);
		expect(row).toHaveLength(140);
		// Narrower: the meter takes M03's compact step first, then the hint's last items go; the meter never drops.
		expect(line(surface, undefined, 120)).toMatch(/esc answer later {2,}claude 42%·53 {2}│ {2}codex 26%·31$/u);
		expect(line(surface, undefined, 104)).toMatch(/· enter answer {2,}claude 42%·53 {2}│ {2}codex 26%·31$/u);
	});

	test("P1 (round 2b): the hand-off's keys in the counts' place, no '? keys', the meter whole", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({ id: "keys", side: "keys", order: 30, render: () => "enter go · esc cancel" });
		surface.addStatusSegment({
			id: "focus",
			side: "left",
			order: 5,
			focus: true,
			render: () => "upload-limits · not started, your call",
		});
		const queued = task({ id: "t1", name: "upload-limits", title: "x", state: "queued" });
		// P1 row 37: "scriptonia · main · enter go · esc cancel   claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%"
		expect(textRows(statusLine([queued], readings([34, 52], [18, 30]), surface).render(139))[0]).toMatch(
			/^scriptonia main · enter go · esc cancel {2,}claude 5h 34% · wk 52% {2}│ {2}codex 5h 18% · wk 30%$/u,
		);
	});

	test("P4 (round 2b): the proof card's keys whole on the left at 139, the meter whole on the right", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "keys",
			side: "keys",
			order: 40,
			render: () => "enter choose · d full diff · l command log · esc back",
		});
		// P4 row 37: "scriptonia · main · enter choose · d full diff · l command log · esc back   claude 5h 0% · wk 61% …"
		expect(textRows(statusLine([], readings([0, 61], [0, 34]), surface).render(139))[0]).toMatch(
			/^scriptonia main · enter choose · d full diff · l command log · esc back {2,}claude 5h 0% · wk 61% {2}│ {2}codex 5h 0% · wk 34%$/u,
		);
	});

	test("T05: the prompt's keys while typing stay between the meter and '? keys'", () => {
		const typing = new StatusLineComponent(new ChatSurface(), {
			cwd: () => "/x/scriptonia",
			branch: () => "main",
			board: () => ({ repo: "scriptonia", views: [] }),
			planMeter: () => "claude 5h 42% · wk 53%",
			typing: () => true,
		});
		expect(textRows(typing.render(137))[0]).toMatch(/wk 53% {4}enter send · ctrl\+j newline {3}\? keys$/u);
	});

	test("T16 (round 2b): counts too long for the compact meter take their under-100 form; the meter stays", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "lessons",
			side: "left",
			order: 40,
			zeroNeedYou: true,
			render: () => "0 active lessons · 1 proposed",
		});
		const verifying = {
			...task({ id: "a", name: "stream-exports", title: "x", state: "running" }),
			phase: "verifying" as const,
		};
		const waiting = task({ id: "b", name: "csv-headers", title: "y", state: "waiting" });
		const queued = task({ id: "c", name: "dark-mode", title: "z", state: "queued" });
		const row = textRows(
			statusLine(
				[verifying, waiting, queued, exportTimezones, loginLoops, uploadLimits],
				readings([34, 52], [18, 30]),
				surface,
			).render(137),
		)[0];
		expect(row).toMatch(
			/^scriptonia main · 1 running · {2}3 {2}need you · 0 active lessons · 1 proposed {2,}claude .*\? keys$/u,
		);
		expect(row).toContain("│");
	});

	test("T15: the stopped task in focus, then the needs-you count", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "focus",
			side: "left",
			order: 10,
			focus: true,
			zeroNeedYou: true,
			render: () => "#214 stopped",
		});
		expect(line(surface, [loginLoops], 137)).toMatch(
			/^scriptonia main · #214 stopped · {2}1 {2}needs you {2,}claude/u,
		);
	});

	test("T12: verifying in focus with nothing waiting; no '0 need you' (K17)", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "focus",
			side: "left",
			order: 10,
			focus: true,
			zeroNeedYou: true,
			render: () => "upload-limits ⠧ verifying",
		});
		const verifying = task({ id: "upload-limits", name: "upload-limits", title: "upload-limits", state: "running" });
		expect(line(surface, [verifying], 137)).toMatch(
			/^scriptonia main · upload-limits [\u2800-\u28ff] verifying {2,}claude/u,
		);
	});

	test("T16: idle, then the lessons; no '0 need you' (K17)", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "lessons",
			side: "left",
			order: 40,
			zeroNeedYou: true,
			render: () => "3 active lessons · 2 proposed",
		});
		expect(line(surface, [], 137)).toMatch(/^scriptonia main · idle · 3 active lessons · 2 proposed {2,}claude/u);
		expect(NOW).toBeGreaterThan(0);
	});
});
