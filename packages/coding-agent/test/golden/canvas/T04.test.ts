/**
 * T04 · Home, a normal day (137×40): the one-line top, Home's sections with the canvas's own tasks, Since yesterday,
 * This week, the prompt between its rules and the status line. Golden: `T04/golden.txt`, `T04/golden.roles.json`.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ChatHeaderLine } from "../../../src/modes/interactive/components/chat-header.js";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import type { HomeHistory } from "../../../src/modes/interactive/components/home-render.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { board, header, hostFor, readings, statusLine, T04_VIEWS } from "./design-data.js";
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

const HISTORY: HomeHistory = {
	sinceYesterday: [
		{ proven: true, label: "PR #229", what: "merged without edits", detail: "codex +1 on fixes here" },
		{ proven: false, label: "PR #226", what: "reverted by you", detail: "1 lesson proposed · /lessons" },
	],
	week: {
		tasks: 7,
		proven: 5,
		stopped: 2,
		used: [
			{ plan: "Claude", pct: 31 },
			{ plan: "ChatGPT", pct: 12 },
		],
	},
};

/**
 * Known differences, each allowed by a decision:
 * - Decision 11 (bell only, until phone exists): "bell + phone sent" reads "bell sent".
 */
const EXCEPTIONS: Record<number, { decision: number; design: string; ours: string }> = {
	6: { decision: 11, design: "bell + phone sent", ours: "bell sent" },
};

function render(): string[] {
	const width = 137;
	const host = hostFor(width, 40, T04_VIEWS);
	const home = new HomeBlock(host, { history: () => HISTORY });
	host.appendToChat(home);
	home.setBoard(board(T04_VIEWS));
	const top = [shellLine(), ...new ChatHeaderLine(header).render(width), ...home.render(width)];
	const bottom = [...promptRows(width), ...statusLine(T04_VIEWS, readings([34, 52], [18, 30])).render(width)];
	home.dispose();
	return screen(40, top, bottom);
}

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("T04 · Home, a normal day", () => {
	test("every row is the canvas's row", () => {
		const golden = goldenTextRows(loadGolden("T04"));
		const ours = textRows(render());
		const expected = golden.map((row, index) => {
			const exception = EXCEPTIONS[index];
			return exception ? row.replace(exception.design, exception.ours) : row;
		});
		expect(ours).toEqual(expected);
	});

	test("every run is in the canvas's colour role", () => {
		const golden = loadGolden("T04");
		expect(roleDifferences(render(), golden.roles, { exceptRows: Object.keys(EXCEPTIONS).map(Number) })).toEqual([]);
	});
});
