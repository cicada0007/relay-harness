/**
 * C07 · Verifying, 140 × 44: each agent's "said done" claim (rows 20–21, spec 1 Nov 2026), the verifying card (rows
 * 22–35) and its live line (row 36). Rows 17–19 (the task line, the start, the answered question) are the race block's
 * and the question's; 37–40 (the prompt and the status line) are the foundations lane's.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { VerifyCard } from "../../../src/modes/interactive/components/verify-card.js";
import { at, fakeChat, golden, plain, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { c07View } from "./results-views.js";

const g = golden("C07");

/**
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): "said done · not verified yet" and "Verifying" are "Checking the
 * work…" everywhere; Relay "runs your tests itself", never "the proof"; a try stops when the other "passes", never
 * "is proven"; and the plan shares are said in §6's short form ("ChatGPT 11% · Claude 9% of 5h").
 */
const DECISION_28: Record<number, string> = {
	20: "●  codex  said done at 07:02 · 4 files · +74 −2 · Checking the work…",
	21: "●  claude  said done at 07:50 · 3 files · +71 · Checking the work…",
	22: "╭─Checking the work… · Relay runs your tests itself, not the agent · clean copy of each final commit",
	33: "│      Running tests › limits anonymous uploads by IP · 3s                Stops as soon as codex passes.",
	36: "⠿ Checking the work… · upload-limits · 1m 02s · codex 7 of 9 · claude 1 of 7 · ChatGPT 11% · Claude 9% of 5h · esc to interrupt · ctrl+o fu…",
};
const REWRITTEN = Object.keys(DECISION_28).map(Number);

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

	test("rows 20–36 are the canvas's, except decision 28's words", () => {
		const lines = render();
		expect(lines).toHaveLength(17);
		expect(screenDiffs(g, 20, 36, lines)).toEqual(DECISION_28);
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 20, 36, render(), REWRITTEN)).toEqual([]);
	});

	test("a candidate behind the leader lists what is still to come, and counts it: claude 1 of 7", () => {
		const { host, chat } = fakeChat(at(9, 24, 2));
		const claude = c07View.arms[1]!;
		const view = {
			...c07View,
			arms: [c07View.arms[0]!, { ...claude, checks: claude.checks!.slice(0, 2) }],
		};
		const card = new VerifyCard(host, view, undefined);
		chat.push(card);
		const lines = card.render(140).map(plain);
		card.dispose();
		expect(lines.join("\n")).toEqual(render().map(plain).join("\n"));
	});

	test("a requirement check named only by its id still shows its words and its grid cell", () => {
		const { host, chat } = fakeChat(at(9, 24, 2));
		const codex = c07View.arms[0]!;
		const view = {
			...c07View,
			arms: [
				{
					...codex,
					checks: codex.checks!.map((check) => {
						const { requirement: _drop, ...rest } = check;
						return rest;
					}),
				},
				c07View.arms[1]!,
			],
		};
		const card = new VerifyCard(host, view, undefined);
		chat.push(card);
		const lines = card.render(140).map(plain);
		card.dispose();
		expect(lines.join("\n")).toEqual(render().map(plain).join("\n"));
	});

	test("the live line counts each candidate's checks: codex 7 of 9 · claude 1 of 7", () => {
		expect(plain(render().at(-1) ?? "")).toContain(
			"Checking the work… · upload-limits · 1m 02s · codex 7 of 9 · claude 1 of 7 · ChatGPT 11% · Claude 9% of 5h",
		);
	});
});
