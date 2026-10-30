import assert from "node:assert";
import { describe, it } from "node:test";
import type { AutocompleteProvider } from "../src/autocomplete.js";
import { Editor } from "../src/components/editor.js";
import { TUI } from "../src/tui.js";
import { defaultEditorTheme } from "./test-themes.js";
import { VirtualTerminal } from "./virtual-terminal.js";

const autocompleteProvider: AutocompleteProvider = {
	async getSuggestions() {
		return {
			prefix: "/",
			items: [
				{ value: "/help", label: "help" },
				{ value: "/hotkeys", label: "hotkeys" },
			],
		};
	},
	applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
		const nextLines = [...lines];
		const line = nextLines[cursorLine] ?? "";
		const before = line.slice(0, cursorCol - prefix.length);
		nextLines[cursorLine] = before + item.value + line.slice(cursorCol);
		return { lines: nextLines, cursorLine, cursorCol: before.length + item.value.length };
	},
};

async function createOpenAutocomplete(): Promise<Editor> {
	const tui = new TUI(new VirtualTerminal(40, 12));
	const editor = new Editor(tui, defaultEditorTheme);
	tui.setFocus(editor);
	editor.setAutocompleteProvider(autocompleteProvider);
	editor.handleInput("/");
	await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(editor.isShowingAutocomplete(), true);
	return editor;
}

describe("editor autocomplete overlay", () => {
	it("anchors the overlay to the active input row", async () => {
		const editor = await createOpenAutocomplete();
		const lines = editor.render(40);

		assert.equal(lines[0]?.includes("\x1b_relay:autocomplete:"), false);
		assert.equal(lines[1]?.includes("\x1b_relay:autocomplete:"), true);
	});

	it("closes synchronously when typing leaves the completion context", async () => {
		const editor = await createOpenAutocomplete();

		editor.handleInput("/");

		assert.equal(editor.getText(), "//");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	it("keeps the overlay visible when fullscreen clips the editor top row", async () => {
		const terminal = new VirtualTerminal(40, 5);
		const tui = new TUI(terminal);
		const editor = new Editor(tui, defaultEditorTheme);
		tui.setFocus(editor);
		editor.setAutocompleteProvider(autocompleteProvider);
		tui.start();
		tui.enterFullscreen({ scroll: [], dock: editor, mouse: false });

		editor.handleInput("/");
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		tui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("help"));
		assert.ok(viewport[1]?.includes("hotkeys"));
		assert.ok(viewport[3]?.includes("/"));
		tui.stop();
	});

	it("keeps one suggestion visible when the editor is at the terminal top edge", async () => {
		const terminal = new VirtualTerminal(40, 3);
		const tui = new TUI(terminal);
		const editor = new Editor(tui, defaultEditorTheme);
		tui.addChild(editor);
		tui.setFocus(editor);
		editor.setAutocompleteProvider(autocompleteProvider);
		tui.start();

		editor.handleInput("/");
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		tui.requestRender(true);
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("hotkeys"));
		assert.ok(viewport[1]?.includes("/"));
		tui.stop();
	});
});

describe("editor autocomplete drawn inline (T05)", () => {
	const fileProvider: AutocompleteProvider = {
		async getSuggestions() {
			return {
				prefix: "@src/api/up",
				items: [
					{ value: "@src/api/upload.ts", label: "src/api/upload.ts" },
					{ value: "@src/api/upload.test.ts", label: "src/api/upload.test.ts" },
				],
			};
		},
		applyCompletion: autocompleteProvider.applyCompletion,
	};

	it("draws the suggestions as the editor's first rows, flush left, above its rule, and opens no overlay", async () => {
		const tui = new TUI(new VirtualTerminal(60, 20));
		const editor = new Editor(tui, defaultEditorTheme, { autocompleteInline: true, promptPrefix: "› " });
		tui.setFocus(editor);
		editor.setAutocompleteProvider(fileProvider);
		editor.handleInput("@");
		// "@" suggestions wait out a short debounce.
		await new Promise((resolve) => setTimeout(resolve, 60));
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(editor.isShowingAutocomplete(), true);
		const lines = editor.render(60).map((line) => line.replace(/\x1b\[[0-9;]*m/gu, ""));
		const rule = lines.findIndex((line) => /^─+$/u.test(line));
		assert.ok(rule > 0, "the list comes before the top rule");
		assert.ok(lines.slice(0, rule).some((line) => line.includes("src/api/upload.ts")));
		// No prompt-prefix inset: the list's own rows, as it draws them at the full width.
		assert.ok(!lines.slice(0, rule).some((line) => line.startsWith("    ")), "not inset by the prompt prefix");
		assert.equal((tui as unknown as { overlayStack: unknown[] }).overlayStack.length, 0);
	});
});
