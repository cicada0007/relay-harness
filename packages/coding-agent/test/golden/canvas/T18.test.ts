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
import { ChatSurface, PROMPT_ANCHOR } from "../../../src/modes/interactive/components/chat-surface.js";
import {
	CommandPalette,
	chooseItem,
	PaletteView,
	t18Items,
} from "../../../src/modes/interactive/components/command-palette.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { issue214, pr231 } from "../../fixtures/task-views.js";
import { canvasHost, expectRole, goldenRange, painted, plainRows } from "./canvas-kit.js";

const BOARD: TaskBoard = { repo: "scriptonia", views: [pr231, issue214] };
const ESC = "\x1b";
const ENTER = "\r";
const DOWN = "\x1b[B";
const TAB = "\t";

beforeAll(() => {
	initTheme("relay");
});

describe("T18 · no task in focus", () => {
	test("rows 25–36: the two columns, word for word", () => {
		const view = new PaletteView(t18Items, "t18", () => ({ repo: "scriptonia", views: [pr231] }));
		const lines = view.renderT18(137, 34);
		expect(plainRows(lines)).toEqual(goldenRange("T18", 25, 36));
		const rows = plainRows(lines);
		expectRole(lines[0], rows[0]!.slice(0, 60), "dim");
		expectRole(lines[0], "ON THIS REPO", "dim");
		expect(lines[1]).toContain(theme.bg("selectedBg", theme.fg("text", rows[1]!.slice(0, 62))));
		expectRole(lines[2], rows[2]!, "text");
		expectRole(lines[11], "relay why 231", "text");
		expect(lines[11]).toContain(painted("dim", "Each one is also a shell command: /why 231 is"));
	});

	test("opens above the prompt, takes the keys, runs on enter, and gives the prompt back", () => {
		const { host, calls, open } = canvasHost({ board: BOARD });
		const surface = new ChatSurface();
		surface.attach(host, []);
		const ran: string[] = [];
		const palette = new CommandPalette({ host, surface, run: (text) => ran.push(text) }).open();
		expect(palette.view.layout).toBe("t18");
		expect(calls.editor).toBe("/");
		expect(open()[0]?.options).toMatchObject({ aboveMarker: PROMPT_ANCHOR, offsetY: 1 });
		expect(surface.promptAnchorHeld).toBe(true);
		const key = (data: string) =>
			surface.dispatchKey(data, { editorFocused: true, editorEmpty: false, streaming: false });
		key(DOWN);
		expect(palette.view.current()?.name).toBe("why");
		key(ENTER);
		expect(ran).toEqual(["/why"]);
		expect(open()).toHaveLength(0);
		expect(surface.promptAnchorHeld).toBe(false);
		expect(calls.editor).toBe("");
	});

	test("filters as you type in the prompt; tab completes; esc keeps the words; past the last match the prompt takes over", () => {
		const { host, calls } = canvasHost({ board: BOARD });
		const surface = new ChatSurface();
		surface.attach(host, []);
		const key = (data: string) =>
			surface.dispatchKey(data, { editorFocused: true, editorEmpty: false, streaming: false });
		let palette = new CommandPalette({ host, surface, run: () => {} }).open();
		for (const ch of "snap") key(ch);
		expect(calls.editor).toBe("/snap");
		expect(palette.view.current()?.name).toBe("snapshot");
		key(TAB);
		expect(calls.editor).toBe("/snapshot ");
		palette = new CommandPalette({ host, surface, run: () => {} }).open();
		for (const ch of "wat") key(ch);
		key(ESC);
		expect(calls.editor).toBe("/wat");
		expect(palette.isClosed).toBe(true);
		palette = new CommandPalette({ host, surface, run: () => {} }).open();
		for (const ch of "compact") key(ch);
		// /compact is not drawn, so once nothing matches it is handed to the prompt, whose own completion has every
		// command: they all still work when typed (decision 12). The keys after that are the prompt's.
		expect(palette.isClosed).toBe(true);
		expect(calls.editor.startsWith("/com")).toBe(true);
		expect(key("x")).toBe(false);
	});

	test("enter on a command that needs words puts it in the prompt", () => {
		expect(chooseItem(t18Items().find((item) => item.name === "queue")!)).toEqual({ kind: "edit", text: "/queue " });
		expect(chooseItem(t18Items().find((item) => item.name === "undo")!)).toEqual({ kind: "run", text: "/undo" });
	});

	test("80 columns: one column, nothing wider than the line", () => {
		const view = new PaletteView(t18Items, "t18", () => BOARD);
		const lines = view.renderT18(80, 18);
		expect(lines.length).toBeLessThanOrEqual(18);
		for (const line of plainRows(lines)) expect(line.length).toBeLessThanOrEqual(80);
		expect(plainRows(lines)[0]).toBe("ON TASKS");
	});
});

describe("the palette's new commands", () => {
	test("/queue adds the task and keeps going; with no words it asks for them; /open and /snapshot are the verbs", async () => {
		const { runOpenCommand, runQueueCommand, runSnapshotCommand } = await import(
			"../../../src/modes/interactive/components/task-commands.js"
		);
		const { host, calls } = canvasHost({ board: BOARD });
		const added: string[] = [];
		runQueueCommand({ host, ports: undefined as never }, "", async () => ({ taskId: "t", name: "x" }));
		expect(calls.editor).toBe("/queue ");
		runQueueCommand({ host, ports: undefined as never }, "fix the flaky test", async (_cwd, text) => {
			added.push(text);
			return { taskId: "t9", name: "fix-the-flaky-test" };
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(added).toEqual(["fix the flaky test"]);
		expect(calls.status.at(-1)).toBe("Queued fix-the-flaky-test · the queue's run picks it up · /status shows it");
		runOpenCommand({ host, ports: undefined as never }, "231");
		runSnapshotCommand({ host, ports: undefined as never }, "");
		expect(calls.verbs).toEqual(["open 231", "snapshot"]);
	});
});
