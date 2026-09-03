import assert from "node:assert";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { Editor } from "../src/components/editor.js";
import { TUI } from "../src/tui.js";
import { visibleWidth } from "../src/utils.js";
import { defaultEditorTheme } from "./test-themes.js";
import { VirtualTerminal } from "./virtual-terminal.js";

function createTestTUI(cols = 80, rows = 24): TUI {
	return new TUI(new VirtualTerminal(cols, rows));
}

describe("editor frame styles", () => {
	it("draws rules by default, so dialogs keep the shape they had", () => {
		const editor = new Editor(createTestTUI(), defaultEditorTheme);
		const lines = editor.render(40).map(stripVTControlCharacters);

		assert.equal(lines[0]?.includes("╭"), false);
		assert.equal(lines[0], "─".repeat(40));
		assert.equal(lines[lines.length - 1], "─".repeat(40));
	});

	it("closes the sides into a rectangle when asked, at every row", () => {
		const editor = new Editor(createTestTUI(), defaultEditorTheme, { frameStyle: "box" });
		editor.setText("hello");
		const rendered = editor.render(40);
		const lines = rendered.map(stripVTControlCharacters);

		assert.ok(lines[0]?.startsWith("╭"), `top opens the box: ${lines[0]}`);
		assert.ok(lines[0]?.endsWith("╮"), `top closes the box: ${lines[0]}`);
		assert.ok(lines[lines.length - 1]?.startsWith("╰"));
		assert.ok(lines[lines.length - 1]?.endsWith("╯"));
		for (const line of lines.slice(1, -1)) {
			assert.ok(line.startsWith("│"), `row is bracketed: ${line}`);
			assert.ok(line.endsWith("│"), `row is closed: ${line}`);
		}
		// Every row lands in the same column, markers included.
		for (const line of rendered) {
			assert.equal(visibleWidth(line), 40, `row fills the width exactly: ${stripVTControlCharacters(line)}`);
		}
	});

	it("keeps the box shut when the text scrolls, so the indicator sits inside it", () => {
		const editor = new Editor(createTestTUI(40, 12), defaultEditorTheme, { frameStyle: "box" });
		editor.setText(Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n"));
		const lines = editor.render(40).map(stripVTControlCharacters);

		assert.ok(
			lines.some((line) => line.includes("more")),
			"an indicator is shown at all",
		);
		for (const line of lines) {
			assert.equal(visibleWidth(line), 40);
		}
		assert.ok(lines[0]?.startsWith("╭"));
		assert.ok(lines[lines.length - 1]?.endsWith("╯"));
	});

	it("gives up the box rather than overflowing a terminal too narrow to hold one", () => {
		const editor = new Editor(createTestTUI(6, 12), defaultEditorTheme, { frameStyle: "box" });
		editor.setText("hi");
		const lines = editor.render(6).map(stripVTControlCharacters);

		assert.equal(
			lines.some((line) => line.includes("╭") || line.includes("│")),
			false,
		);
		for (const line of editor.render(6)) {
			assert.ok(visibleWidth(line) <= 6, `row stays inside the terminal: ${stripVTControlCharacters(line)}`);
		}
	});
});
