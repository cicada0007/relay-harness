/**
 * T23 · Home at 80×24. The canvas draws this window 83 columns wide (its rules and status line are 83 cells), so the
 * screen is drawn at 83: every narrow rule (under 100 columns) applies the same at 80, which the tmux capture shows.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ChatHeaderLine } from "../../../src/modes/interactive/components/chat-header.js";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { arm, board, darkMode, header, hostFor, NOW, readings, statusLine, task } from "./design-data.js";
import { forceColour, goldenTextRows, loadGolden, promptRows, roleDifferences, screen, textRows } from "./screen.js";

const VIEWS = [
	task({
		id: "214",
		name: "#214",
		title: "Login loops on Safari",
		state: "stopped",
		stop: { cause: "proof failed" },
		proof: {
			checks: [
				{ name: "R1", kind: "requirement", passed: false },
				{ name: "R2", kind: "requirement", passed: false },
			],
			notVerified: [],
		},
	}),
	task({
		id: "upload-limits",
		name: "upload-limits",
		title: "upload-limits",
		state: "proven",
		proof: { level: "L1", by: "codex", checks: [], notVerified: [] },
		pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
	}),
	task({
		id: "stream-exports",
		name: "stream-exports",
		title: "Stream exports",
		state: "running",
		arms: [arm("codex", { usage5hPct: 3 }), arm("claude", { usage5hPct: 4 })],
		times: { createdAt: NOW - 20 * 60_000, startedAt: NOW - (6 * 60_000 + 10_000), updatedAt: NOW - 5_000 },
	}),
	darkMode,
];

function render(): string[] {
	const width = 83;
	const host = hostFor(width, 24, VIEWS);
	const home = new HomeBlock(host, {
		history: () => ({ sinceYesterday: [], week: { tasks: 7, proven: 5, stopped: 2 } }),
	});
	host.appendToChat(home);
	home.setBoard(board(VIEWS));
	// The window has scrolled: the shell's line and the blank above the top are gone. The top is laid out for the
	// window's stated 80 columns, where the plan names go (the canvas's 83-cell rows are its rules and status line).
	const top = [...new ChatHeaderLine(header).render(80).slice(1), ...home.render(width)];
	const bottom = [...promptRows(width), ...statusLine(VIEWS, readings([34, 52], [18, 30])).render(width)];
	home.dispose();
	return screen(24, top, bottom);
}

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("T23 · Home at 80×24", () => {
	test("every row is the canvas's row", () => {
		expect(textRows(render())).toEqual(goldenTextRows(loadGolden("T23")));
	});

	test("every run is in the canvas's colour role", () => {
		expect(roleDifferences(render(), loadGolden("T23").roles)).toEqual([]);
	});
});
