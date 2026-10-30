/**
 * T21 · Plan limit reached, 137 × 40: the plan-limit card (rows 6–21) and its row of keys (rows 36–38). Rows 0–5 (the
 * prompt and the task's steps) and 39 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import { CapCard } from "../../../src/modes/interactive/components/cap-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { t21View } from "./results-views.js";

const g = golden("T21");
/** Decision 11: "bell + phone sent" is "bell sent" until phone push exists. */
const EXCEPTIONS: Record<number, string> = {
	14: "  If you don't answer, Relay simply waits for 21:00. Other tasks keep running on codex. bell sent",
};
const board: TaskBoard = {
	repo: "scriptonia",
	views: [t21View],
	planUsage: [{ provider: "claude", plan: "Claude Max", fiveHourPct: 100, weekPct: 64, resetsAt: at(21, 0) }],
};

function render() {
	const { host, chat, calls } = fakeChat(at(10, 16, 4));
	const card = new CapCard(host, t21View, board);
	chat.push(card);
	return { lines: card.render(137), card, calls };
}

describe("T21 · the plan-limit card", () => {
	beforeAll(truecolorTheme);

	test("rows 6–21 and the keys row are the canvas's, except decision 11's bell", () => {
		const { lines } = render();
		expect(screenDiffs(g, 6, 21, lines.slice(0, 16))).toEqual(EXCEPTIONS);
		expect(screenDiffs(g, 36, 38, lines.slice(-3))).toEqual({});
	});

	test("each coloured run takes its role from the theme", () => {
		const { lines } = render();
		expect(rolesOf(g, 6, 21, lines.slice(0, 16))).toEqual([]);
		expect(rolesOf(g, 36, 38, lines.slice(-3))).toEqual([]);
	});

	test("Y waits, c lets codex finish, x puts /stop in the prompt, e buys nothing", async () => {
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		for (const key of ["Y", "c", "e"]) {
			const one = render();
			expect(one.card.handleKey(key, empty)).toBe(true);
			await Promise.resolve();
			expect(one.calls.verbs).toEqual([]);
			expect(one.calls.editor).toBe("");
		}
		const stop = render();
		stop.card.handleKey("x", empty);
		await Promise.resolve();
		expect(stop.calls.editor).toBe("/stop stream-exports");
	});
});
