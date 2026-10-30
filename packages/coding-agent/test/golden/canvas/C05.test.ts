/**
 * C05 · Inside one agent (ctrl+o), full screen (decision 12), drawn at 150 columns: the design's rows run 10 past its
 * stated 140. Every row is this lane's: the tabs and header, claude's transcript with its diffs and thinking, the live
 * row, and the status line as drawn (its plan meter is the chat's own, given here as the design's sample).
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { workedTasks } from "../../../src/modes/interactive/components/arm-blocks.js";
import { ArmTranscript } from "../../../src/modes/interactive/components/arm-transcript.js";
import { theme } from "../../../src/modes/interactive/theme/theme.js";
import { at, c05Board, liveHost, meter } from "./running-fixtures.js";
import { expectGoldenRows, useRelayTheme } from "./running-golden.js";

beforeAll(() => {
	process.env.TZ = "UTC";
	useRelayTheme();
	setMotionMode("full");
});

function transcript(sent: string[] = [], verbs: string[] = []) {
	const board = c05Board();
	const host = {
		...liveHost(() => board, at(6, 40), verbs),
		rows: () => 44,
		columns: () => 150,
		branch: () => "main",
		planMeter: meter(theme.fg("muted", "claude 5h 41% · wk 53%  │  codex 5h 24% · wk 31%")),
	};
	const task = workedTasks(board)[0]!;
	return new ArmTranscript({
		host,
		task: () => task,
		tab: 1,
		tick: () => 0,
		send: async (text) => {
			sent.push(text);
		},
	});
}

describe("C05 · inside one agent", () => {
	test("the tabs, claude's transcript, the live row and the status line are the design's rows", () => {
		const rows = transcript().render(150);
		expect(rows).toHaveLength(44);
		expectGoldenRows("C05", rows.slice(0, 3), { at: 0 });
		// Row 33's removed line: the theme's diff tint (M05, 15% over the terminal's background, held to 4.5:1 contrast)
		// reads as a grey band to the kit, where the canvas draws a saturated red one; its text and signs match.
		expectGoldenRows("C05", rows.slice(4, 41), { at: 4, colourSkipRows: [33] });
		expectGoldenRows("C05", rows.slice(42, 44), { at: 42 });
		// The rules run the view's width (the design's two are 148 and 145 of its 150).
		expect(rows[3]?.includes("─".repeat(140))).toBe(true);
		expect(rows[41]?.includes("─".repeat(140))).toBe(true);
	});

	test("keys go to claude: typed words and enter are sent to it; esc asks before interrupting; ctrl+] then d goes back", () => {
		const sent: string[] = [];
		const verbs: string[] = [];
		const view = transcript(sent, verbs);
		for (const key of "use 60") view.handleInput(key);
		view.handleInput("\r");
		expect(sent).toEqual(["use 60"]);
		view.handleInput("\x1b");
		expect(view.render(150).join("\n")).toContain("? Stop claude?");
		view.handleInput("y");
		expect(verbs).toEqual(["stop upload-limits claude"]);
		view.handleInput("\x1d");
		view.handleInput("d");
		expect(view.isClosed).toBe(true);
	});

	test("ctrl+o unfolds the edits", () => {
		const view = transcript();
		view.handleInput("\x0f");
		expect(view.render(150).join("\n")).not.toContain("more lines (ctrl+o to expand)");
	});
});
