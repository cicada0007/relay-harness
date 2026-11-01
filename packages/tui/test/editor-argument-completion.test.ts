import assert from "node:assert";
import { describe, it } from "node:test";
import type { AutocompleteProvider } from "../src/autocomplete.js";
import { Editor } from "../src/components/editor.js";
import { TUI } from "../src/tui.js";
import { defaultEditorTheme } from "./test-themes.js";
import { VirtualTerminal } from "./virtual-terminal.js";

/** A provider that offers a command's arguments once a space follows its name: "/why " offers the tasks. */
const provider: AutocompleteProvider = {
	async getSuggestions(lines, _line, col) {
		const text = (lines[0] ?? "").slice(0, col);
		if (text === "/why ") return { prefix: "", items: [{ value: "231", label: "231" }] };
		return null;
	},
	applyCompletion(lines, cursorLine, cursorCol, item) {
		const next = [...lines];
		next[cursorLine] = `${next[cursorLine] ?? ""}${item.value}`;
		return { lines: next, cursorLine, cursorCol: cursorCol + item.value.length };
	},
};

const tick = async () => {
	await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
};

describe("argument completion (decision 20, 1 Nov 2026)", () => {
	it("opens on the space after a command's name, so /why offers the tasks before anything is typed", async () => {
		const tui = new TUI(new VirtualTerminal(40, 12));
		const editor = new Editor(tui, defaultEditorTheme);
		tui.setFocus(editor);
		editor.setAutocompleteProvider(provider);
		editor.setText("/why");
		editor.handleInput(" ");
		await tick();
		assert.equal(editor.isShowingAutocomplete(), true);
	});

	it("does not open on a space anywhere else", async () => {
		const tui = new TUI(new VirtualTerminal(40, 12));
		const editor = new Editor(tui, defaultEditorTheme);
		tui.setFocus(editor);
		editor.setAutocompleteProvider(provider);
		editor.setText("fix the");
		editor.handleInput(" ");
		await tick();
		assert.equal(editor.isShowingAutocomplete(), false);
	});
});
