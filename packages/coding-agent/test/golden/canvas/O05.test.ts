/** O05 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { expectScreen } from "./first-run-golden.js";
import { o05, o05Relay } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O05", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O05", o05(), {});
	});

	it("D-119: with Relay's models ready and neither CLI here, asks for nothing and goes on", () => {
		const relay = (row: number, instead: string | null) => ({ row, instead, decision: "D-119" as const });
		expectScreen("O05", o05Relay(), {
			exceptions: [
				relay(4, "  Ready to work"),
				relay(5, "  Relay can start on your tasks right away. Nothing to install, nothing to paste."),
				relay(7, "  Relay's models    ✓ ready   · runs on your Relay credits"),
				relay(8, ""),
				relay(9, "  Also works with claude and codex, if you use them. Add them any time: relay agents"),
				relay(10, ""),
				relay(11, "  How a task runs"),
				relay(
					12,
					"  Relay picks the right model for each task by itself. If a first attempt fails Relay's checks, another tries next.",
				),
				relay(
					13,
					'  An agent saying "done" counts for nothing until your tests pass. Each task stops at its spend limit, with its work kept.',
				),
				relay(14, ""),
				relay(
					15,
					"  ✓ Sign in   ✓ Connect agents   ● Pick a repo   ○ First task        step 2 of 4 done · next: pick a repo · about 1 min",
				),
				// No question, no install, no vendor's sign-in: the rest of the design's step is not drawn.
				...Array.from({ length: 15 }, (_, index) => relay(16 + index, null)),
			],
		});
	});
});
