/**
 * C11 · T18 · the / palette (match the canvas, 30 Oct 2026), with the design's sample data, against the design's rows,
 * and each run in the theme token for its role.
 *
 * - T18 (no task in focus), 137×40: rows 25–36 are the palette, drawn just above the prompt. Rows 1–4 (header and
 *   Needs you) and 37–40 (the prompt and the status line) are the home lane's and stay as they are.
 * - C11 (upload-limits in focus), 140×44 drawn up to 145 wide: rows 18–38 are the palette under the prompt. Rows 13–17
 *   (the chat and the prompt box) and 39's status line are other lanes'; this palette adds the status line's
 *   "↑↓ choose · tab complete · enter run · each works from your shell" as a left segment, checked here.
 *
 * Known exceptions: none of decisions 9–12 apply. The prompt's own "› /  type to filter · fuzzy, …" (C11 row 16) is the
 * home lane's prompt with "/" in it; the drawn hint after the slash needs a prompt hint the editor does not have.
 */

import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { CommandPalette, c11Items, PaletteView } from "../../../src/modes/interactive/components/command-palette.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { issue214, pr231 } from "../../fixtures/task-views.js";
import { canvasHost, expectRole, goldenRange, painted, plainRows } from "./canvas-kit.js";

const BOARD: TaskBoard = { repo: "scriptonia", views: [pr231, issue214] };
const _ESC = "\x1b";
const ENTER = "\r";
const _DOWN = "\x1b[B";
const _TAB = "\t";

beforeAll(() => {
	initTheme("relay");
});

describe("C11 · upload-limits in focus", () => {
	test("rows 18–38: the three groups, with the board's data", () => {
		const view = new PaletteView(
			() => c11Items({ task: pr231, board: BOARD, proposedLessons: 1 }),
			"c11",
			() => BOARD,
		);
		const lines = view.renderC11(145, 40);
		expect(plainRows(lines)).toEqual(goldenRange("C11", 18, 38));
		expectRole(lines[0], "ON THIS TASK · upload-limits", "dim");
		expect(lines[1]).toContain(theme.bold(theme.fg("success", "/merge")));
		expect(lines[1]).toContain(theme.fg("success", "#231"));
		expect(lines[1]).toContain(theme.fg("muted", "relay"));
		expectRole(lines[2], "/diff                ", "white");
		expect(lines[2]).toContain(theme.fg("muted", plainRows(lines)[2]!.slice(23)));
	});

	test("opens under the prompt with its keys on the status line; a task verb runs on the task", () => {
		const { host, calls } = canvasHost({ board: BOARD, columns: 140, rows: 44 });
		const surface = new ChatSurface();
		surface.attach(host, []);
		surface.noteTask(pr231.id);
		const ran: string[] = [];
		const palette = new CommandPalette({ host, surface, run: (text) => ran.push(text) }).open();
		expect(palette.view.layout).toBe("c11");
		expect(surface.liveBlocks("below")).toHaveLength(1);
		const status = surface.statusSegments("left").map((segment) => segment.render({ columns: 140, board: BOARD }));
		expect(status).toContain(painted("dim", "↑↓ choose · tab complete · enter run · each works from your shell"));
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		expect(ran).toEqual(["/merge 231"]);
		expect(surface.liveBlocks("below")).toHaveLength(0);
		expect(surface.statusSegments("left")).toHaveLength(0);
		expect(calls.editor).toBe("");
	});

	test("without a stopped task or waiting lessons, those words are left out", () => {
		const items = c11Items({ task: pr231, board: { repo: "scriptonia", views: [pr231] } });
		expect(items.find((item) => item.name === "retry")).toMatchObject({
			text: "run a stopped task again",
			shell: "relay retry",
		});
		expect(items.find((item) => item.name === "lessons")?.text).toBe("accept or remove what Relay learned");
	});
});

describe("C11 at 80 columns", () => {
	test("the shell forms go so what each command does keeps its room; nothing is wider than the line", () => {
		const view = new PaletteView(
			() => c11Items({ task: pr231, board: BOARD }),
			"c11",
			() => BOARD,
		);
		const rows = plainRows(view.renderC11(80, 20));
		expect(rows[1]).toBe("  /merge               merge PR #231 · proven ✓ L2, CI passed");
		for (const row of rows) expect(row.length).toBeLessThanOrEqual(80);
		expect(rows.some((row) => row.includes("relay "))).toBe(false);
	});
});
