/**
 * C06 · An agent needs your answer (nothing blocks), 140 × 44: the question card, against the canvas's rows 25–38.
 * Rows 0–24 (the task line and the agents' blocks) and 39–43 (the prompt and the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { QuestionCard } from "../../../src/modes/interactive/components/question-card.js";
import { at, fakeChat, golden, rolesOf, rowsOf, truecolorTheme } from "./results-kit.js";
import { c06View } from "./results-views.js";

const g = golden("C06");
const FROM = 25;
const TO = 38;
/**
 * Known exceptions, by golden row:
 *   25  decision 11: "bell + phone sent" is "bell sent" until phone push exists.
 *   34  the canvas puts this detail 3 columns further right than choice 3's; one detail column (3 after the longest
 *       label, as P4 and P5 draw it) puts both at choice 3's.
 */
const EXCEPTIONS: Record<number, string> = {
	25: "╭─? Needs your answer · claude · upload-limits · parked 09:21 · bell sent",
	34: "│ ❯ 1. No, use the Redis that's already in the sandbox   recommended · it picks up in ~1 minute",
};

describe("C06 · the question card", () => {
	beforeAll(truecolorTheme);

	test("rows 25–38 are the canvas's, except decision 11's bell and one detail column", () => {
		const { host, chat } = fakeChat(at(9, 22));
		const card = new QuestionCard(host, c06View, undefined);
		chat.push(card);
		const lines = card.render(140);
		expect(lines).toHaveLength(TO - FROM + 1);
		const diffs = rowsOf(g, FROM, TO, lines);
		expect(diffs.map((diff) => diff.row)).toEqual(Object.keys(EXCEPTIONS).map(Number));
		for (const diff of diffs) expect(diff.got).toBe(EXCEPTIONS[diff.row]);
	});

	test("each coloured run takes its role from the theme", () => {
		const { host, chat } = fakeChat(at(9, 22));
		const card = new QuestionCard(host, c06View, undefined);
		chat.push(card);
		expect(rolesOf(g, FROM, TO, card.render(140))).toEqual([]);
	});

	test("the keys: 1–4 choose, enter answers through /answer, esc answers later; the hint is the status line's", async () => {
		const { host, chat, calls } = fakeChat(at(9, 22));
		const card = new QuestionCard(host, c06View, undefined);
		chat.push(card);
		expect(card.menu()?.hint).toBe("↑↓ or 1–4 choose · enter answer · esc answer later");
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		expect(card.handleKey("2", empty)).toBe(true);
		expect(card.handleKey("\r", empty)).toBe(true);
		await Promise.resolve();
		expect(calls.verbs).toEqual(["answer upload-limits 2"]);
		const again = new QuestionCard(host, c06View, undefined);
		chat.push(again);
		expect(again.handleKey("3", empty)).toBe(true);
		again.handleKey("\r", empty);
		expect(calls.editor).toBe("/answer upload-limits ");
	});
});
