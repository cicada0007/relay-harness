import assert from "node:assert";
import { describe, it } from "node:test";
import { type Component, TUI } from "../src/tui.js";
import { VirtualTerminal } from "./virtual-terminal.js";

/** Decision 19 (1 Nov 2026): the chat owns the terminal; the composer and status line are always its last rows. */

class Lines implements Component {
	constructor(public lines: string[] = []) {}
	render(): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

function chat(columns: number, rows: number, transcript: string[]) {
	const terminal = new VirtualTerminal(columns, rows);
	terminal.write("~/code/app $ relay\r\n");
	const tui = new TUI(terminal);
	tui.setAnchorBottom(true);
	const body = new Lines(transcript);
	const dock = new Lines(["─── prompt", "› describe a task", "app main · idle"]);
	tui.addChild(body);
	tui.addChild(dock);
	tui.start();
	return { terminal, tui, body, dock };
}

async function settle(terminal: VirtualTerminal): Promise<void> {
	await terminal.waitForRender();
	await new Promise((resolve) => setTimeout(resolve, 30));
	await terminal.flush();
}

const lastRow = (viewport: string[]) => viewport[viewport.length - 1]?.trimEnd();
const count = (lines: string[], text: string) => lines.filter((line) => line.trimEnd() === text).length;

describe("bottom-anchored chat", () => {
	it("puts the composer and status line on the last rows even with little content", async () => {
		const { terminal, tui } = chat(80, 24, ["", "relay 0.6 · header", "", "Nothing needs you."]);
		await settle(terminal);
		const viewport = terminal.getViewport();
		assert.equal(lastRow(viewport), "app main · idle");
		assert.equal(viewport[22]?.trimEnd(), "› describe a task");
		assert.equal(viewport[20]?.trimEnd(), "Nothing needs you.");
		// The shell's own line went up into scrollback, not erased.
		assert.equal(count(terminal.getScrollBuffer(), "~/code/app $ relay"), 1);
		tui.stop();
	});

	it("keeps them last through resizes, at every size", async () => {
		const { terminal, tui } = chat(80, 24, [
			"",
			"relay 0.6 · header",
			"",
			"Needs you",
			"  ✓ PR #9  Add a CSV export",
		]);
		await settle(terminal);
		for (const [columns, rows] of [
			[120, 40],
			[200, 50],
			[80, 24],
			[137, 40],
			[60, 12],
		] as const) {
			terminal.resize(columns, rows);
			await settle(terminal);
			const viewport = terminal.getViewport();
			assert.equal(lastRow(viewport), "app main · idle", `${columns}×${rows}`);
			assert.equal(count(viewport, "relay 0.6 · header"), 1, `${columns}×${rows}: header once on screen`);
		}
		tui.stop();
	});

	it("scrolls long output into the terminal's scrollback once, with the composer still at the bottom", async () => {
		const { terminal, tui, body } = chat(80, 24, ["", "relay 0.6 · header", ""]);
		await settle(terminal);
		for (let i = 0; i < 60; i++) {
			body.lines = [...body.lines, `answer line ${i}`];
			tui.requestRender();
			if (i % 7 === 0) await settle(terminal);
		}
		await settle(terminal);
		const buffer = terminal.getScrollBuffer();
		assert.equal(lastRow(terminal.getViewport()), "app main · idle");
		assert.equal(count(buffer, "relay 0.6 · header"), 1);
		for (let i = 0; i < 60; i++) assert.equal(count(buffer, `answer line ${i}`), 1, `answer line ${i}`);
		assert.equal(count(buffer, "› describe a task"), 1, "the prompt is never left behind in scrollback");
		tui.stop();
	});

	it("never draws committed lines twice when a live line goes away", async () => {
		const { terminal, tui, body } = chat(80, 24, ["", "relay 0.6 · header"]);
		for (let i = 0; i < 40; i++) body.lines.push(`line ${i}`);
		body.lines.push("⠋ Working");
		tui.requestRender();
		await settle(terminal);
		body.lines = body.lines.slice(0, -1);
		tui.requestRender();
		await settle(terminal);
		const buffer = terminal.getScrollBuffer();
		for (let i = 0; i < 40; i++) assert.equal(count(buffer, `line ${i}`), 1, `line ${i}`);
		assert.equal(count(buffer, "⠋ Working"), 0);
		assert.equal(lastRow(terminal.getViewport()), "app main · idle");
		tui.stop();
	});

	it("rewrites one row for a spinner tick", async () => {
		const { terminal, tui, body } = chat(80, 24, ["", "relay 0.6 · header", "⠋ stream-exports"]);
		await settle(terminal);
		tui.resetRenderStats();
		body.lines = ["", "relay 0.6 · header", "⠙ stream-exports"];
		tui.requestRender();
		await settle(terminal);
		assert.equal(tui.renderStats.lastLiveRows, 1);
		assert.equal(tui.renderStats.fullClears, 0);
		tui.stop();
	});

	it("does not repeat the header when something else writes to the terminal mid-chat", async () => {
		// The founder's screenshot 3: the header and Needs you printed 2–3 times. Output that bypasses the renderer used
		// to shift every later frame down, leaving a copy of the top behind; anchored frames are painted by position.
		const { terminal, tui, body } = chat(100, 30, ["", "relay 0.6 · header", ""]);
		await settle(terminal);
		terminal.write("Warning: something\n");
		body.lines = ["", "relay 0.6 · header", "", "Needs you", ""];
		tui.requestRender();
		await settle(terminal);
		terminal.write("Warning: other\r\n\r\n");
		body.lines = ["", "relay 0.6 · header", "", "Needs you", "  ✓ PR #9", "  ✓ PR #8", ""];
		tui.requestRender();
		await settle(terminal);
		// Within a moment the whole screen is painted again, over whatever the other writer left.
		await new Promise((resolve) => setTimeout(resolve, TUI.HEAL_DELAY_MS + 100));
		await terminal.flush();
		assert.equal(count(terminal.getViewport(), "Warning: other"), 0);
		const viewport = terminal.getViewport();
		assert.equal(count(terminal.getScrollBuffer(), "relay 0.6 · header"), 1);
		assert.equal(count(viewport, "Needs you"), 1);
		assert.equal(count(viewport, "› describe a task"), 1);
		assert.equal(lastRow(viewport), "app main · idle");
		tui.stop();
	});

	it("leaves the shell prompt on the line under the chat on exit", async () => {
		const { terminal, tui } = chat(80, 24, ["", "relay 0.6 · header"]);
		await settle(terminal);
		tui.stop();
		terminal.write("~/code/app $ ");
		await terminal.flush();
		const viewport = terminal.getViewport();
		assert.equal(lastRow(viewport), "~/code/app $");
		assert.equal(viewport[viewport.length - 2]?.trimEnd(), "app main · idle");
	});
});
