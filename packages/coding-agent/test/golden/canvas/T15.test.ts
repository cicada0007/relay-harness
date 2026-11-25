/**
 * T15 · Honest stop, 137 × 40: the flat stop card (rows 8–23) and its row of keys (rows 36–38). Rows 0–7 (the prompt,
 * the issue line and the task's steps) and 39 (the status line) are other lanes'.
 */

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { StopCard, setStopBell } from "../../../src/modes/interactive/components/stop-card.js";
import { aligned, expectRewritten, type Rewrites, rewrittenRows } from "./decision-28.js";
import { at, fakeChat, golden, normalize, plain, rolesOf, truecolorTheme } from "./results-kit.js";
import { t15View } from "./results-views.js";

const g = golden("T15");
/**
 * Decision 28 (TUI craft spec rewrite 8 and §6, 25 Nov 2026): "✗ Not done: <what failed>." and where the changes are
 * saved; no Whose row and no "not Relay, not yours" clause; each agent's row without "not verified"; the plan shares in
 * §6's short form; no Kept or Next rows (the sentence says what is kept, the key is the next step); and no "Sent once,
 * bell" row (decision 11's bell row was housekeeping). The keys row is one next step: "r try again with what failed".
 */
const DECISION_28: Rewrites = {
	9: [
		"✗ Not done: the snapshot has no WebKit, so the Safari login loop could not be reproduced. Without a",
		"  failing test on main, neither fix can be shown to work, so Relay didn't open a PR.",
		"  The changes are saved on relay/214-codex and relay/214-claude; main is untouched.",
	],
	11: "  codex          changed cookie SameSite  ✗ checks failed · could not reproduce R1 · relay/214-codex",
	12: "  claude         changed redirect order   ✗ checks failed · could not reproduce R1 · relay/214-claude",
	13: null,
	15: "  Used      Claude 8% · ChatGPT 6% of 5h",
	16: "  Took      11m 32s",
	17: null,
	18: null,
	19: null,
	20: null,
	21: null,
	22: null,
	23: null,
};
const KEYS_28: Rewrites = {
	37: "r install WebKit and try again",
};

const want = (from: number, to: number) => g.rows.slice(from, to + 1).map(normalize);
const rows = (lines: readonly string[]) => lines.map((line) => normalize(plain(line)));
/** The card's own rows: everything above the menu's blank row and its rules. */
const cardRows = (lines: readonly string[]) => lines.slice(0, -4);

const told: unknown[] = [];

function render() {
	const { host, chat, calls } = fakeChat(at(10, 50));
	const card = new StopCard(host, t15View, undefined);
	chat.push(card);
	return { lines: card.render(137), card, calls };
}

describe("T15 · the honest stop card, flat", () => {
	beforeAll(async () => {
		await truecolorTheme();
		setStopBell(() => ({
			notify: (transition) => {
				told.push(transition);
				return { sent: true, bell: true, desktop: false, phone: false };
			},
		}));
	});
	afterAll(() => setStopBell(() => undefined));

	test("rows 8–23 and the keys row are the canvas's, but for decision 28's words", () => {
		const { lines } = render();
		expectRewritten("T15", want(8, 23), rows(cardRows(lines)), 8, DECISION_28);
		expectRewritten("T15-keys", want(36, 38), rows(lines.slice(-3)), 36, KEYS_28);
	});

	test("a stopped card has no Whose, no blame and no raw provider text (rewrite 8)", () => {
		const text = rows(render().lines).join("\n");
		expect(text).toContain("✗ Not done:");
		expect(text).toContain("main is untouched");
		expect(text).not.toMatch(/Whose|not yours|not Relay|not the agents|provider's|not verified|sandbox|bell/u);
	});

	test("a setup that lacks a package (needs-package with 'missing') is this card, not P5's", () => {
		const { host, chat } = fakeChat(at(10, 50));
		const lacking = { ...t15View, stop: { ...t15View.stop!, kind: "needs-package" as const, missing: "WebKit" } };
		const card = new StopCard(host, lacking, undefined);
		chat.push(card);
		expect(rows(cardRows(card.render(137)))).toEqual(rows(cardRows(render().lines)));
	});

	test("each coloured run takes its role from the theme", () => {
		const { lines } = render();
		expect(rolesOf(g, 8, 23, aligned(cardRows(lines), 8, 16, DECISION_28), rewrittenRows(DECISION_28))).toEqual([]);
		expect(rolesOf(g, 36, 38, aligned(lines.slice(-3), 36, 3, KEYS_28), rewrittenRows(KEYS_28))).toEqual([]);
	});

	test("the bell is rung once, with the sentence the card shows", () => {
		told.length = 0;
		render();
		expect(told).toEqual([
			{ kind: "stopped", task: "#214", agent: "codex, claude", detail: "couldn't reproduce, no WebKit" },
		]);
	});

	test("r runs the stop's own command; b still puts the closest branch in the prompt", async () => {
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		const yes = render();
		yes.card.handleKey("r", empty);
		await Promise.resolve();
		await Promise.resolve();
		expect(yes.calls.verbs).toEqual(["snapshot --add webkit", "retry 214"]);
		const branch = render();
		branch.card.handleKey("b", empty);
		await Promise.resolve();
		expect(branch.calls.editor).toBe("!git switch relay/214-codex");
	});
});
