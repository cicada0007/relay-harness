/**
 * T20 · /chat, and turning it into a task (137×40). The rows the chat draws once `/chat` is typed and three things
 * are said: two questions the chat's model answers on read-only tools, then a task, which the task card offers in
 * T20's form. Rows 0–22 are the scrollback (the header, the turns, the offered task); row 37 is the question in the
 * prompt's place; row 39 is the status line.
 *
 * Every data word comes from where the chat reads it: the model's name from the chat's model, the answers and tool
 * targets from the /chat turn's events (the git read names the pull request it found), the requirements, proof, scope,
 * size and share from the task's draft, "1 task already running" from the board.
 *
 * Known exception, decision 14 (design spec K17): T20's status line says "0 need you"; the count is hidden at 0.
 * Known exception, decision 28 (tui-craft-spec §6, 25 Nov 2026): the plan meter says each plan's share of its 5-hour
 * window in the short form, "Claude 38% of 5h", and the right side's items join with " · ".
 */

import type { Component } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { runChatModeCommand } from "../../../src/modes/interactive/components/chat-commands.js";
import { chatTaskQuestion } from "../../../src/modes/interactive/components/chat-mode-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { t20Chat } from "./chat-mode-fixtures.js";
import { readings, statusLine, streamExports } from "./design-data.js";
import { forceColour, textRows } from "./screen.js";
import { golden, goldenRows, plainRows, roleDiffs, rowDiffs } from "./task-in/golden.js";

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

function rendered(components: readonly Component[], width: number): string[] {
	return components.flatMap((component) => component.render(width));
}

describe("T20 · /chat, and turning it into a task", () => {
	const g = golden("T20");
	const width = g.size.cols;

	async function screen() {
		const chat = await t20Chat();
		expect(runChatModeCommand({ host: chat.host, surface: chat.surface, ports: chat.ports }, "")).toBe(true);
		await chat.say("why does upload.ts accept anonymous uploads at all?");
		await chat.say("so anyone with a link can upload as fast as they like?");
		await chat.say("ok. limit anonymous uploads by IP, 5 a minute, signed-in users unaffected");
		rendered(chat.appended, width);
		// The card takes the prompt's place after its first frame.
		await Promise.resolve();
		const lines = rendered(chat.appended, width);
		// The block starts at the first row with words (the chat's blank line before `› /chat` is the scrollback's).
		const first = plainRows(lines).findIndex((row) => row !== "");
		return { chat, lines: lines.slice(first) };
	}

	test("rows 0–22 are the canvas's, word for word", async () => {
		const { lines } = await screen();
		expect(rowDiffs(plainRows(lines), goldenRows(g, 0, 22), 0)).toEqual([]);
	});

	test("every coloured run of rows 0–22 has its role's colour (you inverse, relay and the tool line quiet)", async () => {
		const { lines } = await screen();
		expect(roleDiffs(g, 0, 22, lines)).toEqual([]);
	});

	test("row 37: the question in the prompt's place, word for word and colour for colour", async () => {
		const { chat } = await screen();
		const place = chat.prompt();
		expect(place).toBeDefined();
		const rows = place!.render(width);
		expect(plainRows([rows[0]!, rows[2]!])).toEqual(["─".repeat(width), "─".repeat(width)]);
		const row = rows[1]!;
		expect(row).toBe(chatTaskQuestion(width));
		expect(rowDiffs(plainRows([row]), goldenRows(g, 37, 37), 37)).toEqual([]);
		expect(roleDiffs(g, 37, 37, [row])).toEqual([]);
	});

	test("row 39: the status line says chat where the counts start, and esc leave chat after the meter", async () => {
		const { chat } = await screen();
		const line = textRows(statusLine([streamExports], readings([38, 53], [21, 31]), chat.surface).render(width))[0]!;
		expect(line.startsWith("scriptonia · main · chat · 1 running")).toBe(true);
		expect(line).toMatch(/Claude 38% of 5h · ChatGPT 21% of 5h · esc leave chat$/u);
		// Decision 14 (K17): no "0 need you".
		expect(line).not.toContain("need you");
	});
});
