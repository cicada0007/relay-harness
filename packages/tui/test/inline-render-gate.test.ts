/**
 * M07 §09's quality gate and R1's check: a scripted chat-shaped session never
 * clears the screen (full-clear count 0), and every steady-state frame
 * rewrites at most LIVE_REGION_MAX_ROWS rows of what was already on screen.
 */
import assert from "node:assert";
import { describe, it } from "node:test";
import { Loader } from "../src/components/loader.js";
import { motionClock, setMotionMode } from "../src/motion.js";
import { type Component, Container, LIVE_REGION_MAX_ROWS, TUI } from "../src/tui.js";
import { VirtualTerminal } from "./virtual-terminal.js";

class Lines implements Component {
	lines: string[] = [];
	render(): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class CountingTerminal extends VirtualTerminal {
	clears = 0;
	scrollbackClears = 0;
	override write(data: string): void {
		this.clears += data.split("\x1b[2J").length - 1;
		this.scrollbackClears += data.split("\x1b[3J").length - 1;
		super.write(data);
	}
}

async function scriptedSession(columns: number, rows: number) {
	const terminal = new CountingTerminal(columns, rows);
	const tui = new TUI(terminal);
	const transcript = new Lines();
	const status = new Container();
	const editor = new Lines();
	const footer = new Lines();
	tui.addChild(transcript);
	tui.addChild(status);
	tui.addChild(editor);
	tui.addChild(footer);
	editor.lines = ["─".repeat(columns), "› ", "─".repeat(columns)];
	footer.lines = ["scriptonia · main · 1 working"];
	transcript.lines = ["relay 0.7 · scriptonia · main", ""];
	tui.start();
	await terminal.waitForRender();
	tui.resetRenderStats();

	const settle = async () => {
		tui.requestRender();
		await terminal.waitForRender();
	};

	// The person types a task.
	for (const ch of "add rate limiting to the upload endpoint") {
		editor.lines = [editor.lines[0]!, `${editor.lines[1]}${ch}`, editor.lines[2]!];
		await settle();
	}
	editor.lines = [editor.lines[0]!, "› ", editor.lines[2]!];
	transcript.lines.push("› add rate limiting to the upload endpoint", "");
	const loader = new Loader(
		tui,
		(s) => s,
		(s) => s,
		"Working 0s",
	);
	status.addChild(loader);
	await settle();

	// The agent streams a long reply, tool rows resolve, the spinner turns.
	for (let i = 0; i < 120; i++) {
		transcript.lines.push(
			`reply line ${i}: ${"text ".repeat(Math.max(1, Math.floor(columns / 12)))}`.slice(0, columns),
		);
		if (i % 7 === 0) transcript.lines.push(`  ⠹ bash npm test (${i})`);
		if (i % 7 === 3) {
			// A tool row above resolves: possibly above the visible window.
			const at = transcript.lines.findIndex((l) => l.includes("⠹ bash"));
			if (at >= 0) transcript.lines[at] = transcript.lines[at]!.replace("⠹", "✓");
		}
		motionClock.advance();
		loader.setMessage(`Working ${i}s · ${(i * 0.3).toFixed(1)}k tok`);
		await settle();
	}
	loader.stop();
	status.clear();
	await settle();
	const steady = tui.renderStats;

	// /new: the transcript is replaced by a short one.
	transcript.lines = ["relay 0.7 · scriptonia · main", ""];
	await settle();
	// An overlay opens and closes.
	const overlay = new Lines();
	overlay.lines = ["┌ pick ┐", "│ one  │", "└──────┘"];
	const handle = tui.showOverlay(overlay, { anchor: "center" });
	await settle();
	handle.hide();
	await settle();
	// A forced redraw (ctrl+l), then resizes in both directions.
	tui.requestRender(true);
	await terminal.waitForRender();
	terminal.resize(columns - 10, rows);
	await terminal.waitForRender();
	terminal.resize(columns - 10, rows - 4);
	await terminal.waitForRender();
	terminal.resize(columns, rows);
	await terminal.waitForRender();

	tui.stop();
	return { terminal, tui, steady };
}

describe("inline rendering quality gate (M07 §09)", () => {
	for (const [columns, rows] of [
		[80, 24],
		[137, 40],
	] as const) {
		it(`clears nothing and keeps the live region small at ${columns}×${rows}`, async () => {
			setMotionMode("full");
			const { terminal, tui, steady } = await scriptedSession(columns, rows);
			assert.strictEqual(terminal.clears, 0, "no CSI 2J in the whole session");
			assert.strictEqual(terminal.scrollbackClears, 0, "no CSI 3J in the whole session");
			assert.strictEqual(tui.fullClears, 0, "the renderer's own full-clear counter stays 0");
			assert.ok(steady.frames > 150, "the session really drew frames");
			assert.ok(
				steady.maxLiveRows <= LIVE_REGION_MAX_ROWS,
				`live region ${steady.maxLiveRows} rows exceeds ${LIVE_REGION_MAX_ROWS}`,
			);
		});
	}

	it("keeps finalized lines in scrollback exactly once", async () => {
		const terminal = new CountingTerminal(60, 10);
		const tui = new TUI(terminal);
		const transcript = new Lines();
		const bottom = new Lines();
		tui.addChild(transcript);
		tui.addChild(bottom);
		bottom.lines = ["› ", "status"];
		tui.start();
		await terminal.waitForRender();
		for (let i = 0; i < 40; i++) {
			transcript.lines.push(`line ${i}`);
			// Something above the window changes now and then; it must not replay history.
			if (i % 10 === 9) transcript.lines[0] = `line 0 (edited ${i})`;
			tui.requestRender();
			await terminal.waitForRender();
		}
		const all = terminal.getScrollBuffer().map((l) => l.trimEnd());
		for (let i = 1; i < 40; i++) {
			assert.strictEqual(all.filter((l) => l === `line ${i}`).length, 1, `line ${i} appears once`);
		}
		assert.strictEqual(terminal.clears, 0);
		tui.stop();
	});

	it("drops sync-output markers when the terminal lacks them", async () => {
		const terminal = new VirtualTerminal(40, 6);
		const writes: string[] = [];
		const original = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			original(data);
		};
		const tui = new TUI(terminal);
		const body = new Lines();
		body.lines = ["a", "b"];
		tui.addChild(body);
		tui.setSyncOutput(false);
		tui.start();
		await terminal.waitForRender();
		body.lines = ["a", "c"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(!writes.join("").includes("\x1b[?2026"), "no mode 2026 markers");
		assert.deepStrictEqual(
			terminal
				.getViewport()
				.slice(0, 2)
				.map((l) => l.trimEnd()),
			["a", "c"],
		);
		tui.stop();
	});
});
