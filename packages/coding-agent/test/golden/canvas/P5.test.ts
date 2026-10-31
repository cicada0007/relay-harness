/**
 * P5 · When it can't, it says so, 139 × 38: the needs-package stop (rows 21–31) and its choices (rows 32–36). Rows
 * 0–20 (the chat before it) and 37 (the status line) are other lanes'.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { StopCard, setStopBell } from "../../../src/modes/interactive/components/stop-card.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { p5View, t15View } from "./results-views.js";

const g = golden("P5");

function render() {
	const { host, chat, calls } = fakeChat(at(21, 30));
	const card = new StopCard(host, p5View, undefined);
	chat.push(card);
	return { lines: card.render(139), card, calls };
}

describe("P5 · the needs-package stop", () => {
	beforeAll(async () => {
		await truecolorTheme();
		setStopBell(() => undefined);
	});

	test("rows 21–36 are the canvas's", () => {
		const { lines } = render();
		expect(lines).toHaveLength(16);
		expect(screenDiffs(g, 21, 36, lines)).toEqual({});
	});

	test("each coloured run takes its role from the theme", () => {
		expect(rolesOf(g, 21, 36, render().lines)).toEqual([]);
	});

	test("enter allows the package and retries; 2 tries without it; the hint is the status line's", async () => {
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		const allow = render();
		expect(allow.card.menu()?.hint).toBe("enter choose · esc decide later");
		allow.card.handleKey("\r", empty);
		await Promise.resolve();
		expect(allow.calls.verbs).toEqual(["retry 224"]);
		const without = render();
		without.card.handleKey("2", empty);
		without.card.handleKey("\r", empty);
		await Promise.resolve();
		expect(without.calls.verbs).toEqual(["retry 224"]);
	});

	test("round 2b: at 139 columns a stop for a package Relay's sandbox lacks asks in P5's accent box, not T15's keys row", async () => {
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		const lacking = { ...t15View, stop: { ...t15View.stop!, kind: "needs-package" as const, missing: "WebKit" } };
		const at139 = () => {
			const { host, chat, calls } = fakeChat(at(21, 30));
			const card = new StopCard(host, lacking, undefined);
			chat.push(card);
			return { lines: card.render(139).map((line) => line.replace(/\x1b\[[0-9;]*m/gu, "")), card, calls };
		};
		const wide = at139();
		const menu = wide.card.menu();
		expect(menu?.style).toBe("box");
		expect(menu?.tone).toBe("accent");
		expect(menu?.hint).toBe("enter choose · esc decide later");
		expect(wide.lines.some((line) => /^│ ❯ 1\. Add WebKit and retry/u.test(line))).toBe(true);
		expect(wide.lines.some((line) => line.startsWith("? Add WebKit"))).toBe(false);
		wide.card.handleKey("\r", empty);
		await Promise.resolve();
		expect(wide.calls.verbs.at(-1)).toMatch(/^retry /u);
		// T15, two columns narrower, keeps its row of keys.
		const { host, chat } = fakeChat(at(10, 50));
		const narrow = new StopCard(host, lacking, undefined);
		chat.push(narrow);
		narrow.render(137);
		expect(narrow.menu()?.style).toBe("keys");
	});
});
