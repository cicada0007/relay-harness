/**
 * C07 · Verifying, 140 × 44: the verifying card (rows 22–35) and its live line (row 36). Rows 0–21 (the task line and
 * the agents' folded lines) and 37–40 (the prompt and the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { VerifyCard } from "../../../src/modes/interactive/components/verify-card.js";
import { at, fakeChat, golden, plain, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { c07View } from "./results-views.js";

const g = golden("C07");

function render(): string[] {
	const { host, chat } = fakeChat(at(9, 24, 2));
	const card = new VerifyCard(host, c07View, undefined);
	chat.push(card);
	const lines = card.render(140);
	card.dispose();
	return lines;
}

describe("C07 · the verifying card", () => {
	beforeAll(truecolorTheme);

	test("rows 22–36 are the canvas's", () => {
		const lines = render();
		expect(lines).toHaveLength(15);
		expect(screenDiffs(g, 22, 36, lines)).toEqual({});
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 22, 36, render())).toEqual([]);
	});

	test("the live line counts each candidate's checks: codex 7 of 9 · claude 1 of 7", () => {
		expect(plain(render().at(-1) ?? "")).toContain(
			"Verifying upload-limits 1m 02s · codex 7 of 9 · claude 1 of 7 · codex 11% · Claude 9% of 5h",
		);
	});
});
