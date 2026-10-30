/**
 * C08 · Proven, 140 × 44: the proven card (rows 12–32) and its "What now?" box (rows 33–39). Rows 0–11 (the agents'
 * folded lines) and 40 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ProvenCard } from "../../../src/modes/interactive/components/proven-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { c08View } from "./results-views.js";

const g = golden("C08");
/**
 * Known exceptions, by golden row:
 *   34  the "✓ /copy · copied 21 lines …" note is /copy's (the palette lane's), shown only after /copy.
 *   35  the canvas puts this detail 7 columns further right; one detail column (3 after the longest label, as P4 and P5
 *       draw it) for every menu.
 */
const EXCEPTIONS: Record<number, string> = {
	34: "│ What now?",
	35: "│ ❯ 1. Review the diff here   4 files, about 2 minutes",
};

function render(): string[] {
	const { host, chat } = fakeChat(at(9, 24, 12));
	const card = new ProvenCard(host, c08View, undefined);
	chat.push(card);
	return card.render(140);
}

describe("C08 · the proven card", () => {
	beforeAll(truecolorTheme);

	test("rows 12–39 are the canvas's, except /copy's note and one detail column", () => {
		const lines = render();
		expect(lines).toHaveLength(28);
		expect(screenDiffs(g, 12, 39, lines)).toEqual(EXCEPTIONS);
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 12, 39, render(), [34])).toEqual([]);
	});

	test("keys: enter reviews the diff, l opens the log, merge goes to the prompt; the status line has the hint", async () => {
		const { host, chat, calls } = fakeChat(at(9, 24, 12));
		const card = new ProvenCard(host, c08View, undefined);
		chat.push(card);
		card.render(140);
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		expect(card.menu()?.hint).toBe("↑↓ choose · enter confirm · /copy summary · l log · esc back");
		expect(card.handleKey("l", empty)).toBe(true);
		await Promise.resolve();
		expect(calls.verbs).toEqual(["log upload-limits"]);
		card.handleKey("3", empty);
		card.handleKey("\r", empty);
		expect(calls.editor).toBe("/merge upload-limits");
	});

	test("the board's proof level shows: L2 once CI passed, L3 once approved", () => {
		const { host, chat } = fakeChat(at(9, 24, 12));
		const l2 = new ProvenCard(
			host,
			{ ...c08View, proof: { ...c08View.proof!, level: "L2", ci: { state: "passed" } } },
			undefined,
		);
		chat.push(l2);
		const top = l2.render(140)[0] ?? "";
		expect(top).toContain("Proven L2 of 3");
		expect(top).toContain("L3 is your approval");
		expect(l2.menu()?.choices.map((choice) => choice.label)).toContain("Merge PR #231");
	});
});
