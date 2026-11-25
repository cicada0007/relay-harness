/** O06 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { expectScreen } from "./first-run-golden.js";
import { o06, o06Relay } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O06", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O06", o06(), {
			// D-116 (17 Nov 2026): a task starts one attempt, and the other tries only if it fails; racing is meta.race.
			// Rows 19, 22, 23 and 25 also take decision 28's words (TUI craft spec §6): done / checks failed / try, never
			// proven, proof or attempt; never "task budget", the plan's rule instead.
			exceptions: [
				{
					row: 16,
					instead: "  Each task starts with one of them. If it fails Relay's checks, the other tries next.",
					decision: "D-116",
				},
				{
					row: 19,
					instead:
						"          │                                 ├─ Relay runs your tests on each ─→ ✓ done or ✗ checks failed",
					decision: "D-116",
				},
				{
					row: 22,
					instead:
						'  An agent saying "done" counts for nothing until your tests pass. The first to pass becomes the PR;',
					decision: "D-116",
				},
				{
					row: 23,
					instead:
						"  Trying both at once is a setting (meta.race). Each agent spends its own plan's limits, and a task pauses at 25% of a 5-hour window.",
					decision: "D-116",
				},
				{
					row: 25,
					instead:
						"  Only one agent connected? Relay still works: a second try by the same agent follows if the first fails. Add the other any time: relay agents",
					decision: "D-116",
				},
			],
		});
	});

	it("D-119: claude signed in and Relay's models ready: codex is optional, nothing was asked", () => {
		const relay = (row: number, instead: string | null) => ({ row, instead, decision: "D-119" as const });
		const d116 = (row: number, instead: string) => ({ row, instead, decision: "D-116" as const });
		expectScreen("O06", o06Relay(), {
			exceptions: [
				relay(0, null),
				relay(1, null),
				relay(2, null),
				relay(3, "  Ready to work"),
				relay(4, "  Relay can start on your tasks right away. Nothing to install, nothing to paste."),
				relay(5, ""),
				relay(6, "  Relay's models    ✓ ready   · runs on your Relay credits"),
				relay(7, "  claude   ✓ installed 2.1.3   ✓ signed in · Claude Max  → ready"),
				relay(9, "  Also works with codex, if you use it. Add it any time: relay agents"),
				relay(11, "  ✓ claude · opus-5.5 · Claude Max · answered in 1.2s"),
				relay(12, null),
				relay(13, null),
				relay(16, "  Each task starts with one try. If it fails Relay's checks, a second try follows."),
				d116(
					19,
					"          │                                 ├─ Relay runs your tests on each ─→ ✓ done or ✗ checks failed",
				),
				relay(20, "          └─ claude  works in its own copy ─┘"),
				d116(
					22,
					'  An agent saying "done" counts for nothing until your tests pass. The first to pass becomes the PR;',
				),
				d116(
					23,
					"  Trying both at once is a setting (meta.race). Each agent spends its own plan's limits, and a task pauses at 25% of a 5-hour window.",
				),
				d116(
					25,
					"  Only one agent connected? Relay still works: a second try by the same agent follows if the first fails. Add the other any time: relay agents",
				),
			],
		});
	});
});
