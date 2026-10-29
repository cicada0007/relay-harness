import assert from "node:assert";
import { describe, it } from "node:test";
import { applyOutputStyle, foldToAscii, stripColorSgr } from "../src/output-filter.js";
import { visibleWidth } from "../src/utils.js";

describe("stripColorSgr: NO_COLOR removes colour only", () => {
	it("drops foreground and background colours in every form", () => {
		assert.equal(stripColorSgr("\x1b[31mred\x1b[39m"), "red");
		assert.equal(stripColorSgr("\x1b[38;5;196mred\x1b[39m"), "red");
		assert.equal(stripColorSgr("\x1b[38;2;255;0;0mred\x1b[49m"), "red");
		assert.equal(stripColorSgr("\x1b[48;2;20;20;20;38;5;10mx\x1b[0m"), "x\x1b[0m");
		assert.equal(stripColorSgr("\x1b[92;104mx"), "x");
	});

	it("keeps bold, dim, italic, underline, reverse and resets", () => {
		assert.equal(stripColorSgr("\x1b[1;31mbold\x1b[22;39m"), "\x1b[1mbold\x1b[22m");
		assert.equal(stripColorSgr("\x1b[7m needs you \x1b[27m"), "\x1b[7m needs you \x1b[27m");
		assert.equal(stripColorSgr("\x1b[2;3;4mx\x1b[m"), "\x1b[2;3;4mx\x1b[m");
		assert.equal(stripColorSgr("\x1b[0m"), "\x1b[0m");
	});

	it("leaves OSC sequences and cursor moves alone", () => {
		const osc = "\x1b]8;;https://example.com\x07link\x1b]8;;\x07";
		assert.equal(stripColorSgr(osc), osc);
		assert.equal(stripColorSgr("\x1b[2A\x1b[K"), "\x1b[2A\x1b[K");
	});
});

describe("foldToAscii: --ascii", () => {
	it("folds the state marks from M05", () => {
		assert.equal(foldToAscii("✓ proven ✗ stopped ○ queued"), "v proven x stopped o queued");
		assert.equal(foldToAscii("+2 −1"), "+2 -1");
		assert.equal(foldToAscii("claude 34%·52 │ codex 18%·30"), "claude 34%.52 | codex 18%.30");
	});

	it("turns the braille spinner into | / - \\", () => {
		const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"].map(foldToAscii);
		for (const frame of frames) assert.ok(["|", "/", "-", "\\"].includes(frame), frame);
		assert.ok(new Set(frames).size > 1);
	});

	it("folds box drawing to - | +", () => {
		assert.equal(foldToAscii("╭──┬──╮"), "+--+--+");
		assert.equal(foldToAscii("│ a │"), "| a |");
		assert.equal(foldToAscii("════"), "----");
	});

	it("keeps every line the same width, so the renderer's maths holds", () => {
		const line = "⠹ Working 4m 12s · claude 5h 84% ↻21:00 │ ✓ ✗ ○ ◷ ◌ › → ─── “q” … ▪▪▪·▪ ▯▯ ⚠";
		assert.equal(visibleWidth(foldToAscii(line)), visibleWidth(line));
		assert.match(foldToAscii(line), /^[\x20-\x7e]*$/);
	});

	it("leaves other scripts alone", () => {
		assert.equal(foldToAscii("日本語 café"), "日本語 café");
	});
});

describe("applyOutputStyle", () => {
	it("is a no-op in the default style", () => {
		const frame = "\x1b[31m✓\x1b[39m";
		assert.equal(applyOutputStyle(frame, { color: true, ascii: false }), frame);
	});

	it("strips colour and folds together", () => {
		assert.equal(
			applyOutputStyle("\x1b[32m✓\x1b[39m \x1b[7m?\x1b[27m", { color: false, ascii: true }),
			"v \x1b[7m?\x1b[27m",
		);
	});
});
