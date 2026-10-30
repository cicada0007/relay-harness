/**
 * T14 · Reviewing the diff here (d), full screen (decision 12), drawn at its stated 137 columns. Checked here: the header (row 0), the keys (row 37) and the status line as drawn (row 39). The file
 * column and hunk rows are the review's own (C-f's renderer); see the PR's per-screen notes for what still differs.
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, test } from "vitest";
import { DiffReviewOverlay } from "../../../src/modes/interactive/components/diff-review-overlay.js";
import type { OverlayPorts } from "../../../src/modes/interactive/components/overlay-ports.js";
import { theme } from "../../../src/modes/interactive/theme/theme.js";
import { CODEX, ID, liveHost, meter, view } from "./running-fixtures.js";
import { expectGoldenRows, useRelayTheme } from "./running-golden.js";

beforeAll(() => {
	process.env.TZ = "UTC";
	useRelayTheme();
	setMotionMode("full");
});

/** A unified diff with each file's lines added and removed. */
function patchOf(files: Array<{ path: string; added: number; removed: number }>): string {
	return files
		.map((file) =>
			[
				`diff --git a/${file.path} b/${file.path}`,
				`--- a/${file.path}`,
				`+++ b/${file.path}`,
				`@@ -1,${file.removed} +1,${file.added} @@`,
				...Array.from({ length: file.removed }, (_, index) => `-old ${index}`),
				...Array.from({ length: file.added }, (_, index) => `+new ${index}`),
			].join("\n"),
		)
		.join("\n");
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("T14 · reviewing the diff here", () => {
	test("the header, the keys and the status line are the design's rows 0, 37 and 39", async () => {
		const proven = view([{ ...CODEX }], {
			state: "proven",
			requirements: ["R1", "R2", "R3", "R4"].map((id) => ({ id, text: id })),
			proof: { level: "L1", by: "codex", checks: [], notVerified: [] },
			pullRequest: { number: 231, url: "https://github.com/x/y/pull/231" },
		});
		const needs = view([], { id: "t230", name: "export-tz", state: "needs-answer" });
		const board = { repo: "scriptonia", views: [proven, needs] };
		const host = {
			...liveHost(() => board, Date.UTC(2026, 9, 25, 10), []),
			columns: () => 137,
			branch: () => "main",
			planMeter: meter(theme.fg("muted", "claude 5h 43% · wk 55%  │  codex 5h 29% · wk 33%")),
		};
		const files = [
			{ path: "src/middleware/rateLimit.ts", added: 24, removed: 1 },
			{ path: "src/lib/ratelimit.ts", added: 36, removed: 0 },
			{ path: "src/api/upload.ts", added: 3, removed: 1 },
			{ path: "tests/api/upload.limit.test.ts", added: 11, removed: 0 },
		];
		const ports = {
			board: () => board,
			refreshBoard: async () => board,
			diff: async () => ({ branch: "relay/upload-limits", base: "main", files, patch: patchOf(files) }),
		} as unknown as OverlayPorts;
		const review = new DiffReviewOverlay({ host, ports, taskId: ID, openLog: () => {} });
		review.open(true);
		await flush();
		const rows = review.render(137);
		expectGoldenRows("T14", rows.slice(0, 1), { at: 0 });
		expectGoldenRows("T14", rows.slice(37, 38), { at: 37 });
		expectGoldenRows("T14", rows.slice(39, 40), { at: 39 });
	});
});
