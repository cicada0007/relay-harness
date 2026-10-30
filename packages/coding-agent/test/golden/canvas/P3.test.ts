/**
 * P3 · Come back to results (139×38): relay opened again the morning after, with news since. The Home block draws
 * "While you were away" instead of its sections, and its choices take the prompt's place.
 *
 * Known differences:
 * - Decision 11 (bell only): "bell + phone sent" reads "bell sent".
 * - Data Relay's records do not hold: a review requested on the pull request ("review from @api-team"), and an agent
 *   restarted after repeating its plan ("One agent on #219 repeated the same plan 3 times…"). Those words show when the
 *   records carry them; the canvas's sample has them, the test's records cannot.
 * - Canvas conflicts: P3 draws no blank row between the shell's line and the top, where T03, T04 and C01 draw one; and
 *   its status line ("scriptonia · main · 1 needs you · enter choose · esc dismiss · also on each PR and issue") is
 *   unlike T00's and the T-series' ("scriptonia main · idle ·  4  need you · enter choose · esc dismiss … ? keys").
 */

import type { Component } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { ChatHeaderLine } from "../../../src/modes/interactive/components/chat-header.js";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { arm, header, hostFor, NOW, task } from "./design-data.js";
import { forceColour, goldenTextRows, loadGolden, roleDifferences, shellLine, textRows } from "./screen.js";

const SINCE = new Date(2026, 9, 29, 17, 52).getTime();
const WHILE_AWAY = { createdAt: SINCE - 3_600_000, updatedAt: NOW - 3_600_000, finishedAt: NOW - 3_600_000 };

const VIEWS = [
	task({
		id: "230",
		name: "#230",
		title: "export timezones",
		state: "needs-answer",
		question: { text: "Should exported dates use UTC or the viewer's timezone?", choices: [], arm: "claude" },
		arms: [arm("claude", { usage5hPct: 4 })],
		times: WHILE_AWAY,
	}),
	task({
		id: "224",
		name: "#224",
		title: "CSV unicode",
		state: "stopped",
		stop: { cause: "fix needs a new package (iconv-lite) you haven't allowed" },
		arms: [arm("claude", { usage5hPct: 9 })],
		times: WHILE_AWAY,
	}),
	task({
		id: "upload-limits",
		name: "upload-limits",
		title: "upload-limits",
		state: "proven",
		proof: { level: "L2", by: "codex", checks: [], notVerified: [], testsTouched: 0 },
		pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231", draft: true },
		times: WHILE_AWAY,
	}),
	task({
		id: "219",
		name: "#219",
		title: "dark mode",
		state: "proven",
		proof: { level: "L2", by: "codex", checks: [], notVerified: [], testsTouched: 0 },
		pullRequest: { number: 233, url: "https://github.com/scriptonia/scriptonia/pull/233" },
		arms: [arm("claude", { usage5hPct: 10 }), arm("codex", { usage5hPct: 6 })],
		times: WHILE_AWAY,
	}),
];

/** The rows the test's records cannot carry (see above), as the canvas has them and as Relay says them. */
const EXCEPTIONS: Record<number, { why: string; design: string; ours: string }> = {
	22: { why: "decision 11", design: "bell + phone sent", ours: "bell sent" },
	24: { why: "no review data", design: " · review from @api-team", ours: "" },
};
const DROPPED_ROWS = [27]; // "One agent on #219 repeated the same plan 3 times…": no restart data in the records.

function render(): { lines: string[]; prompt: Component | undefined } {
	const width = 139;
	const host = hostFor(width, 38, VIEWS);
	let prompt: Component | undefined;
	host.replacePrompt = (component) => {
		prompt = component;
	};
	const home = new HomeBlock(host, {
		lastSeen: () => ({
			at: SINCE,
			usage: [
				{ provider: "claude", fiveHourPct: 40, weekPct: 38 },
				{ provider: "codex", fiveHourPct: 30, weekPct: 28 },
			],
		}),
	});
	host.appendToChat(home);
	home.setBoard({
		repo: "scriptonia",
		views: VIEWS,
		planUsage: [
			{ provider: "claude", fiveHourPct: 0, weekPct: 61 },
			{ provider: "codex", fiveHourPct: 0, weekPct: 34 },
		],
	});
	const lines = [shellLine(), ...new ChatHeaderLine(header).render(width).slice(1), ...home.render(width)];
	return { lines, prompt };
}

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("P3 · Come back to results", () => {
	test("the recap and its choices are the canvas's rows", () => {
		const { lines, prompt } = render();
		expect(prompt).toBeDefined();
		const ours = textRows([...lines, ...(prompt?.render(139) ?? [])]);
		const golden = goldenTextRows(loadGolden("P3"))
			.slice(16, 37)
			.map((row, index) => {
				const exception = EXCEPTIONS[index + 16];
				return exception ? row.replace(exception.design, exception.ours) : row;
			})
			.filter((_row, index) => !DROPPED_ROWS.includes(index + 16));
		expect(ours).toEqual(golden);
	});

	test("every run is in the canvas's colour role", () => {
		const { lines, prompt } = render();
		const rows = [...Array.from({ length: 16 }, () => ""), ...lines.slice(0, 11), "", ...lines.slice(11)];
		const all = [...rows, ...(prompt?.render(139) ?? [])];
		const roles = loadGolden("P3").roles.filter(
			(row) => row.row >= 17 && row.row < 37 && !DROPPED_ROWS.includes(row.row),
		);
		expect(roleDifferences(all, roles, { exceptRows: Object.keys(EXCEPTIONS).map(Number) })).toEqual([]);
	});
});
