/**
 * C04 · Agents racing, chat still open (140×44). The rows this lane draws: the race block in the chat (rows 13–28: the
 * started line, then each agent's bar, header, plan step, latest reads and edits, and what it is doing now) and the
 * live line above the prompt (row 38). Rows 12 (the task card's folded line), 30–36 (the question and its answer),
 * 39–41 (the composer) and 42 (the status line) are other lanes' (task-in, home).
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { ArmBlocks, workedTasks } from "../../../src/modes/interactive/components/arm-blocks.js";
import type { ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
import { RaceBlock, raceBlocksAt } from "../../../src/modes/interactive/components/race-block.js";
import { C04_NOW, c04Board } from "./running-fixtures.js";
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
	test("the race block in the chat is the design's rows 13–28", () => {
		const task = workedTasks(c04Board())[0];
		const block = new RaceBlock({
			task: () => task,
			now: () => C04_NOW,
			tick: () => TICK,
			columns: () => 140,
			rows: () => 44,
			base: () => "main",
			machine: () => "laptop",
		});
		expectGoldenRows("C04", block.render(140), { at: 13 });
	});

	test("the live line above the prompt is the design's row 38", () => {
		const blocks = new ArmBlocks(host());
		blocks.setBoard(c04Board());
		const rows = blocks.render(140);
		expect(rows[0]).toBe("");
		expectGoldenRows("C04", rows.slice(1), { at: 38 });
	});

	test("the blocks are drawn at 140×44 and not at T08's 137×40", () => {
		expect(raceBlocksAt(140, 44)).toBe(true);
		expect(raceBlocksAt(137, 40)).toBe(false);
	});
});
