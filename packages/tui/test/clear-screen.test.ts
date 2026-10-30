/**
 * ^L (T19, "clear the screen · scrollback is kept"): the screen scrolls up into the scrollback, nothing is erased, and
 * the next frame starts at the top of an empty screen.
 */
import assert from "node:assert";
import { describe, it } from "node:test";
import { type Component, TUI } from "../src/tui.js";
import { VirtualTerminal } from "./virtual-terminal.js";

class Lines implements Component {
	lines: string[] = [];
	render(): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class Logging extends VirtualTerminal {
	writes = "";
	override write(data: string): void {
		this.writes += data;
		super.write(data);
	}
}

describe("TUI.clearScreen", () => {
	it("moves what was on screen into the scrollback and draws the next frame from the top", async () => {
		const terminal = new Logging(30, 8);
		const tui = new TUI(terminal);
		const chat = new Lines();
		const prompt = new Lines();
		chat.lines = ["you: first", "relay: an answer", "you: second"];
		prompt.lines = ["› draft"];
		tui.addChild(chat);
		tui.addChild(prompt);
		tui.start();
		await terminal.waitForRender();
		terminal.writes = "";

		chat.lines = [];
		tui.clearScreen();
		await terminal.waitForRender();

		const screen = (await terminal.flushAndGetViewport()).map((line) => line.trimEnd());
		assert.deepStrictEqual(screen, ["› draft", "", "", "", "", "", "", ""]);
		const scrollback = terminal.getScrollBuffer().map((line) => line.trimEnd());
		assert.ok(scrollback.includes("relay: an answer"), "the old screen is kept in the scrollback");
		assert.ok(!terminal.writes.includes("\x1b[2J") && !terminal.writes.includes("\x1b[3J"), "nothing is erased");
		tui.stop();
	});
});
