/**
 * C-d and C-e (wave 2): the task cards the chat puts in the transcript, against the canvas fixtures: the question card
 * (C06), the plan-limit card (T21), the main-is-red card (T22), the verifying card (C07, T12), the proven card (C08,
 * T13), the honest stop card (C10, T15, P5), and their "What now?" menus.
 */

import { type Component, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../src/cli/task-verbs.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { CapCard } from "../src/modes/interactive/components/cap-card.js";
import { type ChatCard, clockWords, stepsOfCommand } from "../src/modes/interactive/components/chat-card.js";
import {
	ChatSurface,
	type ChatSurfaceHost,
	type KeyContext,
} from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
import { MergeCheckCard } from "../src/modes/interactive/components/merge-check-card.js";
import { ProvenCard } from "../src/modes/interactive/components/proven-card.js";
import { QuestionCard } from "../src/modes/interactive/components/question-card.js";
import { RedMainCard } from "../src/modes/interactive/components/red-main-card.js";
import { StopCard } from "../src/modes/interactive/components/stop-card.js";
import { cardKeyOf, cardKindOf, TaskCards, taskCardsPart } from "../src/modes/interactive/components/task-cards.js";
import { VerifyCard } from "../src/modes/interactive/components/verify-card.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import {
	CLAUDE_RESET,
	issue214,
	issue224,
	PLAN_USAGE,
	RACE_START,
	uploadLimitsProven,
	uploadLimitsQuestion,
	uploadLimitsRacing,
	uploadLimitsVerifying,
} from "./fixtures/task-views.js";

const NOW = RACE_START + 8 * 60_000 + 2_000;
const EMPTY: KeyContext = { editorFocused: true, editorEmpty: true, streaming: false };
const TYPING: KeyContext = { editorFocused: true, editorEmpty: false, streaming: false };

/** C06 as E7 parks it: the command, the rule, the reason. */
const question: TaskView = {
	...uploadLimitsQuestion,
	question: {
		...uploadLimitsQuestion.question!,
		command: "pnpm add -D ioredis-mock",
		reason: "mock Redis in the limit tests",
	},
};

/** C10 as E6 writes it: the snapshot's own command and every branch. */
const stopped214: TaskView = {
	...issue214,
	stop: {
		...issue214.stop!,
		kind: "not-reproduced",
		missing: "webkit",
		next: "relay snapshot --add webkit && relay retry 214",
		branches: [
			{ arm: "codex", branch: "relay/214-codex" },
			{ arm: "claude", branch: "relay/214-claude" },
		],
	},
};

/** T22: three tests fail on main before any agent ran. */
const redMain: TaskView = {
	id: "219",
	name: "#219",
	title: "Retry export jobs on storage timeouts",
	repo: "scriptonia",
	branch: "relay/219",
	state: "stopped",
	requirements: [],
	arms: [],
	stop: {
		cause: "3 tests fail on your main, before any agent ran",
		whose: "repo",
		kind: "red-main",
		next: "relay snapshot --allow-failing && relay retry 219",
		mainRed: {
			command: "pnpm test",
			commit: "7c09d2e1",
			failing: [
				"tests/auth.spec.ts › refreshes an expired session",
				"tests/auth.spec.ts › rejects a revoked token",
				"tests/auth.spec.ts › signs out on every device",
			],
		},
	},
	times: { createdAt: NOW - 120_000, updatedAt: NOW - 60_000, finishedAt: NOW - 60_000 },
};

function boardOf(views: TaskView[]): TaskBoard {
	return { repo: "scriptonia", views, planUsage: PLAN_USAGE };
}

function fakeHost() {
	const chat: Component[] = [];
	const calls = { editor: "", verbs: [] as string[], opened: [] as string[], refreshed: 0 };
	const host: ChatSurfaceHost = {
		requestRender: () => {},
		columns: () => 137,
		rows: () => 40,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => NOW,
		board: () => undefined,
		refreshBoard: async () => {
			calls.refreshed += 1;
			return undefined;
		},
		appendToChat: (component) => chat.push(component),
		isLatestInChat: (component) => chat[chat.length - 1] === component,
		focus: () => {},
		focusEditor: () => {},
		editorText: () => calls.editor,
		setEditorText: (text) => {
			calls.editor = text;
		},
		typeIntoEditor: () => {},
		openUrl: (url) => calls.opened.push(url),
		runTaskVerb: async (verb, args) => {
			calls.verbs.push(args ? `${verb} ${args}` : verb);
			// A verb prints into the chat, after the card.
			chat.push({ render: () => [`${verb} output`], invalidate: () => {} });
		},
		showOverlay: () => ({ hide: () => {} }) as never,
		showStatus: () => {},
		isStreaming: () => false,
	};
	return { host, chat, calls };
}

function plain(component: Component, width = 137): string[] {
	return component.render(width).map((line) => stripAnsi(line));
}

/** A card put into the chat, as the part would. */
function shown<T extends ChatCard>(make: (host: ChatSurfaceHost) => T) {
	const fake = fakeHost();
	const card = make(fake.host);
	fake.host.appendToChat(card);
	return { ...fake, card };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(() => {
	initTheme("dark");
});

describe("which card a task gets", () => {
	test("each moment has its card, a parked question first", () => {
		expect(cardKindOf(question)).toBe("question");
		expect(cardKindOf(issue224)).toBe("cap");
		expect(cardKindOf(redMain)).toBe("red-main");
		expect(cardKindOf(stopped214)).toBe("stop");
		expect(cardKindOf(uploadLimitsVerifying)).toBe("verify");
		expect(cardKindOf(uploadLimitsProven)).toBe("proven");
		expect(cardKindOf(uploadLimitsRacing)).toBeUndefined();
	});

	test("proven L1 then L2 is one moment; a stop after a retry is a new one", () => {
		const l2 = { ...uploadLimitsProven, times: { ...uploadLimitsProven.times, updatedAt: NOW + 60_000 } };
		expect(cardKeyOf(l2, "proven")).toBe(cardKeyOf(uploadLimitsProven, "proven"));
		const again = { ...stopped214, times: { ...stopped214.times, finishedAt: NOW + 600_000 } };
		expect(cardKeyOf(again, "stop")).not.toBe(cardKeyOf(stopped214, "stop"));
	});

	test("a stop's next command becomes the task verbs it runs, or nothing when a step is not one", () => {
		expect(stepsOfCommand("relay snapshot --add webkit && relay retry 214")).toEqual([
			{ verb: "snapshot", args: "--add webkit" },
			{ verb: "retry", args: "214" },
		]);
		expect(stepsOfCommand("relay sandbox --add webkit && relay retry 214")).toBeUndefined();
	});
});

describe("the part: one card per transition", () => {
	test("what was already so when the chat opened is Home's; a new moment gets one card", () => {
		const { host, chat } = fakeHost();
		const cards = new TaskCards(host);
		cards.setBoard(boardOf([uploadLimitsRacing, stopped214]));
		expect(chat).toHaveLength(0);
		cards.setBoard(boardOf([question, stopped214]));
		expect(chat).toHaveLength(1);
		expect(chat[0]).toBeInstanceOf(QuestionCard);
		cards.setBoard(boardOf([question, stopped214]));
		expect(chat).toHaveLength(1);
		cards.setBoard(boardOf([uploadLimitsVerifying, stopped214]));
		expect(chat.map((card) => card.constructor.name)).toEqual(["QuestionCard", "VerifyCard"]);
		cards.setBoard(boardOf([uploadLimitsProven, stopped214]));
		expect(chat.map((card) => card.constructor.name)).toEqual(["QuestionCard", "VerifyCard", "ProvenCard"]);
		cards.dispose();
	});

	test("installed through the chat surface, the newest asking card takes the menu keys", async () => {
		expect(CHAT_SURFACE_PARTS).toContain(taskCardsPart);
		const { host, chat, calls } = fakeHost();
		const surface = new ChatSurface();
		surface.attach(host, [taskCardsPart]);
		surface.publishBoard(boardOf([uploadLimitsRacing]));
		surface.publishBoard(boardOf([question]));
		expect(chat[0]).toBeInstanceOf(QuestionCard);
		expect(surface.dispatchKey("1", TYPING)).toBe(false);
		expect(surface.dispatchKey("\r", EMPTY)).toBe(true);
		await flush();
		expect(calls.verbs).toEqual(["answer upload-limits 1"]);
		// The answer printed after the card: it is still now, and takes no more keys.
		expect(surface.dispatchKey("\r", EMPTY)).toBe(false);
		surface.dispose();
	});
});

describe("the part: the status line's keys, and /merge shows the proof first (P4)", () => {
	test("the asking card's key hint is on the status line while it asks", () => {
		const { host } = fakeHost();
		const surface = new ChatSurface();
		surface.attach(host, [taskCardsPart]);
		surface.publishBoard(boardOf([uploadLimitsRacing]));
		const hint = () =>
			surface
				.statusSegments("keys")
				.map((segment) => segment.render({ columns: 140, board: undefined }))
				.filter((text) => text)
				.map((text) => stripAnsi(text ?? ""));
		expect(hint()).toEqual([]);
		surface.publishBoard(boardOf([question]));
		expect(hint()).toEqual(["↑↓ or 1–4 choose · enter answer · esc answer later"]);
		surface.dispatchKey("\x1b", EMPTY);
		expect(hint()).toEqual([]);
		surface.dispose();
	});

	test("Enter on /merge <task> for a proven task shows the proof card instead of merging", () => {
		const fake = fakeHost();
		const board = boardOf([uploadLimitsProven]);
		const host: ChatSurfaceHost = { ...fake.host, board: () => board };
		const surface = new ChatSurface();
		surface.attach(host, [taskCardsPart]);
		host.setEditorText("/merge upload-limits");
		expect(surface.dispatchKey("\r", { editorFocused: true, editorEmpty: false, streaming: false })).toBe(true);
		expect(fake.calls.editor).toBe("");
		expect(fake.chat.at(-1)).toBeInstanceOf(MergeCheckCard);
		expect(fake.calls.verbs).toEqual([]);
		// Anything else, or a task that is not proven, goes to the prompt as typed.
		host.setEditorText("/merge 214");
		expect(surface.dispatchKey("\r", { editorFocused: true, editorEmpty: false, streaming: false })).toBe(false);
		surface.dispose();
	});
});

describe("C06 the question card", () => {
	test("the question, the command and its rule, the reason, and the choices with the recommended one", () => {
		const { card } = shown((host) => new QuestionCard(host, question, boardOf([question])));
		const text = plain(card).join("\n");
		// Decision 11: the bell only, until phone push exists.
		expect(text).toContain(
			`╭─? Needs your answer · claude · upload-limits · parked ${clockWords(question.question!.askedAt!)} · bell sent─`,
		);
		expect(text).toContain("claude wants to run this before it goes on:");
		expect(text).toMatch(/pnpm add -D ioredis-mock\s+blocked by your rule {2}never: add packages/u);
		expect(text).toContain('Reason given: "mock Redis in the limit tests".');
		expect(text).toContain(
			"Nothing waits on you: codex keeps going, and if codex is proven first this question closes itself.",
		);
		expect(text).toMatch(
			/❯ 1\. No, use the Redis that's already in the sandbox\s+recommended · it picks up in ~1 minute/u,
		);
		expect(text).toMatch(/3\. No, and tell it what to do instead…\s+or just type below/u);
		// The keys are the status line's (C06), not a row of the card.
		expect(card.menu()?.hint).toBe("↑↓ or 1–4 choose · enter answer · esc answer later");
	});

	test("answering goes through /answer; a choice wanting words puts /answer in the prompt", async () => {
		const first = shown((host) => new QuestionCard(host, question, boardOf([question])));
		expect(first.card.handleKey("2", EMPTY)).toBe(true);
		expect(first.card.handleKey("\r", EMPTY)).toBe(true);
		await flush();
		expect(first.calls.verbs).toEqual(["answer upload-limits 2"]);
		expect(plain(first.card).join("\n")).toContain("Answered: Allow ioredis-mock for this task only");

		const words = shown((host) => new QuestionCard(host, question, boardOf([question])));
		words.card.handleKey("\x1b[B", EMPTY);
		words.card.handleKey("\x1b[B", EMPTY);
		words.card.handleKey("\r", EMPTY);
		await flush();
		expect(words.calls.verbs).toEqual([]);
		expect(words.calls.editor).toBe("/answer upload-limits ");
	});

	test("nothing blocks: typing stays the prompt's, Esc answers later, and a card with no choices still offers words", async () => {
		const { card, calls } = shown((host) => new QuestionCard(host, question, undefined));
		expect(card.handleKey("1", TYPING)).toBe(false);
		expect(card.handleKey("\x1b", { ...EMPTY, streaming: true })).toBe(false);
		expect(card.handleKey("\x1b", EMPTY)).toBe(true);
		expect(card.isActive()).toBe(false);
		expect(card.handleKey("\r", EMPTY)).toBe(false);
		expect(calls.verbs).toEqual([]);

		const bare: TaskView = { ...question, question: { text: "Which Redis?", choices: [], arm: "claude" } };
		const open = shown((host) => new QuestionCard(host, bare, undefined));
		expect(plain(open.card).join("\n")).toContain("1. Write my own…");
	});

	test("C06: what is typed below answers the question in the person's words; a slash command stays a command", () => {
		const { card, calls } = shown((host) => new QuestionCard(host, question, undefined));
		calls.editor = "use the Redis in the sandbox";
		expect(card.handleKey("\r", TYPING)).toBe(false);
		expect(calls.editor).toBe("/answer upload-limits use the Redis in the sandbox");
		expect(plain(card).join("\n")).toContain("Answered in your words: use the Redis in the sandbox");

		const slash = shown((host) => new QuestionCard(host, question, undefined));
		slash.calls.editor = "/status";
		expect(slash.card.handleKey("\r", TYPING)).toBe(false);
		expect(slash.calls.editor).toBe("/status");
		expect(slash.card.isActive()).toBe(true);
	});

	test("the question closes itself when another attempt is proven first", () => {
		const { card } = shown((host) => new QuestionCard(host, question, undefined));
		expect(card.update(uploadLimitsProven, undefined)).toBe(false);
		const text = plain(card).join("\n");
		expect(text).toContain("This question closed itself: codex was proven first.");
		expect(text).not.toContain("❯ 1.");
	});
});

describe("T21 the plan-limit card", () => {
	test("cause, the reset, the work kept, nothing bought or swapped, and the keys", async () => {
		const { card, calls } = shown((host) => new CapCard(host, issue224, boardOf([issue224])));
		const text = plain(card).join("\n");
		const at = clockWords(CLAUDE_RESET);
		expect(text).toContain(
			`◷ Plan limit reached on claude · cause: the task used its 25% of your Claude Max 5-hour window, not an error · next: resumes at ${at}`,
		);
		expect(text).toContain(
			`◷ waiting for the ${at} reset · window at 44% · 2 files changed · checkpointed on relay/224`,
		);
		expect(text).toContain("nothing is lost, nothing is redone");
		expect(text).toContain(
			"Nothing was bought and nothing was swapped. claude stays on opus-5.5. Relay never buys extra usage",
		);
		expect(text).toContain(
			`? While claude waits   Y wait, resume at ${at}   x stop the task   e opt in: buy extra Claude usage now`,
		);
		expect(text).not.toContain("$");
		card.handleKey("x", EMPTY);
		await flush();
		expect(calls.editor).toBe("/stop 224");
	});

	test("the model is named as rows name it: claude-opus-5-5 is opus-5.5 (C03, T21)", () => {
		const raw: TaskView = {
			...issue224,
			arms: issue224.arms.map((arm) => (arm.name === "claude" ? { ...arm, model: "claude-opus-5-5" } : arm)),
		};
		const { card } = shown((host) => new CapCard(host, raw, boardOf([raw])));
		expect(plain(card).join("\n")).toContain("claude stays on opus-5.5.");
	});

	test("e only says where extra usage is bought: Relay never buys it", async () => {
		const { card, calls } = shown((host) => new CapCard(host, issue224, boardOf([issue224])));
		card.handleKey("e", EMPTY);
		await flush();
		expect(calls.verbs).toEqual([]);
		expect(calls.opened).toEqual([]);
		expect(plain(card).join("\n")).toContain("Relay never buys it for you.");
	});

	test("only the agents on the plan that waits are named; the others keep going", () => {
		const both: TaskView = {
			...issue224,
			waitingFor: "claude",
			arms: [...issue224.arms, { ...uploadLimitsRacing.arms[0]!, sandbox: "b" }],
		};
		const { card } = shown((host) => new CapCard(host, both, boardOf([both])));
		const text = plain(card).join("\n");
		expect(text).toContain("Plan limit reached on claude · cause");
		expect(text).toContain("? While claude waits");
		expect(text).toContain("c let codex finish alone");
		expect(text).toContain("If codex is proven, claude isn't needed");
		expect(text).not.toMatch(/codex +◷/u);
	});

	test("a full window says so", () => {
		const full = boardOf([issue224]);
		full.planUsage = [{ ...PLAN_USAGE[0]!, fiveHourPct: 100 }];
		const { card } = shown((host) => new CapCard(host, issue224, full));
		expect(plain(card).join("\n")).toContain("cause: your Claude Max 5-hour window is full, not an error");
	});

	// 20 Nov 2026: a task waiting for Relay's models (the gateway's models_off at the day's cap, or models_busy) used to
	// say nothing in the chat. It gets this card in its own words: no plan of the person's is full.
	test("Relay's models paused: what paused them, the work kept, when they are back, and the way on now", async () => {
		const paused: TaskView = {
			...issue224,
			waitingFor: undefined,
			arms: [],
			relayPause: {
				what: "Relay's models are paused for today",
				next: "Run it now on your own Claude or ChatGPT plan or key: `relay agents` connects one, then `relay queue run`. Or leave it: it goes on from where it stopped on the first run once they are back",
			},
		};
		const { card, calls } = shown((host) => new CapCard(host, paused, boardOf([paused])));
		const text = plain(card).join("\n");
		const at = clockWords(paused.resumesAt!);
		expect(text).toContain(
			`◷ Relay's models are paused for today · ${paused.name} waits, its work kept on ${paused.branch} · next: back at ${at}`,
		);
		expect(text).toContain("Run it now on your own Claude or ChatGPT plan or key: `relay agents` connects one");
		expect(text).toContain("no try of the task was used");
		expect(text).not.toContain("Plan limit");
		expect(text).not.toContain("5-hour");
		expect(text).toContain(
			"? While Relay's models are paused   Y wait for them   o run it on my own plan   x stop the task",
		);
		card.handleKey("o", EMPTY);
		await flush();
		expect(calls.verbs).toEqual([]);
		expect(plain(card).join("\n")).toContain("relay agents, then relay queue run");
	});
});

describe("T22 the main-is-red card", () => {
	test("the cause on the repository's side, the failing tests, and y runs relay snapshot --allow-failing", async () => {
		const { card, calls } = shown((host) => new RedMainCard(host, redMain, boardOf([redMain])));
		const text = plain(card).join("\n");
		expect(text).toContain(
			"✗ Main is red · cause: 3 tests fail on your main, before any agent ran · not the agents' or Relay's",
		);
		expect(text).toContain("No agents started, no plan usage spent.");
		expect(text).toContain("tests/auth.spec.ts › signs out on every device");
		expect(text).toContain('? needs your answer: "Allow these 3 for scriptonia and continue?"  bell sent');
		expect(text).toContain(
			"? Allow these 3 for scriptonia and continue?   y allow   N stop, I'll fix main   t make fixing them a task first",
		);
		card.handleKey("y", EMPTY);
		await flush();
		expect(calls.verbs).toEqual(["snapshot --allow-failing", "retry 219"]);
		expect(calls.refreshed).toBe(1);
	});

	test("a chain stops at the verb that failed: no retry after a snapshot that did not change", async () => {
		const { card, calls, host } = shown((host) => new RedMainCard(host, redMain, boardOf([redMain])));
		const ran: string[] = [];
		host.runTaskVerb = async (verb) => {
			ran.push(verb);
			return verb !== "snapshot";
		};
		card.handleKey("y", EMPTY);
		await flush();
		expect(ran).toEqual(["snapshot"]);
		expect(calls.verbs).toEqual([]);
	});

	test("y allow is always offered: a next that is not a command chain falls back to the documented one", async () => {
		const odd: TaskView = {
			...redMain,
			stop: { ...redMain.stop!, next: "fix main, or allow the failures: relay retry 219 --allow-red" },
		};
		const { card, calls } = shown((host) => new RedMainCard(host, odd, boardOf([odd])));
		expect(plain(card).join("\n")).toContain("y allow   N stop, I'll fix main   t make fixing them a task first");
		card.handleKey("y", EMPTY);
		await flush();
		expect(calls.verbs).toEqual(["snapshot --allow-failing", "retry 219"]);
	});

	test("Enter takes N, the default; t puts the failing tests in the prompt as a task", async () => {
		const no = shown((host) => new RedMainCard(host, redMain, undefined));
		expect(no.card.handleKey("\r", EMPTY)).toBe(true);
		await flush();
		expect(no.calls.verbs).toEqual([]);
		const task = shown((host) => new RedMainCard(host, redMain, undefined));
		task.card.handleKey("t", EMPTY);
		await flush();
		expect(task.calls.editor).toBe(
			"fix the 3 tests failing on main: tests/auth.spec.ts › refreshes an expired session, tests/auth.spec.ts › rejects a revoked token, tests/auth.spec.ts › signs out on every device",
		);
	});

	test("many failing tests fold; nothing wraps", () => {
		const many: TaskView = {
			...redMain,
			stop: {
				...redMain.stop!,
				mainRed: {
					...redMain.stop!.mainRed!,
					failing: Array.from({ length: 9 }, (_, i) => `tests/a.spec.ts › case ${i}`),
				},
			},
		};
		const { card } = shown((host) => new RedMainCard(host, many, undefined));
		expect(plain(card, 80).join("\n")).toContain("… 4 more · relay why 219 lists them all");
	});
});

describe("C10, T15, P5 the honest stop card", () => {
	test("boxed from 140 columns: what failed, what each agent tried with its branch, the command and what is kept", () => {
		const { card } = shown((host) => new StopCard(host, stopped214, boardOf([stopped214])));
		const text = plain(card, 140).join("\n");
		expect(text).toContain("╭─✗ Not done · #214 · 14m · Claude 8% · ChatGPT 7% of 5h");
		expect(text).toContain("│ What failed   Relay's sandbox has no WebKit, so R1 couldn't be reproduced");
		expect(text).toContain("│ Tests         0 existing tests changed, skipped or deleted");
		expect(text).toMatch(/codex {5}✗ checks failed · 1 failed: reproduce R1 · relay\/214-codex/u);
		expect(text).toContain("relay snapshot --add webkit && relay retry 214");
		expect(text).toContain(
			"The changes are saved on relay/214-codex and relay/214-claude; main is untouched. The same explanation is on the issue on GitHub.",
		);
		expect(text).toContain("│ Try #214 again with webkit?");
		expect(text).toMatch(/❯ 1\. Yes, install webkit and try again\s+pauses at 25% of 5h/u);
		expect(text).toContain("2. Check out relay/214-codex and take it from here");
	});

	test("rewrite 8: no Whose, no blame, no level, no Log row and no raw provider text, with one, two or no agents", () => {
		const text = (arms: TaskView["arms"]) => {
			const view: TaskView = { ...stopped214, arms };
			const { card } = shown((host) => new StopCard(host, view, undefined));
			return [...plain(card, 140), ...plain(card, 100)].join("\n");
		};
		const [codex, claude] = stopped214.arms;
		for (const arms of [[codex!], [codex!, claude!], [], [codex!, claude!, { ...codex!, name: "relay" }]]) {
			const said = text(arms);
			expect(said).not.toMatch(/Whose|Level|L1|not the agents|not yours|provider's|Not verified|not verified/u);
			expect(said).not.toMatch(/attempt|│ Log|bell|sandboxes removed|task budget/u);
		}
	});

	test("What now: retry runs the stop's own command; the closest branch goes to the prompt; close stops it", async () => {
		const retry = shown((host) => new StopCard(host, stopped214, undefined));
		retry.card.render(140);
		retry.card.handleKey("\r", EMPTY);
		await flush();
		expect(retry.calls.verbs).toEqual(["snapshot --add webkit", "retry 214"]);

		const branch = shown((host) => new StopCard(host, stopped214, undefined));
		branch.card.render(140);
		branch.card.handleKey("2", EMPTY);
		branch.card.handleKey("\r", EMPTY);
		const close = shown((host) => new StopCard(host, stopped214, undefined));
		close.card.render(140);
		close.card.handleKey("3", EMPTY);
		close.card.handleKey("\r", EMPTY);
		await flush();
		expect(branch.calls.editor).toBe("!git switch relay/214-codex");
		expect(close.calls.verbs).toEqual(["stop 214"]);
	});

	test("flat below 140: one next step, r tries again; b still puts the closest branch in the prompt", async () => {
		const { card, calls } = shown((host) => new StopCard(host, stopped214, undefined));
		const text = plain(card, 137).join("\n");
		expect(text).toContain("✗ Not done: Relay's sandbox has no WebKit, so R1 couldn't be reproduced.");
		expect(text).toContain("The changes are saved on relay/214-codex and relay/214-claude; main is untouched.");
		expect(text).toMatch(/^r install webkit and try again$/mu);
		card.handleKey("b", EMPTY);
		await flush();
		expect(calls.editor).toBe("!git switch relay/214-codex");
	});

	test("a next that is not Relay's verbs retries as it is", () => {
		const plainStop = shown((host) => new StopCard(host, issue214, undefined));
		expect(plain(plainStop.card, 140).join("\n")).toContain("1. Yes, try again with what failed");
		const yours: TaskView = { ...issue214, stop: { cause: "you took it off the queue", whose: "you" } };
		const taken = shown((host) => new StopCard(host, yours, undefined));
		const said = plain(taken.card, 140).join("\n");
		expect(said).toContain("│ What failed   you took it off the queue");
		expect(said).not.toContain("not an agent or Relay error");
	});
});

describe("D-118 a stop on Relay's credits", () => {
	/** The e2e of 20 Nov 2026: a task on Relay's models stopped at its $0.50 limit on Pro, its checks failing. */
	const atLimit: TaskView = {
		...issue214,
		id: "t0003",
		name: "t0003",
		// Relay's own agent on Relay's models uses no plan's 5-hour window.
		arms: [(({ usage5hPct: _window, ...arm }) => ({ ...arm, name: "relay" }))(issue214.arms[0]!)],
		stop: {
			cause: "It reached its $0.50 spend limit on Relay's models after $0.49. Nothing past the limit was charged, and its work is kept on relay/t0003.",
			whose: "you",
			kind: "spend-limit",
			next: "relay retry t0003 --limit 1.50",
			branch: "relay/t0003",
		},
	};

	test("says go on on the credits: no proof failed, no 5-hour window, no queue budget; one key each way", async () => {
		const { card, calls } = shown((host) => new StopCard(host, atLimit, undefined));
		const text = plain(card, 140).join("\n");
		expect(text).toContain("$0.50 spend limit on Relay's models after $0.49");
		expect(text).toContain("stopped at the spend limit");
		expect(text).not.toContain("not verified");
		expect(text).not.toContain("proof failed");
		expect(text).not.toContain("5-hour window");
		expect(text).not.toContain("queue budget");
		expect(text).toContain("To go on");
		expect(text).not.toContain("To finish it");
		// 23 Nov 2026: one row of keys at every width: go on, raise this task's limit, take it off, or not now.
		expect(text).toMatch(/\? Go on with t0003\?\s+G go on at \$0\.50\s+r raise to \$1\.50\s+o no limit\s+n not now/u);
		expect(plain(shown((host) => new StopCard(host, atLimit, undefined)).card, 80).join("\n")).toContain(
			"G go on at $0.50",
		);
		card.handleKey("\r", EMPTY);
		await flush();
		expect(calls.verbs).toEqual(["retry t0003"]);
	});

	test("r raises this task's limit and o takes it off, each one key (23 Nov 2026)", async () => {
		const raise = shown((host) => new StopCard(host, atLimit, undefined));
		plain(raise.card, 120);
		raise.card.handleKey("r", EMPTY);
		await flush();
		expect(raise.calls.verbs).toEqual(["retry t0003 --limit 1.50"]);
		const off = shown((host) => new StopCard(host, atLimit, undefined));
		plain(off.card, 120);
		off.card.handleKey("o", EMPTY);
		await flush();
		expect(off.calls.verbs).toEqual(["retry t0003 --no-limit"]);
	});

	test("on Free the limit stays $0.50: go on for another $0.50, and the row says Pro and Team can raise it", async () => {
		const free: TaskView = {
			...atLimit,
			stop: {
				...atLimit.stop!,
				cause: "It reached its $0.50 spend limit on Relay's models (Free) after $0.50.",
				next: "relay retry t0003",
				limit: { usd: 0.5, adjustable: false },
			},
		};
		const { card, calls } = shown((host) => new StopCard(host, free, undefined));
		const text = plain(card, 140).join("\n");
		expect(text).toContain("G go on for another $0.50");
		expect(text).toContain("Free stops each task at $0.50; Pro and Team can raise it or take it off");
		expect(text).not.toContain("raise to");
		expect(text).not.toContain("no limit");
		card.handleKey("G", EMPTY);
		await flush();
		expect(calls.verbs).toEqual(["retry t0003"]);
	});

	test("out of credits: top up and go on, at every width", () => {
		const out: TaskView = {
			...atLimit,
			stop: { ...atLimit.stop!, kind: "out-of-credits", next: "relay topup && relay retry t0003" },
		};
		const boxedText = plain(shown((host) => new StopCard(host, out, undefined)).card, 140).join("\n");
		expect(boxedText).toContain("Yes, top up and go on");
		expect(boxedText).toContain("paused, out of credits");
		expect(boxedText).not.toContain("not verified");
		const flatText = plain(shown((host) => new StopCard(host, out, undefined)).card, 139).join("\n");
		expect(flatText).toContain("Top up and go on");
		expect(flatText).not.toContain("5-hour window");
	});
});

describe("C07, T12 the verifying card", () => {
	test("each candidate's checks as they run, what is done of each, and the live line", () => {
		const { card } = shown((host) => new VerifyCard(host, uploadLimitsVerifying, undefined));
		const text = plain(card, 140).join("\n");
		// §6: "Checking the work…", and Relay runs your tests, never "the proof"; §1.5: a status is never boxed.
		expect(text).toContain("  Relay runs your tests itself on a clean copy of each final commit, not the agent");
		expect(text).not.toMatch(/[╭╰]/u);
		expect(text).toMatch(/✓ Reproduce\s+R1–R4 fail on main a41e1c/u);
		expect(text).toMatch(/✓ Test integrity\s+0 existing tests changed, skipped or deleted/u);
		expect(text).toContain("○ Cross-review by opus-5.5");
		expect(text).toContain("Stops as soon as codex passes.");
		expect(text).toMatch(
			/Checking the work… · upload-limits · 8m 02s · codex 7 of 9 · claude 1 of 6 · ChatGPT 11% · Claude 9% of 5h/u,
		);
		expect(text).not.toMatch(/Verifying|proof|proven|not verified/u);
		expect(card.menu()).toBeUndefined();
		card.dispose();
	});

	test("flat below 140: one row per candidate, and what the leader does now", () => {
		const { card } = shown((host) => new VerifyCard(host, uploadLimitsVerifying, undefined));
		const text = plain(card, 137).join("\n");
		expect(text).toMatch(/reproduce {4}checks {4}R1 {3}R2 {3}R3 {3}R4 {4}review {4}repair/u);
		// §6: what was checked, never a level; the person's review is the next step, never a gap.
		expect(text).toContain("will show   whether your tests pass · then your CI · then it is ready for your review");
		expect(text).toContain("The first to pass stops the other agent.");
		expect(text).not.toMatch(/\bL[123]\b|proven/u);
		card.dispose();
	});

	test("an agent not done yet says so, and one that said done reads Checking the work… (§6)", () => {
		const half: TaskView = {
			...uploadLimitsVerifying,
			arms: [uploadLimitsVerifying.arms[0]!, { ...uploadLimitsVerifying.arms[1]!, checks: [], phase: "said-done" }],
		};
		const { card } = shown((host) => new VerifyCard(host, half, undefined));
		expect(plain(card, 140).join("\n")).toContain("● Checking the work… · Relay's checks start on its final commit");
		expect(plain(card, 140).join("\n")).not.toContain("not verified");
		expect(card.update(uploadLimitsProven, undefined)).toBe(false);
		card.dispose();
	});
});

describe("C08, T13 the proven card", () => {
	test("boxed from 140: what was checked, how, tests, each requirement with its test, not checked, both tries and the PR", () => {
		const { card } = shown((host) => new ProvenCard(host, uploadLimitsProven, undefined));
		const text = plain(card, 160).join("\n");
		expect(text).toContain(
			"╭─✓ Done · tests pass · ready for your review · by codex · 9m 04s · ChatGPT 11% · Claude 9% of 5h─",
		);
		expect(text).toContain(
			"│ How           Relay ran pnpm test · lint · types on commit a4c9e12 in a clean copy · exit 0",
		);
		expect(text).toContain(
			"│ Tests         419 passed · 0 failed · 4 new · 0 existing tests changed, skipped or deleted",
		);
		expect(text).toContain(
			"│ ✓ R1  11th POST /api/upload in 60s f…  upload.limit.test.ts › rejects the 11th request",
		);
		expect(text).toContain(
			"│ Not checked   behaviour against your production Redis · traffic above 50 requests/second ",
		);
		expect(text).toContain("│ Scope         4 files, all in the plan · no new packages · +74 −2");
		expect(text).toMatch(/codex {5}✓ tests pass {3}4 files \+74 −2 {3}9m 04s {3}picked/u);
		expect(text).toContain("claude    ✗ stopped      when codex passed · branch kept");
		expect(text).toContain("relay/upload-limits → main · draft · the test results are in the PR body");
		expect(text).not.toMatch(/\bL[123]\b|Proven|Not verified|not verified|The race|sandbox|│ Log/u);
		expect(text).toContain("│ What now?");
		expect(text).toMatch(/❯ 1\. Review the diff here\s+4 files, about 2 minutes/u);
		expect(text).toContain("3. Merge when CI passes");
	});

	test("What now: the diff runs now, the PR opens, a merge waits in the prompt; T13's keys do the same", async () => {
		const pick = async (key: string) => {
			const fake = shown((host) => new ProvenCard(host, uploadLimitsProven, undefined));
			fake.card.render(140);
			fake.card.handleKey(key, EMPTY);
			fake.card.handleKey("\r", EMPTY);
			await flush();
			return fake.calls;
		};
		expect((await pick("1")).verbs).toEqual(["diff upload-limits"]);
		expect((await pick("2")).opened).toEqual(["https://github.com/scriptonia/scriptonia/pull/231"]);
		const merge = await pick("3");
		expect(merge.verbs).toEqual([]);
		expect(merge.editor).toBe("/merge upload-limits");
		expect((await pick("4")).verbs).toEqual([]);
		const flat = shown((host) => new ProvenCard(host, uploadLimitsProven, undefined));
		// One next step (§2.1): the person's own review. d, m and l still work.
		expect(plain(flat.card, 137).join("\n")).toMatch(/^o open the PR$/mu);
		flat.card.handleKey("d", EMPTY);
		await flush();
		expect(flat.calls.verbs).toEqual(["diff upload-limits"]);
		const log = shown((host) => new ProvenCard(host, uploadLimitsProven, undefined));
		log.card.render(137);
		log.card.handleKey("l", EMPTY);
		await flush();
		expect(log.calls.verbs).toEqual(["log upload-limits"]);
	});

	test("once anything comes after it, it keeps what it showed and its menu goes", () => {
		const { card, chat } = shown((host) => new ProvenCard(host, uploadLimitsProven, undefined));
		chat.push({ render: () => ["a chat message"], invalidate: () => {} });
		const text = plain(card).join("\n");
		expect(text).toContain("✓ Done · tests pass · ready for your review");
		expect(text).not.toContain("o open the PR");
		expect(card.handleKey("\r", EMPTY)).toBe(false);
	});
});

describe("80×24 and 137×40: nothing wraps", () => {
	const all: Array<[string, (host: ChatSurfaceHost) => ChatCard]> = [
		["question", (host) => new QuestionCard(host, question, boardOf([question]))],
		["cap", (host) => new CapCard(host, issue224, boardOf([issue224]))],
		["red-main", (host) => new RedMainCard(host, redMain, undefined)],
		["stop", (host) => new StopCard(host, stopped214, undefined)],
		["verify", (host) => new VerifyCard(host, uploadLimitsVerifying, undefined)],
		["proven", (host) => new ProvenCard(host, uploadLimitsProven, undefined)],
	];
	for (const [name, make] of all) {
		test(`the ${name} card fits 80, 137 and 52 columns`, () => {
			const { card } = shown(make);
			for (const width of [52, 80, 137]) {
				for (const line of card.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
			card.dispose();
		});
	}
});
