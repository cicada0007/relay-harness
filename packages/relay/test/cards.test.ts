import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ActivityItem } from "../src/state/harness-state.js";
import { initialState, OUTCOME_LINES, type RelayAction } from "../src/state/harness-state.js";
import { readResultText, reduce } from "../src/state/reducers.js";
import { selectTurnActivity } from "../src/state/selectors.js";
import { renderTurnSummary } from "../src/ui/cards/turn-summary.js";
import { PLAIN_PAINT, type ThemePaint } from "../src/ui/theme/paint.js";

const ansi: ThemePaint = { fg: (_color, text) => `\u001b[38;5;42m${text}\u001b[39m` };
/** Includes the ESC byte; a pattern without it leaves a stray escape behind. */
const strip = (line: string): string => line.replace(/\u001b\[[0-9;]*m/gu, "");
const WIDTHS = [60, 80, 120, 200] as const;

const item = (over: Partial<ActivityItem> & Pick<ActivityItem, "id" | "toolName" | "title">): ActivityItem => ({
	state: "ok",
	startedAt: 0,
	...over,
});

const turn = {
	turnIndex: 1,
	items: [
		item({ id: "a", toolName: "read", title: "read src/sync/SyncEngine.ts" }),
		item({ id: "b", toolName: "read", title: "read src/sync/storage.ts" }),
		item({ id: "c", toolName: "read", title: "read src/sync/types.ts" }),
		item({ id: "d", toolName: "edit", title: "edit src/sync/OfflineQueue.ts" }),
		item({ id: "e", toolName: "bash", title: "bash npm test", state: "error", outcome: "1 failing\nAssertionError" }),
	],
};

describe("the turn summary card", () => {
	it("groups reads into a count instead of listing every one", () => {
		const text = renderTurnSummary(turn, PLAIN_PAINT, 80).map(strip).join("\n");
		expect(text).toContain("read 3 files");
		// The third read is folded into "and N more" rather than given a line.
		expect(text).toContain("and 1 more");
		expect(text).not.toContain("src/sync/types.ts");
	});

	it("gives non-read tools a line each", () => {
		const text = renderTurnSummary(turn, PLAIN_PAINT, 80).map(strip).join("\n");
		expect(text).toContain("edit src/sync/OfflineQueue.ts");
		expect(text).toContain("bash npm test");
	});

	it("reports the verdict for the turn", () => {
		const failing = renderTurnSummary(turn, PLAIN_PAINT, 80).map(strip).join("\n");
		expect(failing).toContain("1 failed");
		expect(failing).not.toContain("clean");

		const clean = renderTurnSummary(
			{ turnIndex: 0, items: [item({ id: "a", toolName: "ipython", title: "ipython import json" })] },
			PLAIN_PAINT,
			80,
		)
			.map(strip)
			.join("\n");
		expect(clean).toContain("clean");
	});

	it("shows output for a failure and withholds it for a success", () => {
		// A passing command's output is the part you do not need to read; printing
		// it back is how a summary becomes the firehose it was meant to replace.
		const failing = renderTurnSummary(turn, PLAIN_PAINT, 80).map(strip).join("\n");
		expect(failing).toContain("AssertionError");

		const passing = renderTurnSummary(
			{ turnIndex: 0, items: [item({ id: "a", toolName: "bash", title: "bash npm test", outcome: "12 passed" })] },
			PLAIN_PAINT,
			80,
		)
			.map(strip)
			.join("\n");
		expect(passing).not.toContain("12 passed");
	});

	it("renders nothing at all for a turn that used no tools", () => {
		expect(renderTurnSummary({ turnIndex: 0, items: [] }, PLAIN_PAINT, 80)).toEqual([]);
	});

	for (const width of WIDTHS) {
		it(`fits ${width} columns`, () => {
			for (const line of renderTurnSummary(turn, ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});
	}

	it("fits even when a failure prints very long lines", () => {
		const noisy = {
			turnIndex: 0,
			items: [
				item({
					id: "a",
					toolName: "bash",
					title: "bash npm test",
					state: "error" as const,
					outcome: `${"x".repeat(400)}\n${"y".repeat(400)}`,
				}),
			],
		};
		for (const width of WIDTHS) {
			for (const line of renderTurnSummary(noisy, ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});
});

describe("reading text out of a tool result", () => {
	it("handles the shapes tools actually use", () => {
		expect(readResultText("plain string")).toBe("plain string");
		expect(readResultText({ content: "as content" })).toBe("as content");
		expect(
			readResultText({
				content: [
					{ type: "text", text: "one" },
					{ type: "text", text: "two" },
				],
			}),
		).toBe("one\ntwo");
		expect(readResultText({ output: "as output" })).toBe("as output");
		expect(readResultText({ stdout: "as stdout" })).toBe("as stdout");
	});

	it("yields nothing for a shape it does not recognise, rather than guessing", () => {
		for (const value of [undefined, null, 42, [], {}, { content: [] }, { content: [{ nope: 1 }] }, ""]) {
			expect(readResultText(value)).toBeUndefined();
		}
	});
});

describe("outcome capture", () => {
	const start: RelayAction = { type: "session_start", reason: "startup" };
	const begin = (): ReturnType<typeof reduce> => reduce(initialState(), start, 0);

	it(`keeps only the last ${OUTCOME_LINES} lines, because the tail says what happened`, () => {
		const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
		let state = begin();
		state = reduce(
			state,
			{ type: "tool_execution_start", toolCallId: "t", toolName: "bash", args: {} } as RelayAction,
			1,
		);
		state = reduce(
			state,
			{ type: "tool_execution_end", toolCallId: "t", toolName: "bash", result: lines, isError: true } as RelayAction,
			2,
		);
		const outcome = state.activity[0]?.outcome ?? "";
		expect(outcome.split("\n")).toHaveLength(OUTCOME_LINES);
		expect(outcome).toContain("line 39");
		expect(outcome).not.toContain("line 0\n");
	});

	it("records no outcome when the result carries no text", () => {
		let state = begin();
		state = reduce(
			state,
			{ type: "tool_execution_start", toolCallId: "t", toolName: "bash", args: {} } as RelayAction,
			1,
		);
		state = reduce(
			state,
			{
				type: "tool_execution_end",
				toolCallId: "t",
				toolName: "bash",
				result: { weird: true },
				isError: false,
			} as RelayAction,
			2,
		);
		expect(state.activity[0]?.outcome).toBeUndefined();
	});
});

describe("turn scoping", () => {
	it("a summary covers one turn, not the whole session", () => {
		let state = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
		const tool = (id: string): RelayAction =>
			({
				type: "tool_execution_start",
				toolCallId: id,
				toolName: "read",
				args: { path: `${id}.ts` },
			}) as RelayAction;

		state = reduce(state, { type: "turn_start", turnIndex: 0, timestamp: 1 } as RelayAction, 1);
		state = reduce(state, tool("a"), 2);
		expect(selectTurnActivity(state)).toHaveLength(1);

		state = reduce(state, { type: "turn_start", turnIndex: 1, timestamp: 3 } as RelayAction, 3);
		expect(selectTurnActivity(state)).toHaveLength(0);
		state = reduce(state, tool("b"), 4);
		state = reduce(state, tool("c"), 5);
		const second = selectTurnActivity(state);
		expect(second).toHaveLength(2);
		expect(second.map((i) => i.id)).toEqual(["b", "c"]);
	});
});
