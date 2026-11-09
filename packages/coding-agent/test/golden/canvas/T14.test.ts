// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the sample diff quotes TypeScript template literals as text.
/**
 * T14 · Reviewing the diff here (d), full screen (decision 12), drawn at its stated 137 columns, every row: the header,
 * the file column (files, what it proves and via which test, scope, what was not verified, the review note with its
 * line), the file's lines with unchanged runs folded, the selected change on the selected tint with its changed words
 * tinted, the gap to the next hunk, the comment being written under its hunk, the keys and the status line.
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { DiffReviewOverlay } from "../../../src/modes/interactive/components/diff-review-overlay.js";
import type { OverlayPorts } from "../../../src/modes/interactive/components/overlay-ports.js";
import { theme } from "../../../src/modes/interactive/theme/theme.js";
import { plain } from "./canvas-golden.js";
import { CODEX, ID, liveHost, meter, REQUIREMENTS, view } from "./running-fixtures.js";
import { expectGoldenRows, golden, useRelayTheme } from "./running-golden.js";

beforeAll(() => {
	process.env.TZ = "UTC";
	useRelayTheme();
	setMotionMode("full");
});

/** src/middleware/rateLimit.ts as codex changed it: hunk 1 (lines 1–20) and hunk 2 at line 39. */
const RATE_LIMIT = [
	"diff --git a/src/middleware/rateLimit.ts b/src/middleware/rateLimit.ts",
	"--- a/src/middleware/rateLimit.ts",
	"+++ b/src/middleware/rateLimit.ts",
	"@@ -1,16 +1,20 @@",
	" import { redis } from '../lib/redis'",
	" import { tooMany } from '../lib/ratelimit'",
	...Array.from({ length: 9 }, (_, index) => ` // unchanged ${index + 3}`),
	" export function rateLimit(opts: Opts) {",
	"   return async (req, res, next) => {",
	"-    const id = req.user.id",
	"+    const id = req.session?.userId ?? `ip:${req.ip}`",
	"+    const n  = await redis.incr(`rl:${id}`)",
	"+    if (n === 1) await redis.expire(`rl:${id}`, 60)",
	"+    if (n > opts.max) return tooMany(res, `rl:${id}`)",
	"+    next()",
	"   }",
	" }",
	"@@ -35,2 +39,21 @@",
	" ",
	...Array.from({ length: 19 }, (_, index) => `+// added ${index}`),
	" export {}",
].join("\n");

/** A new or changed file with only added and removed lines. */
function simple(path: string, added: number, removed: number): string {
	return [
		`diff --git a/${path} b/${path}`,
		`--- a/${path}`,
		`+++ b/${path}`,
		`@@ -1,${removed} +1,${added} @@`,
		...Array.from({ length: removed }, (_, index) => `-old ${index}`),
		...Array.from({ length: added }, (_, index) => `+new ${index}`),
	].join("\n");
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function review() {
	const proven = view([{ ...CODEX }], {
		state: "proven",
		requirements: REQUIREMENTS,
		proof: {
			level: "L1",
			by: "codex",
			checks: REQUIREMENTS.map((requirement) => ({
				name: requirement.id,
				kind: "requirement" as const,
				passed: true,
				requirement: requirement.id,
				test: "tests/api/upload.limit.test.ts",
			})),
			notVerified: ["production Redis", "your CI"],
			testsTouched: 0,
			scope: { files: 4, added: 74, removed: 2, allInPlan: true, newPackages: 0 },
			review: { by: "opus-5.5", quote: "60 could be a constant", line: 16 },
		},
		pullRequest: { number: 231, url: "https://github.com/x/y/pull/231" },
	});
	const needs = view([], { id: "t230", name: "export-tz", state: "needs-answer" });
	const board = { repo: "scriptonia", views: [proven, needs] };
	const sent: string[] = [];
	const host = {
		...liveHost(() => board, Date.UTC(2026, 9, 25, 10), []),
		columns: () => 137,
		branch: () => "main",
		planMeter: meter(theme.fg("muted", "claude 5h 43% · wk 55%  │  codex 5h 29% · wk 33%")),
	};
	const patch = [
		RATE_LIMIT,
		simple("src/lib/ratelimit.ts", 36, 0),
		simple("src/api/upload.ts", 3, 1),
		simple("tests/api/upload.limit.test.ts", 11, 0),
	].join("\n");
	const ports = {
		board: () => board,
		refreshBoard: async () => board,
		diff: async () => ({ branch: "relay/upload-limits", base: "main", files: [], patch }),
		send: async (_view: unknown, text: string, where: { file: string; line: number }) => {
			sent.push(`${where.file}:${where.line} ${text}`);
			return { route: "follow-up", said: "Queued a follow-up on relay/upload-limits." };
		},
	} as unknown as OverlayPorts;
	const overlay = new DiffReviewOverlay({ host, ports, taskId: ID, openLog: () => {} });
	overlay.open(true);
	await flush();
	return { overlay, sent };
}

describe("T14 · reviewing the diff here", () => {
	test("every row is the design's: a comment being written on line 16, under its hunk", async () => {
		const { overlay } = await review();
		// It opens on the first change (line 14); j moves to 16, c comments on it.
		for (const key of "jjjc") overlay.handleInput(key);
		for (const key of "move 60 into config/limits.ts") overlay.handleInput(key);
		const rows = overlay.render(137);
		expect(rows).toHaveLength(40);
		// Row 20 is drawn 140 columns wide on the canvas's 137-column terminal (indented 7), so it cannot be drawn as is:
		// here it starts under "you on 16" so all of it shows. Its words are the design's; every other row is exact.
		expectGoldenRows("T14", rows.slice(0, 20), { at: 0 });
		expectGoldenRows("T14", rows.slice(21, 39), { at: 21 });
		expect(plain(rows[39]!)).toMatch(/codex 5h 29% · wk 33%$/u);
		const design = golden("T14").rows[20]!.trim();
		expect(plain(rows[20]!).trim()).toBe(design);
		expect(plain(rows[20]!).indexOf("enter")).toBe(40);
	});

	test("z unfolds the unchanged lines and folds them again; enter sends the comment as a follow-up", async () => {
		const { overlay, sent } = await review();
		const text = () => overlay.render(137).join("\n");
		expect(text()).toContain("⋯ 9 unchanged lines");
		overlay.handleInput("z");
		expect(text()).not.toContain("⋯ 9 unchanged lines");
		expect(text()).toContain("// unchanged 7");
		overlay.handleInput("z");
		expect(text()).toContain("⋯ 9 unchanged lines");
		for (const key of "jjjc") overlay.handleInput(key);
		for (const key of "move 60 into config/limits.ts") overlay.handleInput(key);
		overlay.handleInput("\r");
		await flush();
		expect(sent).toEqual(["src/middleware/rateLimit.ts:16 move 60 into config/limits.ts"]);
	});
});
