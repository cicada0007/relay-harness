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

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("T03 · Home, nothing going on", () => {
	test("every row is the canvas's row", async () => {
		expect(textRows(await render())).toEqual(goldenTextRows(loadGolden("T03")));
	});

	test("every run is in the canvas's colour role", async () => {
		expect(roleDifferences(await render(), loadGolden("T03").roles)).toEqual([]);
	});
});
