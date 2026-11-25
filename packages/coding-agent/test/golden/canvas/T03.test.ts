/**
 * T03 · Home, nothing going on (137×40): the one-line top, "Nothing needs you. Nothing is running.", From this repo
 * with the canvas's three suggestions, the prompt between its rules and the status line.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ChatHeaderLine } from "../../../src/modes/interactive/components/chat-header.js";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import type { HomeSuggestion } from "../../../src/modes/interactive/components/home-render.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { board, header, hostFor, readings, statusLine } from "./design-data.js";
import {
	forceColour,
	goldenTextRows,
	loadGolden,
	promptRows,
	roleDifferences,
	screen,
	shellLine,
	textRows,
} from "./screen.js";

const SUGGESTIONS: HomeSuggestion[] = [
	{
		source: "TODO",
		where: "api/export.ts:88",
		title: "stream large exports instead of buffering",
		difficulty: "hard",
		agents: 2,
		windowPct: 15,
		prompt: "stream large exports instead of buffering",
	},
	{
		source: "#219",
		where: "from GitHub",
		title: "dark mode flickers light on first load",
		difficulty: "medium",
		agents: 1,
		windowPct: 6,
		prompt: "dark mode flickers light on first load",
	},
	{
		source: "knip",
		where: "4 unused deps",
		title: "remove dependencies nothing imports",
		difficulty: "small",
		agents: 1,
		windowPct: 2,
		prompt: "remove dependencies nothing imports",
	},
];

async function render(): Promise<string[]> {
	const width = 137;
	const host = hostFor(width, 40, []);
	const home = new HomeBlock(host, { suggestions: async () => SUGGESTIONS });
	host.appendToChat(home);
	home.setBoard(board([]));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const top = [shellLine(), ...new ChatHeaderLine(header).render(width), ...home.render(width)];
	const bottom = [...promptRows(width), ...statusLine([], readings([8, 41], [0, 22])).render(width)];
	return screen(40, top, bottom);
}

/**
 * Known exception, decision 28 (tui-craft-spec §1.7 and §6, 25 Nov 2026): the status line, the last row, is checked
 * against its new words rather than the canvas's: the left side says where you are and what waits for you ("1 running"
 * is not said; a done task is "ready for review", not one that needs you), and the plan meter says each plan's share of
 * its 5-hour window, "Claude 34% of 5h".
 */

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

/**
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): a suggestion's share of a plan is §6's short form, "~15% of 5h", never
 * "~15% of a 5h window" (rows 7–9; the last words on their rows, so nothing after them moves).
 */
const DECISION_28_ROWS = [7, 8, 9];

describe("T03 · Home, nothing going on", () => {
	test("every row is the canvas's row", async () => {
		const golden = goldenTextRows(loadGolden("T03"));
		golden[39] = `scriptonia · main${" ".repeat(137 - 17 - 34)}Claude 8% of 5h · ChatGPT 0% of 5h`;
		for (const row of DECISION_28_ROWS) golden[row] = (golden[row] ?? "").replace(/ of a 5h window\s*$/u, " of 5h");
		expect(textRows(await render())).toEqual(golden);
	});

	test("every run is in the canvas's colour role", async () => {
		const roles = loadGolden("T03")
			.roles.filter((row) => row.row !== 39)
			.map((row) =>
				DECISION_28_ROWS.includes(row.row)
					? { ...row, runs: row.runs.filter((run) => !run.text.includes("of a 5h window")) }
					: row,
			);
		expect(roleDifferences(await render(), roles)).toEqual([]);
	});
});
