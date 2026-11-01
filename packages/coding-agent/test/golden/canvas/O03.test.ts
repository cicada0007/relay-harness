/** O03 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { goldenBlock } from "./canvas-golden.js";
import { expectScreen, noSkip } from "./first-run-golden.js";
import { o03 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O03", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O03", o03(), {
			// The installer's rows above (O03.installer.test.ts) and the blank row relay starts under.
			dropHead: 9,
			// Decision 9: signing in is required, so the keys have no "s skip".
			exceptions: [
				{ row: 32, instead: noSkip(goldenBlock("O03")[32]), decision: 9 },
				// K23: one master logo, the install's capsule (O01), on O03's grid of dots.
				...[
					"    ·   ·   ·   ·      ▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄      ·   ·   ·   ·",
					"  ·   ·   ·   ·      ▄▀                   ▀▄  ·   ·   ·   ·",
					"    ·   ·   ·   ·    █                     █    ·   ·   ·   ·",
					"  ·   ·   ·   ·      ▀▄        ▄▄▄        ▄▀  ·   ·   ·   ·",
					"    ·   ·   ·   ·      ▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀      ·   ·   ·   ·",
				].map((instead, index) => ({ row: 12 + index, instead, decision: "K23" as const })),
			],
		});
	});
});
