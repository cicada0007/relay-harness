import assert from "node:assert";
import { describe, it } from "node:test";
import type { AutocompleteProvider } from "../src/autocomplete.js";
import { Editor } from "../src/components/editor.js";
import { TUI } from "../src/tui.js";
import { defaultEditorTheme } from "./test-themes.js";
import { VirtualTerminal } from "./virtual-terminal.js";

/**
 * "/ is not showing the commands popup" (24 Nov 2026). Each request waited for the one before it, so one lookup
 * that threw (or never answered) failed every request after it, and "/" never opened again in that chat.
 */

const commands = { prefix: "/", items: [{ value: "help", label: "help" }] };

function provider(argumentLookup: () => Promise<never>): AutocompleteProvider {
	return {
		async getSuggestions(lines, _line, col) {
			const text = (lines[0] ?? "").slice(0, col);
			if (text === "/model ") return argumentLookup();
			if (text === "/") return commands;
			return null;
		},
		applyCompletion(lines, cursorLine, cursorCol) {
			return { lines, cursorLine, cursorCol };
		},
	};
}

const settle = async (ms = 0) => {
	await Promise.resolve();
	await new Promise((resolve) => setTimeout(resolve, ms));
	await new Promise((resolve) => setImmediate(resolve));
};

function editorWith(p: AutocompleteProvider): Editor {
	const tui = new TUI(new VirtualTerminal(60, 16));
	const editor = new Editor(tui, defaultEditorTheme);
	tui.setFocus(editor);
	editor.setAutocompleteProvider(p);
	return editor;
}

describe("the command list after a lookup that failed (24 Nov 2026)", () => {
	it("still opens on / after an argument lookup threw", async () => {
		const editor = editorWith(provider(() => Promise.reject(new Error("Claude needs an update"))));
		editor.setText("/model");
		editor.handleInput(" ");
		await settle();
		assert.equal(editor.isShowingAutocomplete(), false);

		editor.setText("");
		editor.handleInput("/");
		await settle();
		assert.equal(editor.isShowingAutocomplete(), true);
	});

	it("still opens on / after an argument lookup never answered", async () => {
		const editor = editorWith(provider(() => new Promise<never>(() => {})));
		editor.setText("/model");
		editor.handleInput(" ");
		await settle();

		editor.setText("");
		editor.handleInput("/");
		await settle(400);
		assert.equal(editor.isShowingAutocomplete(), true);
	});
});
