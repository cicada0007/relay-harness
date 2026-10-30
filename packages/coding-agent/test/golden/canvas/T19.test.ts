/**
 * T19 · ? keys (match the canvas, 30 Oct 2026): rows 21–36 at 137 columns, built from the bindings, each run in the
 * theme token for its role. Rows 1–4 (header and Running) and 37–40 (the prompt and the status line) are the home
 * lane's and stay in view: the list is drawn just above the prompt.
 *
 * Not one of decisions 9–12; reported as not built (a row is never drawn for a key that does nothing):
 * - "^R  search your history": the prompt has no history search, and ctrl+r opens heartbeats.
 * - "#   pick agents": typing # picks nothing yet.
 * - "^L  clear the screen · scrollback is kept": ctrl+l opens the model picker.
 * - "⇥  queue · after the turn": the follow-up is bound to alt+enter (⌥↵); tab completes in the prompt. The row shows
 *   the key the person's own bindings have.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../../../src/core/keybindings.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { keyGlyph, keysLines, openKeys } from "../../../src/modes/interactive/components/keys-overlay.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { canvasHost, expectRole, goldenRange, plainRows } from "./canvas-kit.js";

const dir = mkdtempSync(join(tmpdir(), "t19-"));

beforeAll(() => {
	initTheme("relay");
	setKeybindings(KeybindingsManager.create(dir, join(dir, "keys.json")));
});

describe("T19 · keys", () => {
	test("rows 21–36, from the bindings", () => {
		const lines = keysLines(137);
		const rows = plainRows(lines);
		const golden = goldenRange("T19", 21, 36);
		// As drawn: the title, the headings, the first three rows of each column but for ⇥ (see the header).
		expect(rows.slice(0, 4)).toEqual(golden.slice(0, 4));
		expect(rows[4]).toBe(golden[4]!.replace("⇥    queue", "⌥↵   queue"));
		expect(rows[5]).toBe(golden[5]);
		// WRITING has no ^R or # row, so "@" moves up two and the other columns stay where they are.
		expect(rows.slice(6, 9)).toEqual([
			"@    file or folder         w    watch the log           r    retry                   esc  back",
			"                            s    stop an agent           c    comment, as follow-up",
			"                            ^O   full transcript",
		]);
		// The second band as drawn, without ^L.
		expect(rows.slice(9)).toEqual(
			golden.slice(9).map((row) => row.replace(/ {2}\^L {3}clear the screen · scrollback is kept$/u, "").trimEnd()),
		);
		expectRole(lines[0], "Keys", "white");
		expectRole(lines[0], "the same letter means the same thing on every screen", "dim");
		expectRole(lines[2], "WRITING", "dim");
		expect(lines[3]).toContain(theme.bold(theme.fg("text", "↵    ")));
		expect(lines[3]).toContain(theme.fg("text", "send"));
	});

	test("a rebound key shows as rebound", () => {
		writeFileSync(join(dir, "keys.json"), JSON.stringify({ "app.editor.external": "ctrl+e" }));
		setKeybindings(KeybindingsManager.create(dir, join(dir, "keys.json")));
		expect(plainRows(keysLines(137)).some((row) => row.startsWith("^E   prompt in $EDITOR"))).toBe(true);
		writeFileSync(join(dir, "keys.json"), "{}");
		setKeybindings(KeybindingsManager.create(dir, join(dir, "keys.json")));
	});

	test("key glyphs", () => {
		expect(["enter", "ctrl+j", "shift+enter", "alt+enter", "tab", "escape", "ctrl+]"].map(keyGlyph)).toEqual([
			"↵",
			"^J",
			"⇧↵",
			"⌥↵",
			"⇥",
			"esc",
			"^]",
		]);
	});

	test("opens above the prompt; ? or esc closes; any other key closes it and goes to the prompt", () => {
		const { host, open } = canvasHost();
		const surface = new ChatSurface();
		surface.attach(host, []);
		const key = (data: string) =>
			surface.dispatchKey(data, { editorFocused: true, editorEmpty: true, streaming: false });
		openKeys({ host, surface, ports: undefined as never });
		expect(surface.liveBlocks("above").map((block) => [block.id, block.menu])).toEqual([["keys", true]]);
		expect(key("?")).toBe(true);
		expect(open()).toHaveLength(0);
		openKeys({ host, surface, ports: undefined as never });
		expect(key("a")).toBe(false);
		expect(open()).toHaveLength(0);
		expect(surface.liveBlocks("above")).toHaveLength(0);
	});

	test("nothing wraps at 80 or 60 columns", () => {
		for (const width of [60, 80])
			for (const row of plainRows(keysLines(width))) expect(row.length).toBeLessThanOrEqual(width);
	});
});
