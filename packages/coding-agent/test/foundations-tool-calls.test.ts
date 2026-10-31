/**
 * Foundations §8 (design spec, 1 Nov 2026): reads and searches collapse to one line that names their targets, never
 * a bare count ("Read src/api/upload.ts, src/lib/redis.ts +3"); diffs fold unchanged context as "⋯ N unchanged lines".
 */

import { describe, expect, it } from "vitest";
import { generateDiffString } from "../src/core/tools/edit-diff.js";
import { namedTargets, toolRowOf } from "../src/modes/interactive/components/tool-row.js";

describe("tool calls name their targets (Foundations §8)", () => {
	it("a read of more than two files names the first two, then +N", () => {
		const row = toolRowOf("cat src/api/upload.ts src/lib/redis.ts src/a.ts src/b.ts src/c.ts", "x\n");
		expect(row).toEqual({ verb: "Read", target: "src/api/upload.ts, src/lib/redis.ts +3" });
		expect(row?.target).not.toMatch(/\d+ files/u);
	});

	it("one or two files are named in full with their line counts (C02)", () => {
		expect(toolRowOf("cat src/api/upload.ts", "a\nb\n")).toEqual({
			verb: "Read",
			target: "src/api/upload.ts",
			summary: "2 lines",
		});
	});

	it("a search names the first two files its matches are in, then +N", () => {
		const output = ["a.ts:1:x", "b.ts:2:x", "c.ts:3:x", "d.ts:4:x"].join("\n");
		expect(toolRowOf('rg "x" src', output)?.files).toBe("a.ts, b.ts +2");
		expect(namedTargets(["a", "b"])).toBe("a, b");
	});
});

describe("diffs fold unchanged context (Foundations §8)", () => {
	it("says how many lines it folded", () => {
		const before = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");
		const after = before.replace("line 1\n", "line one\n").replace("line 30", "line thirty");
		const { diff } = generateDiffString(before, after);
		expect(diff).toContain("⋯ 20 unchanged lines");
		expect(diff).not.toMatch(/^\s+\.\.\.$/mu);
	});
});
