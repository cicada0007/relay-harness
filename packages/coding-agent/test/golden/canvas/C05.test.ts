/**
 * C05 · Inside one agent (ctrl+o), full screen (decision 12), drawn at 150 columns: the design's rows run 10 past its
 * stated 140. Every row is this lane's: the tabs and header, claude's transcript with its diffs and thinking, the live
 * row, and the status line as drawn (its plan meter is the chat's own, given here as the design's sample).
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { ArmBlocks, workedTasks } from "../../../src/modes/interactive/components/arm-blocks.js";
import { ArmTranscript } from "../../../src/modes/interactive/components/arm-transcript.js";
import { theme } from "../../../src/modes/interactive/theme/theme.js";
import { d28 } from "./decision-28.js";
import { at, c05Board, ID, liveHost, log, meter, RACE_START_LINES, t10Board } from "./running-fixtures.js";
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
		// Decision 28 (TUI craft spec §6, 25 Nov 2026): the plan's share and rule in §6's short forms.
		expectGoldenRows("C05", rows.slice(0, 3), {
			at: 0,
			// §2.3: never a sandbox's letter or "proof": the last tab is Relay's checks.
			exceptions: [
				d28(
					0,
					"§2.3",
					"                                                                                                                 ╭────────╮╭─────────╮ ╭────────╮",
				),
				d28(
					1,
					"§6",
					" claude  opus-5.5, no fallback · your Claude plan · 6m 40s · 7% of 5h · pauses at 25% of 5h                      │⠿ codex ││ ⠿ claude│ │○ checks│",
				),
				d28(
					2,
					"§2.3",
					"                                                                                                                 ╰────────╯╰─────────╯ ╰────────╯",
				),
			],
		});
		// Row 33's removed line on the removed tint: a red that reads red and holds 4.5:1 (theme-display.test.ts).
		expectGoldenRows("C05", rows.slice(4, 41), {
			at: 4,
			// Decision 28 (§6): the expand key as "<Key> shows details".
			exceptions: [d28(19, "§6", "      … 33 more lines · Ctrl+O shows details")],
		});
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
		expect(view.render(150).join("\n")).not.toContain("more lines · Ctrl+O shows details");
	});

	test("ctrl+o in the chat opens on the agent still at work, not the one that said done", () => {
		const overlays: unknown[] = [];
		const host = {
			...liveHost(() => t10Board(), at(7, 20)),
			showOverlay: (component: unknown) => {
				overlays.push(component);
				return { hide: () => {}, setHidden: () => {}, isHidden: () => false };
			},
		} as never;
		const blocks = new ArmBlocks(host);
		blocks.setBoard(t10Board());
		expect(blocks.handleKey("\x0f", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		const view = overlays[0] as ArmTranscript;
		// codex said done and waits for Relay's check; claude still writes the test for R2.
		expect(view.selected()).toBe(1);
	});

	test("round 2b: when the agent at work has written nothing yet, ctrl+o opens on one that has", () => {
		const board = t10Board();
		board.logs = {
			[ID]: log([
				...RACE_START_LINES,
				{ actor: "codex", at: at(3, 0), kind: "edit", path: "src/api/upload.ts", added: 41, removed: 3 },
				{ actor: "codex", at: at(5, 0), kind: "said", claim: "done", change: { files: 4, added: 72, removed: 2 } },
				{ actor: "claude", at: at(6, 0), kind: "plan", index: 3, of: 7, text: "writing the test for R2" },
			]),
		};
		const overlays: unknown[] = [];
		const host = {
			...liveHost(() => board, at(7, 20)),
			showOverlay: (component: unknown) => {
				overlays.push(component);
				return { hide: () => {}, setHidden: () => {}, isHidden: () => false };
			},
		} as never;
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board);
		expect(blocks.handleKey("\x0f", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		const view = overlays[0] as ArmTranscript;
		// claude (tab 1) is still at work but has shown nothing; codex (tab 0) has its edit to show.
		expect(view.selected()).toBe(0);
		expect(view.render(140).join("\n")).toContain("Edit");
	});
});
