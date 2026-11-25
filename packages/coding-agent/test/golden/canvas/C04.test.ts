/**
 * C04 · Agents racing, chat still open (140×44). The rows this lane draws: the race block in the chat (rows 12–28: the
 * task folded to one line, the started line, then each agent's bar, header, plan step, latest reads and edits, and
 * what it is doing now) and the live line above the prompt (row 38). Rows 30–36 (the question and its answer), 39–41
 * (the composer) and 42 (the status line) are other lanes' (chat, home; the status line is decision 13's T-pages form).
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { ArmBlocks, workedTasks } from "../../../src/modes/interactive/components/arm-blocks.js";
import type { ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
import { RaceBlock, raceBlocksAt } from "../../../src/modes/interactive/components/race-block.js";
import { d28 } from "./decision-28.js";
import { C04_NOW, c04Board, SNAPSHOT } from "./running-fixtures.js";
import { expectGoldenRows, useRelayTheme } from "./running-golden.js";

beforeAll(() => {
	process.env.TZ = "UTC";
	useRelayTheme();
	setMotionMode("full");
});

/** The spinner frame each moving cell shows in the design: codex ⠙, claude ⠴, the task ⠹. */
const TICK = 1;

function host(columns = 140, rows = 44): ChatSurfaceHost {
	return {
		requestRender: () => {},
		columns: () => columns,
		rows: () => rows,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => C04_NOW,
		board: () => c04Board(),
		refreshBoard: async () => c04Board(),
		appendToChat: () => {},
		isLatestInChat: () => true,
		focus: () => {},
		focusEditor: () => {},
		editorText: () => "",
		setEditorText: () => {},
		typeIntoEditor: () => {},
		openUrl: () => {},
		runTaskVerb: async () => {},
		showOverlay: () => ({ hide: () => {}, setHidden: () => {}, isHidden: () => false }) as never,
		showStatus: () => {},
		isStreaming: () => false,
	};
}

describe("C04 · agents racing, chat still open", () => {
	test("the race block in the chat is the design's rows 11–28: the folded task line, the started line, the agents", () => {
		const task = workedTasks(c04Board())[0];
		const block = new RaceBlock({
			task: () => task,
			now: () => C04_NOW,
			tick: () => TICK,
			columns: () => 140,
			rows: () => 44,
			base: () => "main",
			machine: () => "laptop",
			snapshot: () => SNAPSHOT,
		});
		// Decision 28 (TUI craft spec §6, 25 Nov 2026): the plan's rule in its one wording, and the expand key as
		// "<Key> shows details" (never "(ctrl+t to expand)").
		expectGoldenRows("C04", block.render(140), {
			at: 11,
			exceptions: [
				d28(
					12,
					"§6",
					"● Task upload-limits · feature · hard · R1–R4 · a task pauses at 25% of a 5-hour window · Ctrl+T shows details",
				),
				d28(
					13,
					"§6: the agents by name, never a sandbox",
					"● Started 2 agents on this laptop, each in its own copy of main · codex / claude · 09:14",
				),
				d28(15, "§6", "│  codex  gpt-6.1-sol · your ChatGPT plan · 4% of 5h"),
				d28(24, "§6", "│  claude  opus-5.5 · your Claude plan · 5% of 5h"),
				d28(
					22,
					"§2.3: never 'proof'",
					"│ ⠿ Bash pnpm test tests/api  Running tests · 38s · the agent's own run; Relay runs your tests itself at the end",
				),
			],
		});
	});

	test("the live line above the prompt is the design's row 38", () => {
		const blocks = new ArmBlocks(host());
		blocks.setBoard(c04Board());
		const rows = blocks.render(140);
		expect(rows[0]).toBe("");
		// Decision 28 (TUI craft spec §6): the codex plan's share is "ChatGPT", in the short form.
		expectGoldenRows("C04", rows.slice(1), {
			at: 38,
			exceptions: [
				d28(
					38,
					"§6",
					"⠿ Working on upload-limits · 2 agents 4m 12s · Claude 5% · ChatGPT 4% of 5h · esc to interrupt",
				),
			],
		});
	});

	test("the blocks are drawn at 140×44 and not at T08's 137×40", () => {
		expect(raceBlocksAt(140, 44)).toBe(true);
		expect(raceBlocksAt(137, 40)).toBe(false);
	});

	test("ctrl+t unfolds the task line into its steps, and folds it again", () => {
		const added: Array<{ render(width: number): string[] }> = [];
		const blocks = new ArmBlocks(
			{ ...host(), appendToChat: (component) => added.push(component) },
			{ snapshot: () => SNAPSHOT },
		);
		blocks.setBoard({ repo: "scriptonia", views: [] });
		blocks.setBoard(c04Board());
		const keys = { editorFocused: true, editorEmpty: true, streaming: false };
		const rows = () => added[0]!.render(140).map((line) => line.replace(/\x1b\[[0-9;]*m/gu, ""));
		expect(rows()[2]).toMatch(/^● Started/u);
		expect(blocks.handleKey("\x14", keys)).toBe(true);
		expect(rows().slice(2, 5)).toEqual([
			"● Understood    feature · hard · R1–R4                          /why shows details",
			"● Setup         ready · cached",
			"● Route         codex + claude · a task pauses at 25% of a 5-hour window",
		]);
		blocks.handleKey("\x14", keys);
		expect(rows()[2]).toMatch(/^● Started/u);
	});

	test("a race worked when the chat opened goes into the chat when something is said, above it", () => {
		const added: unknown[] = [];
		let text = "while that runs — what does the export worker retry on?";
		const blocks = new ArmBlocks({
			...host(),
			appendToChat: (component) => added.push(component),
			editorText: () => text,
		});
		blocks.setBoard(c04Board());
		expect(added).toHaveLength(0);
		const keys = { editorFocused: true, editorEmpty: false, streaming: false };
		// Enter is never taken: the prompt sends what was said, after the block.
		expect(blocks.handleKey("\r", keys)).toBe(false);
		expect(added).toHaveLength(1);
		blocks.handleKey("\r", keys);
		expect(added).toHaveLength(1);
		// A command typed while Home shows brings nothing in.
		const fresh: unknown[] = [];
		text = "/watch upload-limits";
		const other = new ArmBlocks({
			...host(),
			appendToChat: (component) => fresh.push(component),
			editorText: () => text,
		});
		other.setBoard(c04Board());
		other.handleKey("\r", keys);
		expect(fresh).toHaveLength(0);
	});
});
