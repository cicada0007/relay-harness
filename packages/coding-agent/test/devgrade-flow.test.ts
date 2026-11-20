/**
 * Developer-grade round (1 Nov 2026), the conversation and the task flow. The founder: "if I type yes, it goes back
 * and down, or gives me an error", and "update it in github" became a task whose one requirement was the sentence.
 *
 * Reproduced in tmux on 0.6.125 before the fix: `y` started the task, then "es" landed in the prompt and Enter sent
 * "es" to the chat's model; "no" did the same with "o"; a word typed into the prompt while a card asked was read as a
 * change to the requirements. These tests drive the chat surface the way the terminal does: every key goes through
 * `ChatSurface.routeKey` first, then to whoever has the keyboard (the card, or the prompt).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Component } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runTaskVerb, type TaskBoard, type TaskVerbPorts } from "../src/cli/task-verbs.js";
import {
	checkableRequirement,
	looksLikeTask,
	needsClarifying,
	pointsElsewhere,
	type TaskDraft,
	understandRequest,
} from "../src/core/tasks/draft.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { type CardMenu, ChatCard } from "../src/modes/interactive/components/chat-card.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import {
	type AskingPrompt,
	answerKeyFor,
	ECHO_MS,
	numberedKeys,
	PromptAnswers,
	wordsStartingWith,
} from "../src/modes/interactive/components/prompt-answers.js";
import { StatusLineComponent } from "../src/modes/interactive/components/status-line.js";
import {
	FlowNote,
	POINTING_QUESTION,
	startProblem,
	TaskCard,
	taskCardPart,
	UNCLEAR_LINE,
} from "../src/modes/interactive/components/task-card.js";
import type { TaskStartPorts } from "../src/modes/interactive/components/task-card-ports.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { displayFolder, findGitPaths, ignoreHomeRepository, isHomeFolder } from "../src/utils/git.js";
import { readYesNo, yesNoAnswer } from "../src/utils/yes-no.js";

const REQUEST = "add rate limiting to src/api/upload.ts, 10/min per user, 429 with retry-after";
const ENTER = "\r";
const flush = async () => {
	for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeAll(() => {
	initTheme("dark");
});

/** The draft as the chat reads it with no model: the request's own clauses. */
function draftOf(request: string): Promise<TaskDraft> {
	return understandRequest(request, { meta: false, max: 8, now: () => 1_000 });
}

/**
 * A chat as the terminal drives it: each key goes to `routeKey` first, then to the component with the keyboard (the
 * card) or to the prompt, whose Enter sends what it holds to the chat's model (`sent`).
 */
function chat(options: { columns?: number; outsideProject?: boolean } = {}) {
	const surface = new ChatSurface();
	const transcript: Component[] = [];
	const sent: string[] = [];
	const statuses: string[] = [];
	let editor = "";
	let focused: Component | "editor" = "editor";
	let clock = 10_000;
	const added: TaskDraft[] = [];
	let runs = 0;
	const editorInput = (data: string) => {
		if (data === ENTER) {
			if (editor.trim()) sent.push(editor);
			editor = "";
		} else if (data === "\x7f") editor = editor.slice(0, -1);
		else editor += data;
	};
	const host: ChatSurfaceHost = {
		requestRender: () => {},
		columns: () => options.columns ?? 120,
		rows: () => 40,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => clock,
		board: () => undefined,
		refreshBoard: async () => undefined,
		appendToChat: (component) => transcript.push(component),
		isLatestInChat: (component) => transcript.at(-1) === component,
		focus: (component) => {
			focused = component;
		},
		focusEditor: () => {
			focused = "editor";
		},
		editorText: () => editor,
		setEditorText: (text) => {
			editor = text;
			focused = "editor";
		},
		typeIntoEditor: (data) => {
			focused = "editor";
			editorInput(data);
		},
		openUrl: () => {},
		runTaskVerb: async () => {},
		showOverlay: () => ({}) as never,
		showStatus: (text) => statuses.push(text),
		isStreaming: () => false,
	};
	const start: TaskStartPorts = {
		add: async (draft) => {
			added.push(draft);
			return { taskId: "t1", name: "upload-limits" };
		},
		run: async () => {
			runs += 1;
			return "started";
		},
	};
	surface.attach(host, [
		taskCardPart({
			askToStart: () => "every",
			understand: (request) => draftOf(request),
			start: () => start,
			check: async () => undefined,
			outsideProject: () => options.outsideProject === true,
		}),
	]);
	const press = (data: string) => {
		const context = {
			editorFocused: focused === "editor",
			editorEmpty: focused === "editor" && editor === "",
			streaming: false,
		};
		if (surface.routeKey(data, context)) return;
		if (focused === "editor") editorInput(data);
		else focused.handleInput?.(data);
	};
	const type = (text: string) => {
		for (const char of text) press(char);
	};
	return {
		surface,
		host,
		transcript,
		sent,
		statuses,
		added,
		runs: () => runs,
		press,
		type,
		editor: () => editor,
		setEditor: (text: string) => {
			editor = text;
		},
		focused: () => focused,
		tick: (ms: number) => {
			clock += ms;
		},
		card: () => transcript.find((each): each is TaskCard => each instanceof TaskCard),
		async ask(request = REQUEST) {
			editor = request;
			press(ENTER);
			await flush();
		},
	};
}

describe("typed answers (prompt-answers.ts)", () => {
	const keys = [
		{ key: "y", yes: true, words: ["start"] },
		{ key: "n", no: true },
		{ key: "e", words: ["edit"] },
		{ key: "q", words: ["queue"] },
		{ key: "1" },
		{ key: "2" },
	];

	test("the words a developer types name the key: yes, no, digits, letters, a choice's word", () => {
		for (const word of ["y", "Y", "yes", "Yes", "YES", "yeah", "yep", "sure", "ok", "okay", "go", "yes.", "start"]) {
			expect(answerKeyFor(word, keys), word).toBe("y");
		}
		for (const word of ["n", "N", "no", "No!", "nope", "nah", "cancel"])
			expect(answerKeyFor(word, keys), word).toBe("n");
		expect(answerKeyFor("2", keys)).toBe("2");
		expect(answerKeyFor("edit", keys)).toBe("e");
		expect(answerKeyFor("queue", keys)).toBe("q");
		expect(answerKeyFor(" q ", keys)).toBe("q");
		for (const words of ["", "3", "maybe", "yes but only for admins", "add a limit"]) {
			expect(answerKeyFor(words, keys), words).toBeUndefined();
		}
	});

	test("a numbered menu's yes and no come from its words", () => {
		const menu = numberedKeys(["Yes, start both", "Edit the requirements first", "Queue it and keep chatting"]);
		expect(answerKeyFor("yes", menu)).toBe("1");
		expect(answerKeyFor("edit", menu)).toBe("2");
		expect(answerKeyFor("queue", menu)).toBe("3");
		expect(answerKeyFor("no", menu)).toBeUndefined();
		const stop = numberedKeys(["Add WebKit and retry", "Leave it for later"]);
		expect(answerKeyFor("no", stop)).toBe("2");
	});

	test("the words a pressed key may start", () => {
		expect(wordsStartingWith("y", keys)).toEqual(expect.arrayContaining(["y", "yes", "yeah", "yep"]));
		expect(wordsStartingWith("q", keys)).toEqual(["q", "queue"]);
		expect(wordsStartingWith("x", keys)).toEqual([]);
	});

	test("the rest of a word after a key that answered, and its Enter, are taken quietly; within the moment only", () => {
		let state = "asking";
		const answered: string[] = [];
		const prompt: AskingPrompt = {
			id: "p",
			asking: () => state === "asking",
			askedAt: () => 1,
			keys: () => keys,
			answer: (key) => answered.push(key),
			state: () => state,
		};
		const layer = new PromptAnswers();
		layer.add(prompt);
		let now = 0;
		let editor = "";
		const host = { editorText: () => editor, setEditorText: (text: string) => (editor = text), now: () => now };
		const empty = { editorFocused: true, editorEmpty: true };
		// y: noted, not taken (the card's own key handling acts on it); the card then answers.
		expect(layer.route("y", empty, host)).toBe(false);
		state = "starting";
		expect(layer.route("e", empty, host)).toBe(true);
		expect(layer.route("s", empty, host)).toBe(true);
		expect(layer.route(ENTER, empty, host)).toBe(true);
		// The next Enter is the prompt's again.
		expect(layer.route(ENTER, empty, host)).toBe(false);
		// A key the question did nothing with is typing: the rest of the word is the prompt's.
		state = "asking";
		expect(layer.route("y", empty, host)).toBe(false);
		expect(layer.route("e", empty, host)).toBe(false);
		// After the moment, the rest of a word is typing too.
		expect(layer.route("q", empty, host)).toBe(false);
		state = "queued";
		now += ECHO_MS + 1;
		expect(layer.route("u", empty, host)).toBe(false);
		// A word in the prompt and Enter answers the question that asks.
		state = "asking";
		editor = "yes please";
		expect(layer.route(ENTER, { editorFocused: true, editorEmpty: false }, host)).toBe(true);
		expect(answered).toEqual(["y"]);
		expect(editor).toBe("");
		// Words that are no answer stay the prompt's.
		editor = "what does the limiter key on";
		expect(layer.route(ENTER, { editorFocused: true, editorEmpty: false }, host)).toBe(false);
		expect(editor).toBe("what does the limiter key on");
	});
});

describe("the founder's case: yes on the task card", () => {
	test('"yes" typed fast starts the task once; nothing leaks into the prompt or the chat (was: "es" sent)', async () => {
		const c = chat();
		await c.ask();
		expect(c.card()?.state()).toBe("gate");
		c.type("yes");
		c.press(ENTER);
		await flush();
		expect(c.added).toHaveLength(1);
		expect(c.runs()).toBe(1);
		expect(c.editor()).toBe("");
		expect(c.sent).toEqual([]);
	});

	test('"no" starts nothing and sends nothing; the request waits in the prompt, the "o" and Enter go nowhere', async () => {
		// 20 Nov 2026: no means no. It used to send the request to the chat; that is "chat" (c) now.
		const c = chat();
		await c.ask();
		c.type("no");
		c.press(ENTER);
		await flush();
		expect(c.added).toHaveLength(0);
		expect(c.runs()).toBe(0);
		expect(c.sent).toEqual([]);
		expect(c.editor()).toBe(REQUEST);
	});

	test('"chat" sends the request to the chat as it was, once', async () => {
		const c = chat();
		await c.ask();
		c.type("chat");
		c.press(ENTER);
		await flush();
		expect(c.added).toHaveLength(0);
		expect(c.sent).toEqual([REQUEST]);
		expect(c.editor()).toBe("");
	});

	test('"sure", "ok" and "queue" typed into the prompt answer the card; it never reads them as a new requirement', async () => {
		for (const [word, queued] of [
			["sure", false],
			["ok", false],
			["queue", true],
		] as const) {
			const c = chat();
			await c.ask();
			// The keyboard went back to the prompt (a board refresh, a click): the words are typed there.
			c.host.focusEditor();
			c.type(word);
			c.press(ENTER);
			await flush();
			expect(c.added, word).toHaveLength(1);
			expect(c.runs(), word).toBe(queued ? 0 : 1);
			expect(c.sent, word).toEqual([]);
			expect(c.card()?.current()?.request, word).toBe(REQUEST);
		}
	});

	test("the card's keys answer even when the prompt has the keyboard; other letters are typing", async () => {
		const c = chat();
		await c.ask();
		c.host.focusEditor();
		c.press("e");
		expect(c.card()?.state()).toBe("editing");
		const d = chat();
		await d.ask();
		d.host.focusEditor();
		d.type("wh");
		expect(d.editor()).toBe("wh");
		expect(d.card()?.state()).toBe("gate");
	});

	test("on P1's hand-off a digit typed with Enter picks and confirms", async () => {
		const c = chat({ columns: 139 });
		await c.ask();
		expect(c.card()?.layout()).toBe("handoff");
		c.host.focusEditor();
		c.setEditor("2");
		c.press(ENTER);
		expect(c.card()?.state()).toBe("editing");
	});

	test("after the moment, what is typed is typing again", async () => {
		const c = chat();
		await c.ask();
		c.press("y");
		await flush();
		c.tick(ECHO_MS + 50);
		c.type("es");
		expect(c.editor()).toBe("es");
	});

	test("a command or a question while the card asks goes where it would; the card keeps asking", async () => {
		const c = chat();
		await c.ask();
		c.host.focusEditor();
		c.setEditor("where is the limiter?");
		c.press(ENTER);
		expect(c.sent).toEqual(["where is the limiter?"]);
		expect(c.card()?.state()).toBe("gate");
		c.setEditor("/status");
		c.press(ENTER);
		expect(c.sent.at(-1)).toBe("/status");
		expect(c.card()?.state()).toBe("gate");
	});

	test("typing while the task is read goes into the prompt, and Enter there waits for the question", async () => {
		const c = chat();
		let release: (draft: TaskDraft) => void = () => {};
		const slow = new ChatSurface();
		const card = new TaskCard(c.host, REQUEST, {
			understand: () => new Promise((resolve) => (release = resolve)),
			start: { add: async () => ({ taskId: "t", name: "t" }), run: async () => "started" },
			sendToChat: () => {},
		});
		void slow;
		c.host.focus(card);
		const opened = card.open();
		card.handleInput("y");
		expect(c.editor()).toBe("y");
		release(await draftOf(REQUEST));
		await opened;
		expect(card.state()).toBe("gate");
		// The prompt holds words: the card leaves the keyboard there, and Enter answers with them.
		expect(c.focused()).toBe("editor");
	});

	test("once started, what happens next and where to watch it, whole at 80 columns", async () => {
		const c = chat();
		c.host.columns = () => 80;
		await c.ask();
		c.type("q");
		await flush();
		const text = c
			.card()!
			.render(80)
			.map((line) => stripAnsi(line))
			.join("\n");
		expect(text).toContain("Queued upload-limits, not started.");
		expect(text).toContain("/status shows it");
	});
});

describe("a start that fails is not a dead end", () => {
	test("a repository with no commits: one plain sentence, what fixes it, and y asks again (was git's raw output)", async () => {
		const raw = new Error(
			"Command failed: git rev-parse --abbrev-ref HEAD\nfatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:",
		);
		const said = startProblem("start", raw);
		expect(said).toContain("this repository has no commits yet");
		expect(said).toContain("press y again");
		expect(said).not.toContain("fatal");
		expect(startProblem("queue", new Error("Command failed: git worktree add\nfatal: disk full"))).toBe(
			"I couldn't queue it: disk full. Press y to try again; relay doctor shows the detail.",
		);
		let fail = true;
		const host = chat().host;
		const card = new TaskCard(host, REQUEST, {
			understand: draftOf,
			start: {
				add: async () => {
					if (fail) throw raw;
					return { taskId: "t1", name: "upload-limits" };
				},
				run: async () => "started",
			},
			sendToChat: () => {},
		});
		await card.open();
		card.handleInput("y");
		await flush();
		expect(card.state()).toBe("gate");
		expect(stripAnsi(card.render(100).join(" "))).toContain("no commits yet");
		fail = false;
		card.handleInput("y");
		await flush();
		expect(card.state()).toBe("settled");
	});
});

describe("task detection: a message becomes a card only when it is a concrete change", () => {
	test("words that point elsewhere, and requirements a reviewer could check", () => {
		for (const words of ["update it in github", "fix that please", "update this again", "push it to github now"]) {
			expect(pointsElsewhere(words), words).toBe(true);
		}
		for (const words of [REQUEST, "update it to use the new API client", "add dark mode to the settings page"]) {
			expect(pointsElsewhere(words), words).toBe(false);
		}
		for (const words of [
			"add rate limiting to src/api/upload.ts",
			"10/min per user",
			"rename `maxSize` to `maxBytes`",
			"add dark mode to the settings page",
			"add a CSV export feature",
		]) {
			expect(checkableRequirement(words), words).toBe(true);
		}
		for (const words of ["update it in github", "fix the bug", "update the README", "make it better"]) {
			expect(checkableRequirement(words), words).toBe(false);
		}
		expect(needsClarifying({ requirements: [{ id: "R1", text: "update it in github" }] })).toBe(true);
	});

	test('"update it in github" said first: one short question, the words kept; enter again asks the chat', async () => {
		const c = chat();
		expect(looksLikeTask("update it in github")).toBe(true);
		await c.ask("update it in github");
		expect(c.card()).toBeUndefined();
		const note = c.transcript.at(-1);
		expect(note).toBeInstanceOf(FlowNote);
		expect(stripAnsi(note!.render(120).join(" "))).toContain('What should "it" be?');
		expect(POINTING_QUESTION).toContain("enter again");
		expect(c.editor()).toBe("update it in github");
		c.press(ENTER);
		expect(c.sent).toEqual(["update it in github"]);
	});

	test("after a conversation it goes to the chat, whose model knows what it is", async () => {
		const c = chat();
		c.setEditor("where do we check the upload size?");
		c.press(ENTER);
		expect(c.sent).toEqual(["where do we check the upload size?"]);
		await c.ask("update it in github");
		expect(c.card()).toBeUndefined();
		expect(c.sent.at(-1)).toBe("update it in github");
	});

	test("a task whose requirements Relay could not check asks what done looks like, never a card", async () => {
		const c = chat();
		await c.ask("fix the bug in the uploader");
		expect(c.card()?.state()).toBe("unclear");
		expect(stripAnsi(c.card()!.render(120).join(" "))).toContain(UNCLEAR_LINE.slice(0, 40));
		expect(c.editor()).toBe("fix the bug in the uploader");
		expect(c.added).toHaveLength(0);
	});

	test("outside a repository, a task is not a card that fails on start: Relay says why", async () => {
		const c = chat({ outsideProject: true });
		await c.ask();
		expect(c.card()).toBeUndefined();
		expect(stripAnsi(c.transcript.at(-1)!.render(120).join(" "))).toContain("Tasks run in a git repository");
		expect(c.editor()).toBe(REQUEST);
	});
});

class AskCard extends ChatCard {
	constructor(
		host: ChatSurfaceHost,
		private readonly ask: CardMenu,
		readonly picked: string[] = [],
	) {
		super(host, { id: "t9" } as TaskView, undefined as TaskBoard | undefined);
	}
	protected rows(): string[] {
		return ["a card"];
	}
	menu(): CardMenu {
		return this.ask;
	}
}

describe("every card's menu answers typed words", () => {
	test("a row of keys: yes is the capital or y, no is n; a numbered box: its digits and words", () => {
		const { host, transcript } = chat();
		const keysCard = new AskCard(host, {
			style: "keys",
			choices: [
				{ label: "Retry with WebKit", key: "Y", action: { kind: "later" }, done: "retrying" },
				{ label: "Leave it", key: "n", action: { kind: "later" }, done: "left" },
			],
		});
		transcript.push(keysCard);
		expect(answerKeyFor("yes", keysCard.answerKeys())).toBe("Y");
		expect(answerKeyFor("no", keysCard.answerKeys())).toBe("n");
		expect(answerKeyFor("retry", keysCard.answerKeys())).toBe("Y");
		keysCard.answer("Y");
		expect(keysCard.isActive()).toBe(false);

		const box = new AskCard(host, {
			style: "box",
			title: "What now?",
			choices: [
				{ label: "Review the diff here", action: { kind: "later" } },
				{ label: "Merge PR #231", action: { kind: "later" } },
				{ label: "Leave it for later", action: { kind: "later" } },
			],
		});
		transcript.push(box);
		const keys = box.answerKeys();
		expect(answerKeyFor("3", keys)).toBe("3");
		expect(answerKeyFor("no", keys)).toBe("3");
		expect(answerKeyFor("merge", keys)).toBe("2");
		box.answer("2");
		expect(box.isActive()).toBe(false);

		// A question with no "no" of its own: "no" leaves it for later, as Esc does.
		const retry = new AskCard(host, {
			style: "box",
			title: "Retry login-loops-safari with webkit?",
			choices: [
				{ label: "Yes, add webkit and retry", action: { kind: "later" } },
				{ label: "Check out the closest branch", action: { kind: "later" } },
			],
		});
		transcript.push(retry);
		expect(answerKeyFor("yes", retry.answerKeys())).toBe("1");
		const no = answerKeyFor("no", retry.answerKeys());
		expect(no).toBe("\x1b");
		retry.answer(no!);
		expect(retry.isActive()).toBe(false);
	});
});

describe("the stop card's retry", () => {
	test('"Yes, add webkit and retry" runs `snapshot --add webkit` (was: "Unknown option \'--add\'")', async () => {
		const seen: string[][] = [];
		const ports = {
			snapshot: async (args: string[]) => {
				seen.push(args);
				return 0;
			},
		} as unknown as TaskVerbPorts;
		expect(await runTaskVerb("snapshot", ["--add", "webkit"], ports)).toBe(0);
		expect(seen).toEqual([["--add", "webkit"]]);
	});
});

describe("the home folder is never a project", () => {
	let root: string;
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "rfl-home-"));
	});
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("a home folder that is a git repository with no commits: ~ and plain folders under it are in no repo", () => {
		const home = join(root, "scriptonia");
		mkdirSync(join(home, "Downloads"), { recursive: true });
		mkdirSync(join(home, "code", "linkly"), { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", home]);
		execFileSync("git", ["init", "-q", "-b", "main", join(home, "code", "linkly")]);
		expect(isHomeFolder(home, home)).toBe(true);
		expect(findGitPaths(home, home)).toBeNull();
		expect(findGitPaths(join(home, "Downloads"), home)).toBeNull();
		expect(findGitPaths(join(home, "code", "linkly"), home)?.repoDir).toBe(join(home, "code", "linkly"));
		// Without the rule, ~ is a repository named after the person (the founder's "scriptonia main").
		expect(findGitPaths(join(home, "Downloads"), "/nowhere")?.repoDir).toBe(home);
		expect(displayFolder(join(home, "code"), home)).toBe("~/code");
		expect(displayFolder(home, home)).toBe("~");
		const env: NodeJS.ProcessEnv = { GIT_CEILING_DIRECTORIES: "/opt" };
		ignoreHomeRepository(env, home);
		expect(env.GIT_CEILING_DIRECTORIES).toBe(`/opt:${home}`);
		ignoreHomeRepository(env, home);
		expect(env.GIT_CEILING_DIRECTORIES).toBe(`/opt:${home}`);
		const plain: NodeJS.ProcessEnv = {};
		ignoreHomeRepository(plain, join(home, "Downloads"));
		expect(plain.GIT_CEILING_DIRECTORIES).toBeUndefined();
	});

	test('the status line names the folder outside a repository, as T01 does: "… · not a repo"', () => {
		const folder = mkdtempSync(join(tmpdir(), "rfl-plain-"));
		try {
			const status = new StatusLineComponent(new ChatSurface(), {
				cwd: () => folder,
				branch: () => undefined,
				board: () => undefined,
				planMeter: () => undefined,
			});
			const line = stripAnsi(status.render(120)[0] ?? "");
			expect(line.startsWith(`${displayFolder(folder)} · not a repo`)).toBe(true);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});
});

describe("yes and no at a plain terminal", () => {
	test("Enter is the default; yes words are yes; anything else is the safe no", () => {
		expect(yesNoAnswer("", true)).toBe(true);
		expect(yesNoAnswer("", false)).toBe(false);
		for (const word of ["y", "Yes", "yeah", "sure", "OK"]) expect(yesNoAnswer(word, false), word).toBe(true);
		for (const word of ["n", "no", "nope", "later please"]) expect(yesNoAnswer(word, true), word).toBe(false);
		expect(readYesNo("yep!")).toBe("yes");
		expect(readYesNo("maybe")).toBeUndefined();
	});
});
