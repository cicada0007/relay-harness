/** ^R (T19, "search your history"): the newest earlier prompt with the typed words, then further back. */
import assert from "node:assert";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.js";
import { TUI } from "../src/tui.js";
import { defaultEditorTheme } from "./test-themes.js";
import { VirtualTerminal } from "./virtual-terminal.js";

function editorWith(history: string[]): Editor {
	const editor = new Editor(new TUI(new VirtualTerminal(80, 24)), defaultEditorTheme);
	for (const entry of [...history].reverse()) editor.addToHistory(entry);
	return editor;
}

describe("Editor.searchHistory", () => {
	it("finds the newest earlier prompt containing the typed words, any case, then older ones", () => {
		const editor = editorWith([
			"fix the Safari login loop",
			"add rate limiting to upload",
			"why did the upload task stop",
		]);
		editor.setText("UPLOAD");
		assert.strictEqual(editor.searchHistory(), true);
		assert.strictEqual(editor.getText(), "add rate limiting to upload");
		assert.strictEqual(editor.searchHistory(), true);
		assert.strictEqual(editor.getText(), "why did the upload task stop");
		assert.strictEqual(editor.searchHistory(), false, "nothing further back");
		assert.strictEqual(editor.getText(), "why did the upload task stop");
	});

	it("an empty prompt steps through every earlier prompt; typing starts a new search", () => {
		const editor = editorWith(["one", "two"]);
		assert.strictEqual(editor.searchHistory(), true);
		assert.strictEqual(editor.getText(), "one");
		editor.setText("tw");
		assert.strictEqual(editor.searchHistory(), true);
		assert.strictEqual(editor.getText(), "two");
	});
});
