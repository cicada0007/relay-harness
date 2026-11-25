/**
 * Home against the written design spec (design-spec/09a, 09b; 1 Nov 2026), where the canvas goldens don't reach:
 * - T05 · while composing (137×40, rows 4–8): what needs the person stays in view, and with nothing else going on the
 *   empty sections are one quiet line, "Nothing running. Nothing queued." (09a T05 Layout 9).
 * - T23 · narrow (80×24): a needs-your-answer row still carries the question in quotes (T00 Rules), cut at the edge.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { HomeBlock } from "../../../src/modes/interactive/components/home-block.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { board, exportTimezones, hostFor, loginLoops } from "./design-data.js";
import { forceColour, textRows } from "./screen.js";
import { golden, goldenRows } from "./task-in/golden.js";

beforeAll(() => {
	forceColour();
	initTheme("relay");
});

describe("Home against the written spec", () => {
	test("T05 · rows 4–5 and 8: Needs you, the stopped row, then one quiet line for the empty sections", () => {
		const views = [loginLoops];
		const host = hostFor(137, 40, views);
		const home = new HomeBlock(host, { history: () => ({ sinceYesterday: [] }) });
		host.appendToChat(home);
		home.setBoard(board(views));
		const lines = home.render(137);
		home.dispose();
		const rows = textRows(lines).map((row) => row.trimEnd());
		const design = goldenRows(golden("T05"), 0, 9).map((row) => row.trimEnd());
		const stopped = design[4]!.split("   ↵")[0]!.trimEnd();
		expect(rows.some((row) => row.startsWith(stopped))).toBe(true);
		const nothing = rows.indexOf(design[8]!);
		expect(nothing).toBeGreaterThan(rows.findIndex((row) => row.startsWith(stopped)));
		expect(lines[nothing]).toBe(theme.fg("muted", "Nothing running. Nothing queued."));
	});

	test("with anything running, waiting or queued the line is not said", () => {
		const views = [
			loginLoops,
			{ ...loginLoops, id: "q", name: "#245", title: "Retry export", state: "queued" as const },
		];
		const host = hostFor(137, 40, views);
		const home = new HomeBlock(host, { history: () => ({ sinceYesterday: [] }) });
		host.appendToChat(home);
		home.setBoard(board(views));
		const rows = textRows(home.render(137));
		home.dispose();
		expect(rows.some((row) => row.includes("Nothing running"))).toBe(false);
	});

	test("T23 · narrow, the question stays in its row, in quotes, cut at the edge", () => {
		const views = [exportTimezones];
		const host = hostFor(80, 24, views);
		const home = new HomeBlock(host, { history: () => ({ sinceYesterday: [] }) });
		host.appendToChat(home);
		home.setBoard(board(views));
		const rows = textRows(home.render(80));
		home.dispose();
		// Decision 28 (TUI craft spec §6): the state's word is "needs you" at every width.
		const row = rows.find((each) => each.includes("needs you"));
		expect(row?.trimEnd()).toBe(`  ? #230      Export timezones     needs you · "UTC or the viewer's timezone?"`);
		expect(rows.every((each) => each.length <= 80)).toBe(true);
	});
});
