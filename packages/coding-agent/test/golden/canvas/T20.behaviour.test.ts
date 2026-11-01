/**
 * T20's States & interactions: how /chat is entered and left, where a message goes, ctrl+o, and the task it offers
 * (nothing starts until Y; e edits; n keeps chatting). Also T18's /chat row: the palette opens /chat, it does not wait
 * for words.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { runChatModeCommand } from "../../../src/modes/interactive/components/chat-commands.js";
import { chatModeOf } from "../../../src/modes/interactive/components/chat-mode.js";
import type { ChatTurnUpdate } from "../../../src/modes/interactive/components/chat-surface.js";
import { t18Items } from "../../../src/modes/interactive/components/command-palette.js";
import type { TaskCard } from "../../../src/modes/interactive/components/task-card.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { t20Chat } from "./chat-mode-fixtures.js";
import { plainRows } from "./task-in/golden.js";

beforeAll(() => {
	initTheme("relay");
});

const ESC = "\x1b";
const CTRL_O = "\x0f";
const editor = (empty: boolean) => ({ editorFocused: true, editorEmpty: empty, streaming: false });

async function inChat(options: Parameters<typeof t20Chat>[0] = {}) {
	const chat = await t20Chat(options);
	runChatModeCommand({ host: chat.host, surface: chat.surface, ports: chat.ports }, "");
	return chat;
}

const text = (chat: Awaited<ReturnType<typeof t20Chat>>) =>
	plainRows(chat.appended.flatMap((component) => component.render(137))).join("\n");

describe("T20 · entering and leaving /chat", () => {
	test("T18: the palette's /chat row opens /chat (it does not wait for words)", () => {
		const item = t18Items().find((each) => each.name === "chat");
		expect(item?.text).toBe("talk about the code, change nothing");
		expect(item?.needsWords).toBeUndefined();
	});

	test("/chat shows `› /chat` and the header naming the chat's own model; the mode is on", async () => {
		const chat = await inChat();
		expect(chatModeOf(chat.surface)?.active()).toBe(true);
		expect(text(chat)).toContain(
			"› /chat\nchat · scriptonia · codex (gpt-6.1-sol, your ChatGPT plan) · reads the repo, never writes to it",
		);
	});

	test("/chat <question> enters and asks at once", async () => {
		const chat = await t20Chat();
		runChatModeCommand(
			{ host: chat.host, surface: chat.surface, ports: chat.ports },
			"why does upload.ts accept anonymous uploads at all?",
		);
		await Promise.resolve();
		expect(chat.asked.map((turn) => turn.question)).toEqual(["why does upload.ts accept anonymous uploads at all?"]);
	});

	test("esc on an empty prompt leaves /chat; then ↵ is the chat's again", async () => {
		const chat = await inChat();
		expect(chat.surface.dispatchKey(ESC, editor(true))).toBe(true);
		expect(chatModeOf(chat.surface)?.active()).toBe(false);
		chat.calls.editor = "where is the upload size checked";
		expect(chat.surface.dispatchKey("\r", editor(false))).toBe(false);
		expect(chat.asked).toEqual([]);
	});

	test("esc while an answer streams stops it first, and stays in /chat", async () => {
		const pending: Array<(event: ChatTurnUpdate) => void> = [];
		const chat = await inChat({
			answer: async (turn, onEvent) => {
				onEvent({ id: turn.id, status: "running", answer: "" });
				pending.push(onEvent);
			},
		});
		await chat.say("what does share.ts check");
		expect(chat.surface.dispatchKey(ESC, editor(true))).toBe(true);
		expect(chat.aborted).toEqual([chat.asked[0]!.id]);
		expect(chatModeOf(chat.surface)?.active()).toBe(true);
	});
});

describe("T20 · asking in /chat", () => {
	test("↵ sends the message to /chat's model, not to the chat's own agent; earlier turns go with the next", async () => {
		const chat = await inChat();
		expect(await chat.say("why does upload.ts accept anonymous uploads at all?")).toBe(true);
		expect(chat.calls.typed).toEqual([]);
		expect(chat.calls.editor).toBe("");
		await chat.say("so anyone with a link can upload as fast as they like?");
		expect(chat.asked[1]!.previousTurns).toEqual([
			{
				question: "why does upload.ts accept anonymous uploads at all?",
				answer: expect.stringMatching(/^Line 31 skips the session check/u),
			},
		]);
	});

	test("slash commands still work in /chat: ↵ on /why leaves the line to the chat", async () => {
		const chat = await inChat();
		chat.calls.editor = "/why 231";
		expect(chat.surface.dispatchKey("\r", editor(false))).toBe(false);
		expect(chat.asked).toEqual([]);
	});

	test("reads collapse to one line naming the targets; ctrl+o lists every call, and again folds them", async () => {
		const chat = await inChat();
		await chat.say("why does upload.ts accept anonymous uploads at all?");
		expect(text(chat)).toContain(
			"       Read src/api/upload.ts, src/lib/share.ts · PR #142   ctrl+o full transcript",
		);
		expect(chat.surface.dispatchKey(CTRL_O, editor(true))).toBe(true);
		expect(text(chat)).toContain("       Read src/api/upload.ts\n       Read src/lib/share.ts\n       PR #142");
		chat.surface.dispatchKey(CTRL_O, editor(true));
		expect(text(chat)).toContain("ctrl+o full transcript");
	});

	test("an answer that fails says why, in red words beside relay", async () => {
		const chat = await inChat({
			answer: async (turn, onEvent) =>
				onEvent({ id: turn.id, status: "error", answer: "", errorMessage: "rate limited" }),
		});
		await chat.say("what does share.ts check");
		expect(text(chat)).toContain("relay  ✗ rate limited");
	});
});

describe("T20 · a task said in /chat", () => {
	async function offered() {
		const chat = await inChat();
		await chat.say("ok. limit anonymous uploads by IP, 5 a minute, signed-in users unaffected");
		for (const component of chat.appended) component.render(137);
		await Promise.resolve();
		const card = chat.appended.at(-1) as TaskCard;
		return { chat, card };
	}

	test("is offered, not answered and not started: the card asks Start it as a task?", async () => {
		const { chat, card } = await offered();
		expect(chat.asked).toEqual([]);
		expect(chat.started).toEqual([]);
		expect(card.state()).toBe("gate");
		expect(card.layout()).toBe("chat");
		expect(text(chat)).toContain("relay  That's a task, not a question. From this conversation:");
		expect(plainRows([chat.prompt()!.render(137)[1]!])[0]).toBe(
			"? Start it as a task?   Y start   e edit requirements   n keep chatting",
		);
	});

	test("Y starts it through the task card's own start", async () => {
		const { chat } = await offered();
		chat.prompt()!.handleInput!("Y");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(chat.started).toEqual(["anonymous-upload-limit"]);
	});

	test("e edits the requirements (T07), nothing started", async () => {
		const { chat, card } = await offered();
		chat.prompt()!.handleInput!("e");
		expect(card.state()).toBe("editing");
		expect(chat.started).toEqual([]);
	});

	test("n keeps chatting: the words go to /chat as a question, shown once", async () => {
		const { chat } = await offered();
		chat.prompt()!.handleInput!("n");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(chat.started).toEqual([]);
		expect(chat.asked.map((turn) => turn.question)).toEqual([
			"ok. limit anonymous uploads by IP, 5 a minute, signed-in users unaffected",
		]);
		const says = text(chat).match(/you {4}ok\. limit anonymous uploads/gu) ?? [];
		expect(says).toHaveLength(1);
	});

	test("the status line keeps /chat's words while the card asks", async () => {
		const { chat, card } = await offered();
		expect(card.statusWords()).toBeUndefined();
		expect(card.keyHint()).toBeUndefined();
		expect(chatModeOf(chat.surface)?.active()).toBe(true);
	});
});
