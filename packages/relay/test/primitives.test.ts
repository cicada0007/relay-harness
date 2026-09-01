import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { card } from "../src/ui/primitives/card.js";
import { eyebrow } from "../src/ui/primitives/eyebrow.js";
import { HEX_GLYPH, type HexState, hex } from "../src/ui/primitives/hex.js";
import type { ThemePaint } from "../src/ui/theme/paint.js";

/** Renders plain text, so assertions can read the actual characters. */
const plain: ThemePaint = { fg: (_color, text) => text };

/**
 * Wraps every painted span in real SGR codes. Every width assertion is run
 * against this too: a card whose maths uses `.length` instead of `visibleWidth`
 * passes with `plain` and fails here, which is the bug worth catching.
 */
const ansi: ThemePaint = { fg: (_color, text) => `\u001b[38;5;42m${text}\u001b[39m` };

/** The four widths the milestone names. */
const WIDTHS = [60, 80, 120, 200] as const;

describe("card", () => {
	for (const theme of [
		{ name: "plain", paint: plain },
		{ name: "ansi", paint: ansi },
	]) {
		describe(theme.name, () => {
			for (const width of WIDTHS) {
				it(`renders every line exactly ${width} columns`, () => {
					const lines = card({
						title: "Task #0142",
						right: "budget 60:00 · scope locked",
						body: ["Add offline queue + retry to the sync engine.", "", "memory: 3 prior sessions loaded"],
						theme: theme.paint,
						width,
					});
					expect(lines).toHaveLength(5);
					for (const line of lines) {
						expect(visibleWidth(line)).toBe(width);
					}
				});

				it(`keeps the frame intact at ${width}`, () => {
					const lines = card({ title: "T", right: "R", body: ["b"], theme: plain, width });
					const [top, body, bottom] = lines as [string, string, string];
					expect(top.startsWith("┌")).toBe(true);
					expect(top.endsWith("┐")).toBe(true);
					expect(body.startsWith("│")).toBe(true);
					expect(body.endsWith("│")).toBe(true);
					expect(bottom).toBe(`└${"─".repeat(width - 2)}┘`);
					// No interior newline may sneak in: each entry is one line.
					for (const line of lines) expect(line).not.toContain("\n");
				});
			}
		});
	}

	it("truncates a long title instead of wrapping it", () => {
		const title = "T".repeat(400);
		const lines = card({ title, body: ["x"], theme: plain, width: 60 });
		expect(lines).toHaveLength(3);
		expect(visibleWidth(lines[0] as string)).toBe(60);
		expect(lines[0]).not.toContain("\n");
	});

	it("truncates a long body line instead of wrapping it", () => {
		const lines = card({ title: "t", body: ["B".repeat(500)], theme: plain, width: 80 });
		expect(lines).toHaveLength(3);
		expect(visibleWidth(lines[1] as string)).toBe(80);
	});

	it("drops the right label before shortening the title", () => {
		// The title fits with room to spare; the label cannot fit at all.
		const lines = card({ title: "keep me whole", right: "R".repeat(300), theme: plain, body: [], width: 60 });
		expect(lines[0]).toContain("keep me whole");
		expect(visibleWidth(lines[0] as string)).toBe(60);
	});

	it("always leaves at least one rule segment in the header", () => {
		for (const width of WIDTHS) {
			const lines = card({ title: "A".repeat(width), right: "B".repeat(width), theme: plain, body: [], width });
			expect(lines[0]).toContain("─");
			expect(visibleWidth(lines[0] as string)).toBe(width);
		}
	});

	it("survives widths below the intended range without breaking the frame", () => {
		// Not a supported size, but it must not throw or emit a negative repeat.
		for (const width of [0, 1, 2, 3, 4, 5]) {
			const lines = card({ title: "x", right: "y", body: ["z"], theme: plain, width });
			for (const line of lines) expect(visibleWidth(line)).toBe(Math.max(4, width));
		}
	});

	it("measures a title and label that already contain ANSI", () => {
		// The mockup puts a coloured hex bullet inside the card head ("⬢ Approval
		// needed"), so callers pass pre-painted titles. Measuring those with
		// .length instead of visibleWidth counts every escape byte as a column and
		// silently shortens the rule. Mutation-tested: this is the case that fails.
		for (const width of WIDTHS) {
			const lines = card({
				title: `${hex("warn", ansi)} Approval needed`,
				right: ansi.fg("dim", "gate 4/5 · blocking"),
				body: [`${hex("live", ansi)} builder`, ansi.fg("dim", "tester in parallel")],
				theme: ansi,
				width,
			});
			for (const line of lines) expect(visibleWidth(line)).toBe(width);
		}
	});

	it("renders a card with no body as just the two rules", () => {
		const lines = card({ title: "empty", body: [], theme: plain, width: 80 });
		expect(lines).toHaveLength(2);
		expect(visibleWidth(lines[0] as string)).toBe(80);
		expect(visibleWidth(lines[1] as string)).toBe(80);
	});
});

describe("hex", () => {
	const states: HexState[] = ["idle", "live", "err", "warn"];

	it("emits the glyph for every state", () => {
		for (const state of states) {
			expect(hex(state, plain)).toBe(HEX_GLYPH);
		}
	});

	it("occupies a predictable single cell", () => {
		for (const state of states) {
			expect(visibleWidth(hex(state, plain))).toBe(visibleWidth(HEX_GLYPH));
		}
	});

	it("maps each state to a distinct theme colour", () => {
		const seen = states.map((state) => hex(state, { fg: (color) => color }));
		expect(new Set(seen).size).toBe(states.length);
		expect(seen).toEqual(["dim", "accent", "error", "warning"]);
	});
});

describe("eyebrow", () => {
	for (const width of WIDTHS) {
		it(`never exceeds ${width} columns`, () => {
			const lines = eyebrow("verification gate", plain, width);
			expect(lines).toHaveLength(1);
			expect(visibleWidth(lines[0] as string)).toBeLessThanOrEqual(width);
		});
	}

	it("uppercases and letterspaces", () => {
		expect(eyebrow("contract", plain, 80)[0]).toBe("C O N T R A C T");
	});

	it("keeps word boundaries wider than letter gaps", () => {
		expect(eyebrow("repo map", plain, 80)[0]).toBe("R E P O   M A P");
	});

	it("truncates rather than wrapping when the label is too long", () => {
		const lines = eyebrow("a very long section label indeed", plain, 20);
		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0] as string)).toBeLessThanOrEqual(20);
	});
});
