/**
 * C10 · Honest stop, 140 × 44: the stop card (rows 13–34) and "Retry #214 with WebKit?" (rows 35–40). Rows 0–12 (the
 * question asked and the chat's answer) and 41 (the status line) are other lanes'.
 */

import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import { StopCard, setStopBell } from "../../../src/modes/interactive/components/stop-card.js";
import { aligned, expectRewritten, type Rewrites, rewrittenRows } from "./decision-28.js";
import { at, fakeChat, golden, normalize, plain, rolesOf, truecolorTheme } from "./results-kit.js";
import { c10View } from "./results-views.js";

const g = golden("C10");
/**
 * Known exceptions, by golden row:
 *   23  the canvas puts codex's verdict one column left of claude's; Relay lines both up after the longest summary.
 *   37  one detail column for every menu (3 after the longest label, as P4 and P5 draw it); the canvas puts it 12 further.
 */
const EXCEPTIONS: Record<number, string> = {
	23: "│  codex     set SameSite=None on the session cookie        proof failed ✗ · 1 failed: reproduce R1 · relay/214-codex",
	37: "│ ❯ 1. Yes, add WebKit and retry   up to 25% of a 5-hour window again",
};
/**
 * Decision 28 (TUI craft spec rewrite 8 and §6, 25 Nov 2026): the title says "✗ Not done" and the shares in §6's short
 * form; "What failed" replaces Cause and its "Relay's setup, not the agents' code or a provider" clause; the Level
 * ("nothing reached L1") and Log rows are gone (the log is behind l); a verdict says "✗ checks failed", never "proof
 * failed"; the provider's trouble is said in plain words, never its raw text or "attempt 2/10"; "To finish it", not "To
 * get this proven"; the last row says where the changes are saved; the menu says "try again".
 */
const DECISION_28: Rewrites = {
	13: "╭─✗ Not done · #214 · 14m · Claude 8% · ChatGPT 7% of 5h",
	14: "│ What failed   Relay's sandbox has no WebKit, so R1 couldn't be reproduced",
	15: null,
	18: null,
	20: null,
	23: "│  codex     set SameSite=None on the session cookie        ✗ checks failed · 1 failed: reproduce R1 · relay/214-codex",
	24: "│  claude    reordered the redirect after token refresh     ✗ checks failed · 1 failed: reproduce R1 · relay/214-claude",
	25: "│ claude waited 8s at 10:42 while Anthropic was busy · nothing lost",
	28: "│ To finish it",
	29: "│ Install WebKit in the task's setup, then try again with the same requirements:",
	31: "│   relay sandbox --add webkit && relay retry 214      ~2 min to set up · then ~10 min · Claude ~10% of 5h",
	33: "│ The changes are saved on relay/214-codex and relay/214-claude; main is untouched. The same explanation is on the issue on GitHub.",
	36: "│ Try #214 again with WebKit?",
	37: "│ ❯ 1. Yes, install WebKit and try again   pauses at 25% of 5h",
	38: "│   2. Check out relay/214-codex and take it from here",
	39: "│   3. Close it: say on the issue that Relay can't take this one",
};

const want = () => g.rows.slice(13, 41).map((row, index) => EXCEPTIONS[13 + index] ?? normalize(row));

function render(): { lines: string[]; card: StopCard; calls: ReturnType<typeof fakeChat>["calls"] } {
	const { host, chat, calls } = fakeChat(at(10, 50));
	const card = new StopCard(host, c10View, undefined);
	chat.push(card);
	return { lines: card.render(140), card, calls };
}

describe("C10 · the honest stop card", () => {
	beforeAll(async () => {
		await truecolorTheme();
		setStopBell(() => undefined);
	});

	test("rows 13–40 are the canvas's, except two spacings and decision 28's words", () => {
		const { lines } = render();
		expectRewritten(
			"C10",
			want(),
			lines.map((line) => normalize(plain(line))),
			13,
			DECISION_28,
		);
	});

	test("each coloured run takes its role from the theme", () => {
		const lines = aligned(render().lines, 13, 28, DECISION_28);
		expect(rolesOf(g, 13, 40, lines, [23, ...rewrittenRows(DECISION_28)])).toEqual([]);
	});

	test("the provider trouble an agent waited out and each agent's branch are on the card, in plain words", () => {
		const text = render().lines.map(plain).join("\n");
		expect(text).toContain("claude waited 8s at 10:42 while Anthropic was busy · nothing lost");
		expect(text).toContain("relay/214-claude");
		expect(text).not.toMatch(/Whose|not yours|provider's|\(529\)|attempt|L1|proven|Level/u);
	});

	test("l opens the command log; the hint is the status line's", async () => {
		const { card, calls } = render();
		expect(card.menu()?.hint).toBe("↑↓ choose · enter confirm · l command log · esc back to chat");
		card.handleKey("l", { editorFocused: true, editorEmpty: true, streaming: false });
		await Promise.resolve();
		expect(calls.verbs).toEqual(["log 214"]);
	});

	test("a package missing from Relay's sandbox (needs-package with `missing`) is still C10's red box, not P5's rows", () => {
		const { host, chat } = fakeChat(at(10, 50));
		const view = { ...c10View, stop: { ...c10View.stop!, kind: "needs-package" as const, missing: "webkit" } };
		const card = new StopCard(host, view, undefined);
		chat.push(card);
		const lines = card.render(140);
		expect(stripAnsi(lines[0] ?? "")).toMatch(/^╭─✗ Not done/u);
	});
});
