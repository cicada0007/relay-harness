/**
 * T15 · Honest stop, 137 × 40: the flat stop card (rows 8–23) and its row of keys (rows 36–38). Rows 0–7 (the prompt,
 * the issue line and the task's steps) and 39 (the status line) are other lanes'.
 */

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { StopCard, setStopBell } from "../../../src/modes/interactive/components/stop-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { t15View } from "./results-views.js";

const g = golden("T15");
/** Decision 11: "Sent once, bell + phone" is "Sent once, bell" until phone push exists. */
const EXCEPTIONS: Record<number, string> = {
	23: `  Sent once, bell: relay · #214 stopped (codex, claude): "couldn't reproduce, no WebKit". Same sentence on the issue.`,
};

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

	test("rows 8–23 and the keys row are the canvas's, except decision 11's bell", () => {
		const { lines } = render();
		expect(screenDiffs(g, 8, 23, lines.slice(0, 16))).toEqual(EXCEPTIONS);
		expect(screenDiffs(g, 36, 38, lines.slice(-3))).toEqual({});
	});

	test("a snapshot that lacks a package (needs-package with 'missing') is this card, not P5's", () => {
		const { host, chat } = fakeChat(at(10, 50));
		const lacking = { ...t15View, stop: { ...t15View.stop!, kind: "needs-package" as const, missing: "WebKit" } };
		const card = new StopCard(host, lacking, undefined);
		chat.push(card);
		expect(screenDiffs(g, 8, 23, card.render(137).slice(0, 16))).toEqual(EXCEPTIONS);
	});

	test("each coloured run takes its role from the theme", () => {
		const { lines } = render();
		expect(rolesOf(g, 8, 23, lines.slice(0, 16), [23])).toEqual([]);
		expect(rolesOf(g, 36, 38, lines.slice(-3))).toEqual([]);
	});

	test("the bell is rung once, with the sentence the card shows", () => {
		told.length = 0;
		render();
		expect(told).toEqual([
			{ kind: "stopped", task: "#214", agent: "codex, claude", detail: "couldn't reproduce, no WebKit" },
		]);
	});

	test("Y runs the stop's own command; b puts the closest branch in the prompt", async () => {
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		const yes = render();
		yes.card.handleKey("\r", empty);
		await Promise.resolve();
		await Promise.resolve();
		expect(yes.calls.verbs).toEqual(["snapshot --add webkit", "retry 214"]);
		const branch = render();
		branch.card.handleKey("b", empty);
		await Promise.resolve();
		expect(branch.calls.editor).toBe("!git switch relay/214-codex");
	});
});
