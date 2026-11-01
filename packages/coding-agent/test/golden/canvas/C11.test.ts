/**
 * C11 · the / palette with a task in focus (decision 20, 1 Nov 2026). ON THIS TASK · <name> comes first: the task verbs
 * that do something to it now, each run on it, with its shell form (`relay merge 231`). The rest of the command set
 * follows, so the palette is still the whole set, drawn above the prompt like T18.
 */

import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import {
	CommandPalette,
	c11Items,
	chooseItem,
	commandRef,
	commandSetItems,
	PaletteView,
} from "../../../src/modes/interactive/components/command-palette.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { issue214, pr231 } from "../../fixtures/task-views.js";
import { canvasHost, plainRows } from "./canvas-kit.js";

const BOARD: TaskBoard = { repo: "scriptonia", views: [pr231, issue214] };
const ENTER = "\r";

beforeAll(() => {
	initTheme("relay");
});

describe("C11 · upload-limits in focus", () => {
	test("ON THIS TASK lists what applies to a proven task, run on it, then the rest of the set", () => {
		const items = c11Items({ task: pr231, board: BOARD });
		const onTask = items.filter((item) => item.group === "ON THIS TASK · upload-limits");
		expect(onTask.map((item) => [item.name, item.shell])).toEqual([
			["watch", "relay watch 231"],
			["diff", "relay diff 231"],
			["merge", "relay merge 231"],
			["why", "relay why 231"],
			["log", "relay log upload-limits"],
		]);
		expect(onTask.find((item) => item.name === "merge")?.text).toBe("Merge PR #231 · proven ✓ L2");
		// Nothing missing, nothing twice: the whole set is there.
		expect(items.map((item) => item.name).sort()).toEqual(
			commandSetItems()
				.map((item) => item.name)
				.sort(),
		);
	});

	test("a stopped task offers retry, not merge or stop", () => {
		const names = c11Items({ task: issue214, board: BOARD })
			.filter((item) => item.group.startsWith("ON THIS TASK"))
			.map((item) => item.name);
		expect(names).toContain("retry");
		expect(names).not.toContain("merge");
		expect(names).not.toContain("stop");
	});

	test("draws above the prompt like T18; enter runs a task verb on its task", () => {
		const { host, calls } = canvasHost({ board: BOARD, columns: 140, rows: 44 });
		const surface = new ChatSurface();
		surface.attach(host, []);
		surface.noteTask(pr231.id);
		const ran: string[] = [];
		const palette = new CommandPalette({ host, surface, run: (text) => ran.push(text) }).open();
		expect(palette.view.layout).toBe("c11");
		expect(surface.liveBlocks("above").map((block) => block.id)).toEqual(["palette"]);
		const rows = plainRows(palette.view.render(140, 40));
		expect(rows[0]).toBe("  ON THIS TASK · upload-limits");
		expect(palette.view.render(140, 40)[1]).toContain(theme.bold(theme.fg("success", "/watch")));
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		expect(ran).toEqual(["/watch 231"]);
		expect(surface.liveBlocks("above")).toHaveLength(0);
		expect(calls.editor).toBe("");
	});

	test("answer on a task that asks puts the task in the prompt for the answer", () => {
		const asking = {
			...issue214,
			state: "needs-answer" as const,
			question: { text: "UTC or the viewer's timezone?", choices: [] },
		};
		const answer = c11Items({ task: asking }).find((item) => item.name === "answer")!;
		expect(answer.text).toBe('Answer "UTC or the viewer\'s timezone?"');
		expect(chooseItem(answer)).toEqual({ kind: "edit", text: `/answer ${commandRef(asking)} ` });
	});
});

describe("C11 at 80 columns", () => {
	test("the shell forms go so what each command does keeps its room; nothing is wider than the line", () => {
		const view = new PaletteView(
			() => c11Items({ task: pr231, board: BOARD }),
			"c11",
			() => BOARD,
		);
		const rows = plainRows(view.render(80, 20));
		for (const row of rows) expect(row.length).toBeLessThanOrEqual(80);
		expect(rows.some((row) => row.includes("relay "))).toBe(false);
	});
});
