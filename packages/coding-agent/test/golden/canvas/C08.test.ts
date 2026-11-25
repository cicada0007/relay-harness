/**
 * C08 · Proven, 140 × 44: each agent's claim and Relay's proof (rows 9–11, spec 1 Nov 2026), the proven card (rows
 * 12–32) and its "What now?" box (rows 33–39). Row 40 (the status line) is the foundations lane's.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ProvenCard } from "../../../src/modes/interactive/components/proven-card.js";
import { aligned, expectRewritten, type Rewrites, rewrittenRows } from "./decision-28.js";
import { at, fakeChat, golden, normalize, plain, rolesOf, truecolorTheme } from "./results-kit.js";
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

/**
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): the card says what was checked, never a level ("✓ Done · tests pass ·
 * ready for your review"); "Not verified" lists only what the checks did not cover, as "Not checked"; the Log row,
 * "The race", "sandboxes removed" and "understanding the task N%" are gone (the log is behind l); each agent's row says
 * "tests pass" or "stopped when codex passed", and the plan shares are said once, in the title.
 */
const DECISION_28: Rewrites = {
	9: "●  codex  said done at 07:02 · 4 files · +74 −2 · Relay's check: ✓ tests pass",
	10: "●  claude  said done at 07:50 · 3 files · +71 · stopped when codex passed before its check",
	11: "● Relay ran the tests itself, on a clean copy (ctrl+o full transcript)",
	12: "╭─✓ Done · tests pass · ready for your review · by codex · 9m 04s · ChatGPT 11% · Claude 9% of 5h",
	20: "│ Not checked   behaviour against your production Redis · traffic above 50 requests/second",
	23: null,
	25: "│ Both tries",
	26: "│  codex     ✓ tests pass   4 files +74 −2   9m 04s   picked   gpt-6.1-sol, as configured",
	27: "│  claude    ✗ stopped      when codex passed · 1 of 7 checks done · branch kept",
	28: null,
	31: "│          relay/upload-limits → main · draft · the test results are in the PR body · CI ⠿ running 1m 12s",
};

const want = () => g.rows.slice(9, 40).map((row, index) => EXCEPTIONS[9 + index] ?? normalize(row));

function render(): string[] {
	const { host, chat } = fakeChat(at(9, 24, 12));
	const card = new ProvenCard(host, c08View, undefined);
	chat.push(card);
	return card.render(140);
}

describe("C08 · the proven card", () => {
	beforeAll(truecolorTheme);

	test("rows 9–39 are the canvas's, except /copy's note, one detail column and decision 28's words", () => {
		const lines = render();
		expectRewritten(
			"C08",
			want(),
			lines.map((line) => normalize(plain(line))),
			9,
			DECISION_28,
		);
	});

	test("each coloured run takes its role from the theme", () => {
		const lines = aligned(render(), 9, 31, DECISION_28);
		expect(rolesOf(g, 9, 39, lines, [34, ...rewrittenRows(DECISION_28)])).toEqual([]);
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

	test("says what was checked, never a level: your CI passed once it has, and your review is the next step (§6)", () => {
		const { host, chat } = fakeChat(at(9, 24, 12));
		const l2 = new ProvenCard(
			host,
			{ ...c08View, proof: { ...c08View.proof!, level: "L2", ci: { state: "passed" } } },
			undefined,
		);
		chat.push(l2);
		const text = l2.render(140).map(plain).join("\n");
		const top =
			l2
				.render(140)
				.map(plain)
				.find((line) => line.includes("╭─")) ?? "";
		expect(top).toContain("✓ Done · tests pass · your CI passed · ready for your review");
		expect(text).not.toMatch(/\bL[123]\b|Proven|Not verified|your approval/u);
		expect(l2.menu()?.choices.map((choice) => choice.label)).toContain("Merge PR #231");
	});

	test("another try passing first reads stopped, never failed (H5, spec 1 Nov 2026)", () => {
		const { host, chat } = fakeChat(at(9, 24, 12));
		const card = new ProvenCard(host, c08View, undefined);
		chat.push(card);
		const text = card.render(140).map(plain).join("\n");
		expect(text).toContain("claude  said done at 07:50 · 3 files · +71 · stopped when codex passed before its check");
		expect(text).toMatch(/claude +✗ stopped +when codex passed/u);
		expect(text).not.toContain("failed when");
		expect(text).not.toMatch(/not verified|race|sandbox|understanding the task/iu);
	});
});
