/** O06 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { expectScreen } from "./first-run-golden.js";
import { o06 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O06", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O06", o06(), {
			// D-116 (17 Nov 2026): a task starts one attempt, and the other tries only if it fails; racing is meta.race.
			exceptions: [
				{
					row: 16,
					instead: "  Each task starts with one of them. If it fails Relay's checks, the other tries next.",
					decision: "D-116",
				},
				{
					row: 19,
					instead:
						"          │                                 ├─ Relay runs your tests on each ─→ proven ✓ or proof failed ✗",
					decision: "D-116",
				},
				{
					row: 22,
					instead:
						'  An agent saying "done" counts for nothing until your tests pass. The first proven result becomes the PR;',
					decision: "D-116",
				},
				{
					row: 23,
					instead:
						"  racing both at once is a setting (meta.race). Each agent spends its own plan's limits, never more than your task budget.",
					decision: "D-116",
				},
				{
					row: 25,
					instead:
						"  Only one agent connected? Relay still works: a second attempt of the same agent tries if the first fails. Add the other any time: relay agents",
					decision: "D-116",
				},
			],
		});
	});
});
