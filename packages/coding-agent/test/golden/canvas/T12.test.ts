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

/** Decision 28 (TUI craft spec §6, 25 Nov 2026): "said done · not verified yet" is "Checking the work…". */
const DECISION_28_CLAIMS: Record<number, string> = {
	6: "· codex said done 07:02 · claude said done 07:50 · Checking the work…",
};
/**
 * Decision 28: "Verifying" is "Checking the work…", the shares are §6's short form, a result says what was checked
 * (never L1/L2/L3), and a try stops when the other passes.
 */
const DECISION_28_CARD: Record<number, string> = {
	23: "upload-limits  ⠿ Checking the work… 1m 12s · task 8m 10s · Claude 13% · ChatGPT 8% of 5h · Relay runs them itself on a clean copy",
	33: "  will show   whether your tests pass · then your CI · then it is ready for your review",
	35: "The first to pass stops the other agent.   w watch checks   ctrl+o full test output   ^D detach   relay log upload-limits",
};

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
		expect(screenDiffs(g, 6, 6, lines.slice(0, 1))).toEqual(DECISION_28_CLAIMS);
		expect(screenDiffs(g, 22, 35, lines.slice(1))).toEqual(DECISION_28_CARD);
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 6, 6, render().slice(0, 1), [6])).toEqual([]);
		expect(rolesOf(g, 22, 35, render().slice(1), Object.keys(DECISION_28_CARD).map(Number))).toEqual([]);
	});
});
