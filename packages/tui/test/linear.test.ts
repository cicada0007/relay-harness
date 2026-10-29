/**
 * `--screen-reader` output (M07 §07): append-only, no cursor repositioning.
 */
import assert from "node:assert";
import { describe, it } from "node:test";
import { LinearWriter, pickLiveLine } from "../src/linear.js";
import { type Component, CURSOR_MARKER, TUI } from "../src/tui.js";
import { VirtualTerminal } from "./virtual-terminal.js";

const CURSOR_UP = /\x1b\[\d*A/;

describe("LinearWriter", () => {
	it("prints each finished line once and only rewrites the input line in place", () => {
		const writer = new LinearWriter(1000);
		let out = writer.frame(["you: hi", "relay: hel"], "› ", 80, 0).output;
		assert.strictEqual(out, "\r\x1b[2Kyou: hi\r\n› ");
		out = writer.frame(["you: hi", "relay: hello there"], "› ", 80, 100).output;
		assert.strictEqual(out, "", "the moving last line waits");
		out = writer.frame(["you: hi", "relay: hello there", "second line"], "› ", 80, 200).output;
		assert.strictEqual(out, "\r\x1b[2Krelay: hello there\r\n› ");
		out = writer.frame(["you: hi", "relay: hello there", "second line"], "› a", 80, 300).output;
		assert.strictEqual(out, "\r\x1b[2K› a", "typing rewrites only the input row");
		out = writer.frame(["you: hi", "relay: hello there", "second line"], "› a", 80, 1300).output;
		assert.strictEqual(out, "\r\x1b[2Ksecond line\r\n› a", "the last line prints once it settles");
	});

	it("says a changed line again: its new tail when it grew, whole when it was corrected", () => {
		const writer = new LinearWriter(0);
		writer.frame(["⠹ bash npm test", "x"], "", 80, 0);
		let out = writer.frame(["✓ bash npm test", "x"], "", 80, 1);
		assert.ok(out.output.includes("✓ bash npm test"));
		writer.frame(["a", "the answer is"], "", 80, 2);
		out = writer.frame(["a", "the answer is 42"], "", 80, 3);
		assert.ok(out.output.includes("42") && !out.output.includes("the answer is 42"));
	});

	it("says a corrected line once, without repeating the lines after it", () => {
		const writer = new LinearWriter(0);
		writer.frame(["a", "b", "c", "d"], "", 80, 0);
		const out = writer.frame(["a", "B", "c", "d"], "", 80, 1).output;
		assert.strictEqual(out, "\r\x1b[2KB\r\n");
	});

	it("never moves the cursor up, clears the screen or uses sync markers", () => {
		const writer = new LinearWriter(0);
		const lines: string[] = [];
		let all = "";
		for (let i = 0; i < 50; i++) {
			lines.push(`line ${i}`);
			if (i % 5 === 0) lines[0] = `edited ${i}`;
			all += writer.frame(lines, `› ${i}`, 40, i).output;
		}
		all += writer.finish(lines);
		assert.ok(!CURSOR_UP.test(all));
		assert.ok(!all.includes("\x1b[2J") && !all.includes("\x1b[3J") && !all.includes("\x1b[?2026"));
	});

	it("hears the cursor's line as the live line", () => {
		assert.strictEqual(pickLiveLine(["──", `› hel${CURSOR_MARKER}lo`, "──"], CURSOR_MARKER), "› hello");
		assert.strictEqual(pickLiveLine(["a", "b", ""], CURSOR_MARKER), "b");
	});
});

describe("TUI linear mode", () => {
	class Lines implements Component {
		lines: string[] = [];
		render(): string[] {
			return this.lines;
		}
		invalidate(): void {}
	}

	it("appends the transcript and keeps one input row under it", async () => {
		const terminal = new VirtualTerminal(40, 8);
		const writes: string[] = [];
		const original = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			original(data);
		};
		const tui = new TUI(terminal);
		const transcript = new Lines();
		const dock = new Lines();
		tui.addChild(transcript);
		tui.addChild(dock);
		dock.lines = ["────", `› ${CURSOR_MARKER}`, "status"];
		tui.enterLinear({ scroll: [transcript], dock });
		tui.start();
		for (let i = 0; i < 20; i++) {
			transcript.lines.push(`msg ${i}`);
			tui.requestRender();
			await terminal.waitForRender();
		}
		tui.stop();
		await terminal.flush();
		const frames = writes.join("");
		assert.ok(!CURSOR_UP.test(frames), "no cursor-up anywhere");
		assert.ok(!frames.includes("\x1b[2J"));
		const text = terminal
			.getScrollBuffer()
			.map((l) => l.trimEnd())
			.filter(Boolean);
		for (let i = 0; i < 20; i++) {
			assert.strictEqual(text.filter((l) => l === `msg ${i}`).length, 1, `msg ${i} once`);
		}
	});
});
