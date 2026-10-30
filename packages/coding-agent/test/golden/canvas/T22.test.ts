/**
 * T22 · Main is red, 137 × 40: the snapshot's per-command results and the main-is-red card (rows 3–20), and its row of
 * keys (rows 36–38). Rows 0–2 (the prompt and the Understood step) and 39 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { RedMainCard } from "../../../src/modes/interactive/components/red-main-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { t22View } from "./results-views.js";

const g = golden("T22");
/**
 * Known exceptions, by golden row:
 *   12  the canvas puts this error one column left of the two under it; Relay lines all three up.
 *   20  decision 11: "bell + phone sent" is "bell sent" until phone push exists.
 */
const EXCEPTIONS: Record<number, string> = {
	12: "  tests/auth.spec.ts › refreshes an expired session          TypeError: cookies() is not a function",
	20: `  ? needs your answer: "Allow these 3 for scriptonia and continue?"  bell sent · your other tasks keep running`,
};

function render() {
	const { host, chat, calls } = fakeChat(at(11, 4));
	const card = new RedMainCard(host, t22View, undefined);
	chat.push(card);
	return { lines: card.render(137), card, calls };
}

describe("T22 · main is red", () => {
	beforeAll(truecolorTheme);

	test("rows 3–20 and the keys row are the canvas's, except one spacing and decision 11's bell", () => {
		const { lines } = render();
		expect(screenDiffs(g, 3, 20, lines.slice(0, 18))).toEqual(EXCEPTIONS);
		expect(screenDiffs(g, 36, 38, lines.slice(-3))).toEqual({});
	});

	test("each coloured run takes its role from the theme", () => {
		const { lines } = render();
		expect(rolesOf(g, 3, 20, lines.slice(0, 18), [12])).toEqual([]);
		expect(rolesOf(g, 36, 38, lines.slice(-3))).toEqual([]);
	});

	test("y allows them through the snapshot verb, then retries", async () => {
		const { card, calls } = render();
		card.handleKey("y", { editorFocused: true, editorEmpty: true, streaming: false });
		await Promise.resolve();
		await Promise.resolve();
		expect(calls.verbs).toEqual(["snapshot --allow-failing", "retry export-dates"]);
	});
});
