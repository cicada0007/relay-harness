/** O08 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, expect, it } from "vitest";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { goldenBlock } from "./canvas-golden.js";
import { expectScreen } from "./first-run-golden.js";
import { o08, o08Relay } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O08", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O08", o08(), { exceptions: designExceptions() });
	});

	it("D-119: on Relay's models the Budget rows say the task's spend limit on the plan, not plan windows", () => {
		const relay: Record<string, string> = {
			Budget: "  Budget    each task stops at $0.50 on Free, with its work kept",
			"keep 20%": "            a task likely to cost more than $1.00 asks first",
			"never buy extra usage": "            paid from your Relay credits · nothing is charged past the limit",
		};
		const exceptions = designExceptions().map((exception) => {
			const text = goldenBlock("O08")[exception.row] ?? "";
			const key = Object.keys(relay).find((each) => text.includes(each));
			return key ? { row: exception.row, instead: relay[key] as string, decision: "D-119" as const } : exception;
		});
		expect(exceptions.filter((each) => each.decision === "D-119")).toHaveLength(3);
		expectScreen("O08", o08Relay(), { exceptions });
	});
});

function designExceptions() {
	return goldenBlock("O08")
		.map((text, row) => ({ text, row }))
		.filter(({ row }) => row >= 10 && row <= 24)
		.map(({ text, row }) => {
			// The board's rules block is one block with a blank row between groups (design-spec O08); the golden's
			// blank rows after "Never" and "keep 20%" come from sampling it at the QR's 17 px line pitch.
			if (row === 10 || row === 15) return { row, instead: null, decision: "board" as const };
			// Decision 11: no phone until phone push is built: no pairing code, no QR, no phone choice or line.
			if (row === 21 || row === 22) return { row, instead: null, decision: 11 as const };
			// Decision 28 (TUI craft spec §6, 25 Nov 2026): the plan's rule and the weekly reserve in their one wording, and
			// a task is done, never proven.
			if (text.includes("when a task is proven"))
				return {
					row,
					instead: "  Tell me   when a task is done, stopped, has a question, or hits a limit",
					decision: 28 as const,
				};
			if (text.includes("a task may use up to"))
				return { row, instead: "  Budget    a task pauses at 25% of a 5-hour window", decision: 28 as const };
			if (text.includes("of each weekly limit for your own work"))
				return { row, instead: "            Relay keeps 20% of each week for you", decision: 28 as const };
			return {
				row,
				instead: text.slice(0, 98).replace(" ○ phone · Pro, included in your trial", "").replace(/\s+$/u, ""),
				decision: 11 as const,
			};
		}) as Array<{ row: number; instead: string | null; decision: 11 | 28 | "board" | "D-119" }>;
}
