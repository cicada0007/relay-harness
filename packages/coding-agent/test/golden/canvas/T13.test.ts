/**
 * T13 · Proven, 137 × 40: the flat proven card (rows 6–24) and its row of keys (rows 36–38). Rows 0–5 (the prompt and
 * the task's steps) and 39 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ProvenCard } from "../../../src/modes/interactive/components/proven-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { t13View } from "./results-views.js";

const g = golden("T13");
/** Decision 11: "bell + phone sent" is "bell sent" until phone push exists. */
const EXCEPTIONS: Record<number, string> = {
	24: "  PR #231  relay/upload-limits → main  ·  4 files  +74 −2  ·  sandboxes removed · every command in relay log 231 · bell sent",
};

function render(): { lines: string[]; card: ProvenCard; calls: ReturnType<typeof fakeChat>["calls"] } {
	const { host, chat, calls } = fakeChat(at(9, 24));
	const card = new ProvenCard(host, t13View, undefined);
	chat.push(card);
	return { lines: card.render(137), card, calls };
}

describe("T13 · the proven card, flat", () => {
	beforeAll(truecolorTheme);

	test("rows 6–24 and the keys row are the canvas's, except decision 11's bell", () => {
		const { lines } = render();
		const card = lines.slice(0, 19);
		expect(screenDiffs(g, 6, 24, card)).toEqual(EXCEPTIONS);
		expect(screenDiffs(g, 36, 38, lines.slice(-3))).toEqual({});
	});

	test("each coloured run takes its role from the theme", () => {
		const { lines } = render();
		expect(rolesOf(g, 6, 24, lines.slice(0, 19), [24])).toEqual([]);
		expect(rolesOf(g, 36, 38, lines.slice(-3))).toEqual([]);
	});

	test("o opens the PR, d reviews the diff, m puts the merge in the prompt", async () => {
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		const first = render();
		expect(first.card.handleKey("o", empty)).toBe(true);
		await Promise.resolve();
		expect(first.calls.opened).toEqual(["https://github.com/scriptonia/scriptonia/pull/231"]);
		const second = render();
		second.card.handleKey("d", empty);
		await Promise.resolve();
		expect(second.calls.verbs).toEqual(["diff 231"]);
		const third = render();
		third.card.handleKey("m", empty);
		await Promise.resolve();
		expect(third.calls.editor).toBe("/merge 231");
		// Enter has no default here: it stays the prompt's.
		expect(render().card.handleKey("\r", empty)).toBe(false);
	});
});
