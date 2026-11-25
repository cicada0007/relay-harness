/** O09 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { expectScreen } from "./first-run-golden.js";
import { o09 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O09", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O09", o09(), {
			// The rule and the status line under the prompt are the chat's own (the home lane's status line), not first run's.
			dropTail: 2,
			// Decision 28 (TUI craft spec §2.3): checked by your tests, never "proven".
			exceptions: [
				{
					row: 6,
					instead:
						"● Try a small task first   ~5 min · ~3% of your Claude 5-hour window · checked by your tests, like every task",
					decision: 28,
				},
			],
		});
	});
});
