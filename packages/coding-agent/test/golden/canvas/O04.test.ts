/** O04 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { goldenBlock } from "./canvas-golden.js";
import { expectScreen, noSkip } from "./first-run-golden.js";
import { o04 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O04", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O04", o04(), {
			// Decision 9: signing in is required: no s key, and no "Use without an account" row.
			exceptions: [
				{ row: 16, instead: "  c copy link · enter open again", decision: 9 },
				{ row: 19, instead: null, decision: 9 },
				{ row: 20, instead: null, decision: 9 },
				{ row: 21, instead: null, decision: 9 },
				{ row: 30, instead: noSkip(goldenBlock("O04")[30]), decision: 9 },
			],
		});
	});
});
