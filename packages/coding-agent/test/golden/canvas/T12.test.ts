/**
 * T12 · Verifying, 137 × 40: the flat verifying card (rows 22–35): the clean copy of the snapshot and its timings, one
 * row per candidate, and what the leader does now. Rows 0–21 (the prompt and the task's steps) and 36–39 (the prompt
 * and the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { VerifyCard } from "../../../src/modes/interactive/components/verify-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { t12View } from "./results-views.js";

const g = golden("T12");

function render(): string[] {
	const { host, chat } = fakeChat(at(9, 24, 10));
	const card = new VerifyCard(host, t12View, undefined);
	chat.push(card);
	const lines = card.render(137);
	card.dispose();
	return lines;
}

describe("T12 · the verifying card, flat", () => {
	beforeAll(truecolorTheme);

	test("row 6 (both agents' claims, spec 1 Nov 2026) and rows 22–35 are the canvas's", () => {
		const lines = render();
		expect(lines).toHaveLength(15);
		expect(screenDiffs(g, 6, 6, lines.slice(0, 1))).toEqual({});
		expect(screenDiffs(g, 22, 35, lines.slice(1))).toEqual({});
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 6, 6, render().slice(0, 1))).toEqual([]);
		expect(rolesOf(g, 22, 35, render().slice(1))).toEqual([]);
	});
});
