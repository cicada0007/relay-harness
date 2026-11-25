/** O07 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { expectScreen } from "./first-run-golden.js";
import { o07 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O07", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O07", o07(), {
			// D-116 (17 Nov 2026): a task starts one attempt, and the other tries only if it fails.
			exceptions: [
				{
					row: 2,
					instead: "Each task starts with one of them. If it fails Relay's checks, the other tries next.",
					decision: "D-116",
				},
				// Decision 28 (TUI craft spec §2.3): never "proof".
				{
					row: 31,
					instead: "  fix it first, or mark the known failures (every PR that relies on them lists them).",
					decision: 28,
				},
			],
		});
	});
});
