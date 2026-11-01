/**
 * T18 · the / palette with no task in focus. Decision 20 (1 Nov 2026) replaces the canvas's two columns with the command
 * set (core/slash-commands.ts `SLASH_COMMAND_GROUPS`): four groups, one plain line each, with the `relay <verb>` that
 * does the same from a shell. These tests check the rows against the set itself, so the palette, /help and the prompt's
 * completion cannot drift apart, and the keys: ↑↓ ↵ ⇥ Esc and typing past the last match.
 */

import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import { SLASH_COMMAND_GROUPS } from "../../../src/core/slash-commands.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import {
	CommandPalette,
	chooseItem,
	PaletteView,
	t18Items,
} from "../../../src/modes/interactive/components/command-palette.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { issue214, pr231 } from "../../fixtures/task-views.js";
import { canvasHost, plainRows } from "./canvas-kit.js";

const BOARD: TaskBoard = { repo: "scriptonia", views: [pr231, issue214] };
const ESC = "\x1b";
const ENTER = "\r";
const DOWN = "\x1b[B";
const TAB = "\t";

beforeAll(() => {
	initTheme("relay");
});

describe("T18 · no task in focus (decision 20: the command set)", () => {
	test("lists the command set in its groups, each row with its words and shell form", () => {
		const view = new PaletteView(t18Items, "t18", () => BOARD);
		const rows = plainRows(view.render(137, 60));
		const expected: string[] = [];
		for (const group of SLASH_COMMAND_GROUPS) {
			expected.push(`  ${group.label.toUpperCase()}`);
			for (const row of group.commands) {
				const name = `/${row.name}`.padEnd(21);
				const shell = row.shell ? `${row.shell}${row.args ? ` ${row.args}` : ""}` : "";
				expected.push(`  ${name}${shell ? row.description.padEnd(137 - 29 - 2 - 21) + shell : row.description}`);
			}
		}
		expect(rows.slice(0, expected.length).map((row) => row.trimEnd())).toEqual(expected.map((row) => row.trimEnd()));
		expect(rows.at(-1)).toContain("type to filter   ↑↓ choose   ⇥ complete   ↵ run   esc close");
		// The example is the most urgent task on the board: the stopped #214.
		expect(rows.at(-1)).toContain("/why 214 is relay why 214");
		// The first row is chosen: its name in green on the selection background.
		expect(view.render(137, 60)[1]).toContain(theme.bold(theme.fg("success", "/new")));
	});

	test("has every command a developer needs, and none of the ones with no customer value", () => {
		const names = t18Items().map((item) => item.name);
		for (const name of [
			"login",
			"logout",
			"model",
			"resume",
			"new",
			"clear",
			"settings",
			"status",
			"doctor",
			"update",
			"help",
			"quit",
			"chat",
		]) {
			expect(names).toContain(name);
		}
		for (const name of ["watch", "diff", "merge", "stop", "retry", "answer", "why", "log"])
			expect(names).toContain(name);
		for (const name of ["snapshot", "lessons", "undo", "theme", "export", "motion", "open", "queue", "config"]) {
			expect(names).not.toContain(name);
		}
		expect(new Set(names).size).toBe(names.length);
	});

	test("opens above the prompt, takes the keys, runs on enter, and gives the prompt back", () => {
		const { host, calls, open } = canvasHost({ board: BOARD });
		const surface = new ChatSurface();
		surface.attach(host, []);
		const ran: string[] = [];
		const palette = new CommandPalette({ host, surface, run: (text) => ran.push(text) }).open();
		expect(palette.view.layout).toBe("t18");
		expect(calls.editor).toBe("/");
		expect(surface.liveBlocks("above").map((block) => [block.id, block.menu])).toEqual([["palette", true]]);
		const key = (data: string) =>
			surface.dispatchKey(data, { editorFocused: true, editorEmpty: false, streaming: false });
		key(DOWN);
		expect(palette.view.current()?.name).toBe("clear");
		key(ENTER);
		expect(ran).toEqual(["/clear"]);
		expect(open()).toHaveLength(0);
		expect(surface.liveBlocks("above")).toHaveLength(0);
		expect(calls.editor).toBe("");
	});

	test("filters as you type; tab completes and opens the command's own completion; esc keeps the words; past the last match the prompt takes over", () => {
		const { host, calls } = canvasHost({ board: BOARD });
		const surface = new ChatSurface();
		surface.attach(host, []);
		const key = (data: string) =>
			surface.dispatchKey(data, { editorFocused: true, editorEmpty: false, streaming: false });
		let palette = new CommandPalette({ host, surface, run: () => {} }).open();
		for (const ch of "mod") key(ch);
		expect(calls.editor).toBe("/mod");
		expect(palette.view.current()?.name).toBe("model");
		key(TAB);
		// "/model" and a typed space: the prompt's completion opens on chat, claude and codex at once.
		expect(calls.editor).toBe("/model");
		expect(calls.typed).toEqual([" "]);
		palette = new CommandPalette({ host, surface, run: () => {} }).open();
		for (const ch of "wat") key(ch);
		key(ESC);
		expect(calls.editor).toBe("/wat");
		expect(palette.isClosed).toBe(true);
		palette = new CommandPalette({ host, surface, run: () => {} }).open();
		for (const ch of "memory") key(ch);
		// /memory is off the set, so once nothing matches it is handed to the prompt, whose own completion has every
		// command: they all still work when typed (decision 20). The keys after that are the prompt's.
		expect(palette.isClosed).toBe(true);
		expect(calls.editor.startsWith("/me")).toBe(true);
		expect(key("x")).toBe(false);
	});

	test("enter on a command that needs words puts it in the prompt for them; the rest run", () => {
		const item = (name: string) => t18Items().find((each) => each.name === name)!;
		expect(chooseItem(item("why"))).toEqual({ kind: "edit", text: "/why " });
		expect(chooseItem(item("answer"))).toEqual({ kind: "edit", text: "/answer " });
		expect(chooseItem(item("watch"))).toEqual({ kind: "run", text: "/watch" });
		expect(chooseItem(item("login"))).toEqual({ kind: "run", text: "/login" });
		expect(chooseItem(item("model"))).toEqual({ kind: "run", text: "/model" });
	});

	test("80 columns: the shell forms go, nothing is wider than the line, and it scrolls within its rows", () => {
		const view = new PaletteView(t18Items, "t18", () => BOARD);
		const lines = view.render(80, 18);
		expect(lines.length).toBeLessThanOrEqual(18);
		const rows = plainRows(lines);
		for (const line of rows) expect(line.length).toBeLessThanOrEqual(80);
		expect(rows[0]).toBe("  CHAT");
		expect(rows.some((row) => row.includes("relay status"))).toBe(false);
		for (let i = 0; i < 30; i++) view.move(1);
		const bottom = plainRows(view.render(80, 18));
		expect(bottom.some((row) => row.startsWith("  /quit"))).toBe(true);
		expect(bottom.length).toBeLessThanOrEqual(18);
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
