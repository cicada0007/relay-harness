/**
 * C10 · Honest stop, 140 × 44: the stop card (rows 13–34) and "Retry #214 with WebKit?" (rows 35–40). Rows 0–12 (the
 * question asked and the chat's answer) and 41 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { StopCard, setStopBell } from "../../../src/modes/interactive/components/stop-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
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

	test("rows 13–40 are the canvas's, except two spacings", () => {
		const { lines } = render();
		expect(lines).toHaveLength(28);
		expect(screenDiffs(g, 13, 40, lines)).toEqual(EXCEPTIONS);
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 13, 40, render().lines, [23])).toEqual([]);
	});

	test("the provider-retry line and each agent's branch are on the card", () => {
		const text = render().lines.join("\n");
		expect(text).toContain("attempt 2/10 worked · nothing lost");
		expect(text).toContain("relay/214-claude");
	});

	test("l opens the command log; the hint is the status line's", async () => {
		const { card, calls } = render();
		expect(card.menu()?.hint).toBe("↑↓ choose · enter confirm · l command log · esc back to chat");
		card.handleKey("l", { editorFocused: true, editorEmpty: true, streaming: false });
		await Promise.resolve();
		expect(calls.verbs).toEqual(["log 214"]);
	});
});
