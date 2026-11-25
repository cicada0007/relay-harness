/**
 * T13 · Proven, 137 × 40: the flat proven card (rows 6–24) and its row of keys (rows 36–38). Rows 0–5 (the prompt and
 * the task's steps) and 39 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { ProvenCard } from "../../../src/modes/interactive/components/proven-card.js";
import { aligned, expectRewritten, type Rewrites, rewrittenRows } from "./decision-28.js";
import { at, fakeChat, golden, normalize, plain, rolesOf, truecolorTheme } from "./results-kit.js";
import { t13View } from "./results-views.js";

const g = golden("T13");
/**
 * Decision 28 (TUI craft spec §6, 25 Nov 2026): the head says what was checked, "✓ Done · tests pass · ready for your
 * review", never "Proven L1"; "not verified" (with "your CI hasn't run yet (L2)" and "your approval (L3)") becomes
 * "not checked" with only what the checks did not cover; one agent's row is not drawn (it repeats the head); the PR row
 * loses "sandboxes removed · every command in relay log 231 · bell sent" (decision 11's bell row; the log is behind l);
 * and the keys row is one next step, "o open the PR" (d, m and l still work).
 */
const DECISION_28: Rewrites = {
	7: "✓ Done · tests pass · ready for your review · by codex on gpt-6.1-sol · 9m 04s · 11% of your ChatGPT 5-hour window",
	18: "  not checked    behaviour against your production Redis",
	21: "  codex          said done 07:02 → ✓ tests pass      Relay's check: 419 passed · 0 failed · this is the PR below",
	22: "  claude         said done 07:50 → ✗ checks failed   1 failing (R4) after one repair · Claude 9% of 5h · kept on relay/upload-limits-cla…",
	24: "  PR #231  relay/upload-limits → main  ·  4 files  +74 −2",
};
const KEYS_28: Rewrites = {
	37: "o open the PR",
};

const want = (from: number, to: number) => g.rows.slice(from, to + 1).map(normalize);
const rows = (lines: readonly string[]) => lines.map((line) => normalize(plain(line)));

function render(): { lines: string[]; card: ProvenCard; calls: ReturnType<typeof fakeChat>["calls"] } {
	const { host, chat, calls } = fakeChat(at(9, 24));
	const card = new ProvenCard(host, t13View, undefined);
	chat.push(card);
	return { lines: card.render(137), card, calls };
}

describe("T13 · the proven card, flat", () => {
	beforeAll(truecolorTheme);

	test("rows 6–24 and the keys row are the canvas's, but for decision 28's words", () => {
		const { lines } = render();
		expectRewritten("T13", want(6, 24), rows(lines.slice(0, -4)), 6, DECISION_28);
		expectRewritten("T13-keys", want(36, 38), rows(lines.slice(-3)), 36, KEYS_28);
	});

	test("a done card says what was checked: no level, no Not verified, no housekeeping row (§6)", () => {
		const text = rows(render().lines).join("\n");
		expect(text).toContain("✓ Done · tests pass · ready for your review");
		expect(text).not.toMatch(/\bL[123]\b|Proven|[Nn]ot verified|your approval|sandbox|bell sent/u);
	});

	test("each coloured run takes its role from the theme", () => {
		const { lines } = render();
		const card = lines.slice(0, -4);
		expect(rolesOf(g, 6, 24, aligned(card, 6, 19, DECISION_28), rewrittenRows(DECISION_28))).toEqual([]);
		expect(rolesOf(g, 36, 38, aligned(lines.slice(-3), 36, 3, KEYS_28), rewrittenRows(KEYS_28))).toEqual([]);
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
