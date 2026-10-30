/**
 * P4 · Check the proof, merge, 139 × 38: `/merge upload-limits` on a proven task shows the proof once more (rows
 * 10–30) and the choices (rows 31–35). Row 9 (the merge before it) and 36 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { MergeCheckCard } from "../../../src/modes/interactive/components/merge-check-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { p4View } from "./results-views.js";

const g = golden("P4");

function render() {
	const { host, chat, calls } = fakeChat(at(9, 40));
	const card = new MergeCheckCard(host, p4View, undefined);
	chat.push(card);
	return { lines: card.render(139), card, calls };
}

describe("P4 · check the proof, merge", () => {
	beforeAll(truecolorTheme);

	test("rows 10–35 are the canvas's", () => {
		const { lines } = render();
		expect(lines).toHaveLength(26);
		expect(screenDiffs(g, 10, 35, lines)).toEqual({});
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 10, 35, render().lines)).toEqual([]);
	});

	test("Fine as is runs the merge verb itself; d opens the full diff; 1 puts the request in the prompt", async () => {
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		expect(render().card.menu()?.hint).toBe("enter choose · d full diff · l command log · esc back");
		const merge = render();
		merge.card.handleKey("2", empty);
		merge.card.handleKey("\r", empty);
		await Promise.resolve();
		expect(merge.calls.verbs).toEqual(["merge upload-limits"]);
		const diff = render();
		diff.card.handleKey("d", empty);
		await Promise.resolve();
		expect(diff.calls.verbs).toEqual(["diff upload-limits"]);
		const ask = render();
		ask.card.handleKey("\r", empty);
		expect(ask.calls.editor).toBe("In PR #231, move it to config/limits.ts (src/middleware/rateLimit.ts line 16)");
	});
});
