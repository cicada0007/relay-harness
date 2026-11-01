/**
 * P4 · Check the proof, merge, 139 × 38: `/merge upload-limits` on a proven task shows the proof once more (rows
 * 10–30) and the choices (rows 31–35). Row 9 (the merge before it) and 36 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { RecapChoices } from "../../../src/modes/interactive/components/away-recap.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { MergeCheckCard } from "../../../src/modes/interactive/components/merge-check-card.js";
import { taskCardsPart } from "../../../src/modes/interactive/components/task-cards.js";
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

	test('P3 → P4: "Read the proof for PR #231" shows this card; nothing is merged', async () => {
		const { host, chat, calls } = fakeChat(at(9, 40));
		const board = { repo: "scriptonia", views: [p4View] };
		host.board = () => board;
		const surface = new ChatSurface();
		surface.attach(host, [taskCardsPart]);
		const choices = new RecapChoices(
			host,
			[{ label: "Read the proof for PR #231", verb: "why", args: "231", kind: "proof" }],
			() => {},
		);
		choices.handleInput("\r");
		await Promise.resolve();
		expect(chat.some((component) => component instanceof MergeCheckCard)).toBe(true);
		expect(calls.verbs).toEqual([]);
		surface.dispose();
	});

	test("P3 → P4 without the cards in the chat: the proof is read with /why", async () => {
		const { host, calls } = fakeChat(at(9, 40));
		const choices = new RecapChoices(
			host,
			[{ label: "Read the proof for PR #231", verb: "why", args: "231", kind: "proof" }],
			() => {},
		);
		choices.handleInput("\r");
		await Promise.resolve();
		expect(calls.verbs).toEqual(["why 231"]);
	});
});
