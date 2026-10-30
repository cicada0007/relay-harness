/** O08 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { goldenBlock } from "./canvas-golden.js";
import { expectScreen } from "./first-run-golden.js";
import { o08 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O08", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O08", o08(), {
			// Decision 11: no phone until phone push is built: no pairing code, no QR, no phone choice. The left column stays.
			exceptions: goldenBlock("O08")
				.map((text, row) => ({ text, row }))
				.filter(({ row }) => row >= 10 && row <= 24)
				.map(({ text, row }) => ({
					row,
					instead: (row === 21 ? "" : text.slice(0, 98))
						.replace(" ○ phone · Pro, included in your trial", "")
						.replace(/\s+$/u, ""),
					decision: 11 as const,
				})),
		});
	});
});
