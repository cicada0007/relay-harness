import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { packParts } from "../src/ui/footer.js";

const FIELDS = ["claude-opus-5", "23% context", "↑27.5k ↓6.2k", "$0.350", "main", "~/src/relay-harness"] as const;

describe("packParts", () => {
	for (const width of [60, 80, 120, 200]) {
		it(`never exceeds ${width} columns on any line`, () => {
			for (const line of packParts(FIELDS, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});

		it(`keeps every field visible at ${width} columns`, () => {
			// The bug this exists to prevent: an earlier left/right justified
			// layout dropped the branch and cwd whole whenever the two sides
			// collided, which at 80 columns was always. The milestone asks for six
			// fields; six fields must survive.
			const rendered = packParts(FIELDS, width).join(" ");
			for (const field of FIELDS) {
				expect(rendered).toContain(field);
			}
		});
	}

	it("uses a single line when everything fits", () => {
		expect(packParts(FIELDS, 200)).toHaveLength(1);
	});

	it("wraps to more lines as width shrinks, never fewer", () => {
		const wide = packParts(FIELDS, 200).length;
		const narrow = packParts(FIELDS, 80).length;
		const narrower = packParts(FIELDS, 40).length;
		expect(narrow).toBeGreaterThanOrEqual(wide);
		expect(narrower).toBeGreaterThanOrEqual(narrow);
	});

	it("truncates a single field that cannot fit a line of its own", () => {
		const lines = packParts(["/a/very/deeply/nested/path/that/will/never/fit"], 20);
		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0] as string)).toBeLessThanOrEqual(20);
	});

	it("measures fields that already contain ANSI", () => {
		const painted = FIELDS.map((f) => `\u001b[38;5;42m${f}\u001b[39m`);
		for (const line of packParts(painted, 80)) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
		// An upper bound alone does not catch counting escape bytes as columns:
		// that only makes the packer wrap EARLIER, which still satisfies `<=`.
		// Painted fields must pack exactly as plain ones do at the same width.
		expect(packParts(painted, 200)).toHaveLength(packParts(FIELDS, 200).length);
		expect(packParts(painted, 80)).toHaveLength(packParts(FIELDS, 80).length);
	});

	it("returns nothing for no fields", () => {
		expect(packParts([], 80)).toEqual([]);
	});
});
