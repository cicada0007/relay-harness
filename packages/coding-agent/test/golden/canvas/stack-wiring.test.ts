/**
 * The canvas stack's wiring (30 Oct 2026): what one lane draws in the place another lane owns.
 *
 * - A card's menu stands in the prompt's place (C08's box, T13's row of keys) through Home's `replacePrompt`.
 * - A card put in the chat turns the / palette to its task (`ChatSurface.noteTask`, C11).
 * - While Home is live at the end of the chat, the arm blocks draw nothing under it (T04, T23).
 * - T10's question row stands in the prompt's place.
 */

import type { Component } from "@relay/tui";
import { setMotionMode } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import { ArmBlocks, StopQuestionPrompt } from "../../../src/modes/interactive/components/arm-blocks.js";
import { CardMenuPrompt, CardPromptSlot } from "../../../src/modes/interactive/components/card-prompt.js";
import { ChatSurface, type ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
import { ProvenCard } from "../../../src/modes/interactive/components/proven-card.js";
import { taskCardsPart } from "../../../src/modes/interactive/components/task-cards.js";
import { T08_28, T10_28 } from "./decision-28.js";
import { at, fakeChat, golden, rolesOf, screenDiffs, truecolorTheme } from "./results-kit.js";
import { c08View, t13View } from "./results-views.js";
import { liveHost, at as runAt, t08Board, t10Board } from "./running-fixtures.js";
import { expectGoldenRows, useRelayTheme } from "./running-golden.js";

/** A chat host whose prompt's place can be taken, as `interactive-mode.ts` gives it. */
function withPromptPlace<T extends ChatSurfaceHost>(host: T) {
	const place = { now: undefined as Component | undefined, history: [] as Array<Component | undefined> };
	const typed: string[] = [];
	const value: T = {
		...host,
		replacePrompt: (component: Component | undefined) => {
			place.now = component;
			place.history.push(component);
		},
		promptReplacement: () => place.now,
		typeIntoEditor: (data: string) => typed.push(data),
	};
	return { host: value, place, typed };
}

beforeAll(async () => {
	await truecolorTheme();
	process.env.TZ = "UTC";
	setMotionMode("full");
});

describe("a card's menu in the prompt's place", () => {
	test("T13: the row of keys between two rules is the prompt's place (rows 36–38), and the card draws none", () => {
		const chat = fakeChat(at(9, 24));
		const { host, place } = withPromptPlace(chat.host);
		const card = new ProvenCard(host, t13View, undefined);
		chat.chat.push(card);
		const slot = new CardPromptSlot(host, new ChatSurface(), () => (card.isActive() ? card : undefined));
		card.render(137);
		slot.sync();
		expect(place.now).toBeInstanceOf(CardMenuPrompt);
		expect(slot.held()).toBe(card);
		const g = golden("T13");
		const prompt = place.now!.render(137);
		// Decision 28 (TUI craft spec §2.1): one next step, "o open the PR"; d, m and l still work.
		expect(screenDiffs(g, 36, 38, prompt)).toEqual({ 37: "o open the PR" });
		expect(rolesOf(g, 36, 38, prompt, [37])).toEqual([]);
		// The card itself ends at its last row (24): no keys under it.
		expect(card.render(137)).toHaveLength(19);
	});

	test("C08: the What now? box is the prompt's place; ↓ and enter choose in it, then the prompt comes back", async () => {
		const chat = fakeChat(at(9, 24, 12));
		const { host, place } = withPromptPlace(chat.host);
		const card = new ProvenCard(host, c08View, undefined);
		chat.chat.push(card);
		const slot = new CardPromptSlot(host, new ChatSurface(), () => (card.isActive() ? card : undefined));
		card.render(140);
		slot.sync();
		const rows = place.now!.render(140).map((row) => stripAnsi(row));
		expect(rows[0]?.startsWith("╭")).toBe(true);
		expect(rows.some((row) => row.includes("What now?"))).toBe(true);
		expect(rows.some((row) => row.includes("❯ 1. Review the diff here"))).toBe(true);
		place.now!.handleInput?.("\x1b[B");
		expect(stripAnsi(place.now!.render(140).join("\n"))).toContain("❯ 2. Open PR #231 in the browser");
		place.now!.handleInput?.("\r");
		await Promise.resolve();
		expect(chat.calls.opened).toEqual(["https://github.com/scriptonia/scriptonia/pull/231"]);
		expect(place.now).toBeUndefined();
		expect(slot.held()).toBeUndefined();
	});

	test("typing gives the prompt back with the key, and the menu goes back under the card", () => {
		const chat = fakeChat(at(9, 24));
		const { host, place, typed } = withPromptPlace(chat.host);
		const card = new ProvenCard(host, t13View, undefined);
		chat.chat.push(card);
		const slot = new CardPromptSlot(host, new ChatSurface(), () => (card.isActive() ? card : undefined));
		card.render(137);
		slot.sync();
		place.now!.handleInput?.("x");
		expect(place.now).toBeUndefined();
		expect(typed).toEqual(["x"]);
		expect(stripAnsi(card.render(137).join("\n"))).toContain("o open the PR");
		// It does not take the place again for this card.
		slot.sync();
		expect(place.now).toBeUndefined();
	});

	test("it never takes the place while another part holds it", () => {
		const chat = fakeChat(at(9, 24));
		const { host, place } = withPromptPlace(chat.host);
		const other: Component = { render: () => ["P3"], invalidate: () => {} };
		host.replacePrompt?.(other);
		const card = new ProvenCard(host, t13View, undefined);
		chat.chat.push(card);
		new CardPromptSlot(host, new ChatSurface(), () => card).sync();
		expect(place.now).toBe(other);
	});
});

describe("cards and the / palette", () => {
	test("a card put in the chat turns the chat to its task (C11's ON THIS TASK)", () => {
		const chat = fakeChat(at(9, 24));
		let board: TaskBoard | undefined = { repo: "scriptonia", views: [] };
		const { host, place } = withPromptPlace({ ...chat.host, board: () => board });
		const surface = new ChatSurface();
		surface.attach(host, [taskCardsPart]);
		expect(surface.notedTask()).toBeUndefined();
		board = { repo: "scriptonia", views: [t13View] };
		surface.publishBoard(board);
		expect(surface.notedTask()).toBe(t13View.id);
		// And its menu took the prompt's place.
		expect(place.now).toBeInstanceOf(CardMenuPrompt);
		surface.dispose();
	});
});

describe("running rows and Home", () => {
	beforeAll(useRelayTheme);

	test("T04/T23: while Home is live at the end of the chat, the arm rows draw nothing and take no keys", () => {
		let homeLive = true;
		const blocks = new ArmBlocks(liveHost(t08Board, runAt(4, 12)), { hidden: () => homeLive });
		blocks.setBoard(t08Board());
		expect(blocks.render(137)).toEqual([]);
		expect(blocks.handleKey("s", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(false);
		homeLive = false;
		expectGoldenRows("T08", blocks.render(137), { at: 29, exceptions: T08_28 });
	});

	test("tasks already worked when the chat opened get no race block after Home; one started later does", () => {
		const appended: Component[] = [];
		const host = {
			...liveHost(t08Board, runAt(4, 12)),
			appendToChat: (component: Component) => appended.push(component),
		};
		const blocks = new ArmBlocks(host);
		blocks.setBoard(t08Board());
		expect(appended).toHaveLength(0);
		const later = t08Board();
		later.views = later.views.map((view) => ({ ...view, id: `${view.id}-2` }));
		blocks.setBoard(later);
		expect(appended).toHaveLength(1);
	});
});

describe("T10's question in the prompt's place", () => {
	beforeAll(useRelayTheme);

	test("s puts the question between two rules where the prompt is (rows 36–38); N gives the prompt back", () => {
		const { host, place } = withPromptPlace(liveHost(() => t10Board(), runAt(7, 20)));
		const blocks = new ArmBlocks(host);
		blocks.setBoard(t10Board());
		expect(blocks.handleKey("s", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		expect(place.now).toBeInstanceOf(StopQuestionPrompt);
		expectGoldenRows("T10", place.now!.render(137), { at: 36, exceptions: T10_28 });
		// The block's own rows end with what stopping keeps (rows 25–35); the question is not drawn twice.
		const rows = blocks.render(137);
		expect(rows).toHaveLength(11);
		expectGoldenRows("T10", rows, { at: 25, exceptions: T10_28 });
		blocks.handleKey("N", { editorFocused: false, editorEmpty: false, streaming: false });
		expect(place.now).toBeUndefined();
	});

	test("another letter after s gives the prompt back before it types", () => {
		const { host, place, typed } = withPromptPlace(liveHost(() => t10Board(), runAt(7, 20)));
		const blocks = new ArmBlocks(host);
		blocks.setBoard(t10Board());
		blocks.handleKey("s", { editorFocused: true, editorEmpty: true, streaming: false });
		blocks.handleKey("o", { editorFocused: false, editorEmpty: false, streaming: false });
		expect(place.now).toBeUndefined();
		expect(typed).toEqual(["s", "o"]);
	});
});
