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
			exceptions: goldenBlock("O08")
				.map((text, row) => ({ text, row }))
				.filter(({ row }) => row >= 10 && row <= 24)
				.map(({ text, row }) => {
					// The board's rules block is one block with a blank row between groups (design-spec O08); the golden's
					// blank rows after "Never" and "keep 20%" come from sampling it at the QR's 17 px line pitch.
					if (row === 10 || row === 15) return { row, instead: null, decision: "board" as const };
					// Decision 11: no phone until phone push is built: no pairing code, no QR, no phone choice or line.
					if (row === 21 || row === 22) return { row, instead: null, decision: 11 as const };
					return {
						row,
						instead: text.slice(0, 98).replace(" ○ phone · Pro, included in your trial", "").replace(/\s+$/u, ""),
						decision: 11 as const,
					};
				}),
		});
	});
});
