/**
 * The status line in T-pages form on every screen (decision 13, canvas round 2, 31 Oct 2026):
 *
 *   - a menu's key hint sits where T05 draws one, after the plan meter and before "? keys", and gives way first, its
 *     items last first, so the meter keeps its full form (C06, C08, T16 at their widths);
 *   - the task in focus speaks where "1 running" or "idle" would be (T12 "upload-limits ⠧ verifying · 0 need you",
 *     T15 "#214 stopped ·  1  needs you"); T16's lessons say "0 need you" after "idle".
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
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
	test("C06: the meter narrows by M03's steps before a hint item goes, and never drops while the hint shows", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "card",
			side: "keys",
			order: 40,
			render: () => theme.fg("muted", "↑↓ or 1–4 choose · enter answer · esc answer later"),
		});
		const row = line(surface);
		expect(row).toBe(
			"scriptonia main · 1 running ·  3  need you     claude 42%·53  │  codex 26%·31    ↑↓ or 1–4 choose · enter answer · esc answer later   ? keys",
		);
		expect(row).toHaveLength(140);
		// Wider: the meter's full form and the whole hint; narrower: the compact meter stays, the hint's last items go.
		expect(line(surface, undefined, 160)).toContain(
			"claude 5h 42% · wk 53%  │  codex 5h 26% · wk 31%    ↑↓ or 1–4 choose · enter answer · esc answer later   ? keys",
		);
		expect(line(surface, undefined, 104)).toMatch(
			/claude 42%·53 {2}│ {2}codex 26%·31 {4}↑↓ or 1–4 choose {3}\? keys$/u,
		);
	});

	test("T05: a short hint fits as drawn, 4 after the meter, 3 before ? keys", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({ id: "editor", side: "keys", order: 40, render: () => "enter send · ctrl+j newline" });
		expect(line(surface, [], 137)).toMatch(/wk 31% {4}enter send · ctrl\+j newline {3}\? keys$/u);
	});

	test("T15: the stopped task in focus, then the needs-you count", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "focus",
			side: "left",
			order: 10,
			replacesActivity: true,
			zeroNeedYou: true,
			render: () => "#214 stopped",
		});
		expect(line(surface, [loginLoops], 137)).toMatch(
			/^scriptonia main · #214 stopped · {2}1 {2}needs you {2,}claude/u,
		);
	});

	test("T12: verifying in focus with nothing waiting says 0 need you", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "focus",
			side: "left",
			order: 10,
			replacesActivity: true,
			zeroNeedYou: true,
			render: () => "upload-limits ⠧ verifying",
		});
		const verifying = task({ id: "upload-limits", name: "upload-limits", title: "upload-limits", state: "running" });
		expect(line(surface, [verifying], 137)).toMatch(
			/^scriptonia main · upload-limits [\u2800-\u28ff] verifying · 0 need you {2,}claude/u,
		);
	});

	test("T16: idle, 0 need you, then the lessons", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "lessons",
			side: "left",
			order: 40,
			zeroNeedYou: true,
			render: () => "3 active lessons · 2 proposed",
		});
		expect(line(surface, [], 137)).toMatch(
			/^scriptonia main · idle · 0 need you · 3 active lessons · 2 proposed {2,}claude/u,
		);
		expect(NOW).toBeGreaterThan(0);
	});
});
