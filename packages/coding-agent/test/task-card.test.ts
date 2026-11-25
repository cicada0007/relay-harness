/**
 * C-b (wave 2): the task card and its gate (C03, T06, T07, T20). The draft (`core/tasks/draft.ts`) against fake
 * repository facts and a stand-in contract model; the card through the chat surface with a fake host; and the real
 * queue ports against a scratch git repository and a scratch queue home.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore } from "@relay/supervisor";
import { type Component, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { onlyAgents } from "../src/core/meta/queue-runner.js";
import { readUnderstanding } from "../src/core/meta/understand/understanding.js";
import { taskText } from "../src/core/queue/task-text.js";
import type { RepoIssue } from "../src/core/repo-preflight.js";
import {
	type DraftPorts,
	draftRoute,
	editDraft,
	looksLikeTask,
	readShareOf,
	requirementChanges,
	requirementsFromRequest,
	type TaskDraft,
	titleOf,
	understandRequest,
} from "../src/core/tasks/draft.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
import { CANCELLED_LINE, TaskCard, taskCardPart } from "../src/modes/interactive/components/task-card.js";
import { queueStartPorts, type TaskStartPorts } from "../src/modes/interactive/components/task-card-ports.js";
import { fieldsView } from "../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const REQUEST = "add rate limiting to @src/api/upload.ts, 10 req/min per user, 429 with retry-after";
const UPLOAD = [
	'import { redis } from "../lib/redis";',
	"export async function upload(req) {",
	"  // share links may upload without an account",
	"  if (req.shareToken) return save(req);",
	"  return save(req);",
	"}",
].join("\n");

function fakeFacts(): DraftPorts["facts"] {
	const files = new Map<string, number>([
		["src/api/upload.ts", UPLOAD.length],
		["src/lib/redis.ts", 120],
		["AGENTS.md", 200],
	]);
	const text: Record<string, string> = {
		"src/api/upload.ts": UPLOAD,
		"src/lib/redis.ts": "export const redis = {};\n",
		"AGENTS.md":
			"# Repo\n\n## Lessons\n\n- Redis only through lib/redis, never a client per upload request\n- Dates are UTC\n",
	};
	return {
		files: async () => files,
		mentioning: async () => [],
		read: async (path) => text[path],
	};
}

function ports(overrides: Partial<DraftPorts> = {}): DraftPorts {
	let now = 1_000;
	return {
		facts: fakeFacts(),
		baseCommit: "a41e1c0",
		meta: true,
		max: 8,
		now: () => {
			now += 3_000;
			return now;
		},
		agents: async () => [
			{ name: "claude", plan: "Claude Max" },
			{ name: "codex", plan: "ChatGPT Pro" },
		],
		similar: () => ({ count: 2, proven: 1, taskIds: ["t1", "t2"] }),
		requirements: async (request) => ({
			value: {
				requirements: [
					{ id: "R1", text: "11th POST /api/upload in 60s from one user returns 429" },
					{ id: "R2", text: "the 429 carries Retry-After between 1 and 60 seconds" },
					{ id: "R3", text: "two users are limited independently" },
					{
						id: "R4",
						text: "anonymous uploads are limited by IP",
						inferred: { source: `${request.files[0]?.path}:4` },
					},
				],
				assumptions: ["store is Redis (already a dependency)"],
			},
			costUsd: 0.004,
			model: "anthropic/opus-5.5",
		}),
		...overrides,
	};
}

const plain = (lines: string[]) => lines.map((line) => stripAnsi(line));

beforeAll(() => {
	initTheme("relay");
});

describe("a chat message that reads as a task (T20)", () => {
	test.each([
		"add rate limiting to @src/api/upload.ts, 10 req/min per user, 429 with retry-after",
		"ok. limit anonymous uploads by IP, 5 a minute, signed-in users unaffected",
		"please fix the flaky login test on Safari",
		"Refactor the export code into its own module",
		"write tests for src/lib/share.ts",
	])("%s", (message) => {
		expect(looksLikeTask(message)).toBe(true);
	});

	test.each([
		"why does upload.ts accept anonymous uploads at all?",
		"so anyone with a link can upload as fast as they like?",
		"how would you add rate limiting here",
		"can you add rate limiting",
		"explain the queue runner",
		"/status",
		"!git status",
		"fix it",
		"add a limit?",
		"thanks, that makes sense",
		"",
	])("not: %s", (message) => {
		expect(looksLikeTask(message)).toBe(false);
	});
});

describe("the draft", () => {
	test("reads the request as Understand will: kind, difficulty, requirements with inferred file:line, lesson, history", async () => {
		const draft = await understandRequest(REQUEST, ports());
		expect(draft.title).toBe("add rate limiting to src/api/upload.ts");
		expect(draft.name).toBe("add-rate-limiting-to-src-api-upload-ts");
		expect(draft.profile.kind).toBe("feature");
		expect(draft.requirements.map((each) => each.id)).toEqual(["R1", "R2", "R3", "R4"]);
		expect(draft.requirements[3]?.inferred).toEqual({ source: "src/api/upload.ts:4" });
		expect(draft.understanding.assumptions).toEqual(["store is Redis (already a dependency)"]);
		expect(draft.understanding.lessons).toEqual(["Redis only through lib/redis, never a client per upload request"]);
		expect(draft.understanding.similar).toEqual({ count: 2, proven: 1 });
		expect(draft.read).toContain("src/api/upload.ts");
		expect(draft.writtenBy).toBe("understand");
		expect(draft.model).toBe("anthropic/opus-5.5");
		expect(draft.tookMs).toBe(3_000);
	});

	test("without a model, the request's own clauses stand, stated, never inferred", async () => {
		const draft = await understandRequest(REQUEST, ports({ requirements: undefined }));
		expect(draft.writtenBy).toBe("criteria");
		expect(draft.requirements).toEqual([
			{ id: "R1", text: "add rate limiting to src/api/upload.ts" },
			{ id: "R2", text: "10 req/min per user" },
			{ id: "R3", text: "429 with retry-after" },
		]);
	});

	test("a model that writes nothing falls back to the clauses", async () => {
		const draft = await understandRequest(
			REQUEST,
			ports({ requirements: async () => ({ error: "no model is signed in", costUsd: 0 }) }),
		);
		expect(draft.writtenBy).toBe("criteria");
		expect(draft.requirements).toHaveLength(3);
	});

	test("T06's 'under 1% of Claude': what reading used of the plan the contract call ran on, from the plan meter", async () => {
		let reads = 0;
		const usage = () => [{ provider: "claude" as const, fiveHourPct: reads++ === 0 ? 21.6 : 22.1, weekPct: 48 }];
		const onPlan = ports({
			usage,
			requirements: async () => ({
				value: { requirements: [{ id: "R1", text: "11th upload returns 429" }], assumptions: [] },
				costUsd: 0,
				model: "claude-plan/claude-haiku-5",
			}),
		});
		const draft = await understandRequest(REQUEST, onPlan);
		expect(draft.readShare).toEqual({ provider: "claude", pct: 0.5 });
		// On an API key nothing of a plan was used, so the card says nothing about one.
		expect((await understandRequest(REQUEST, ports({ usage }))).readShare).toBeUndefined();
		expect(readShareOf("openai-codex/gpt-6.1-sol", [], [])).toEqual({ provider: "codex", pct: 0 });
	});

	test("fillers are not requirements; the title is the first clause", () => {
		expect(
			requirementsFromRequest("ok. limit anonymous uploads by IP, 5 a minute, signed-in users unaffected", 8),
		).toEqual([
			{ id: "R1", text: "limit anonymous uploads by IP" },
			{ id: "R2", text: "5 a minute" },
			{ id: "R3", text: "signed-in users unaffected" },
		]);
		expect(titleOf("please fix the login loop on Safari")).toBe("fix the login loop on Safari");
	});

	test("route: two agents for a hard task, codex first, with plan % estimates; Relay's own agent with meta off", () => {
		const agents = [
			{ name: "claude" as const, plan: "Claude Max" },
			{ name: "codex" as const, plan: "ChatGPT Pro" },
		];
		expect(draftRoute("hard", agents, true)).toEqual([
			{
				agent: "codex",
				plan: { provider: "codex", name: "ChatGPT Pro" },
				estimatePct: 10,
				minutes: 8,
				model: "high effort",
			},
			{
				agent: "claude",
				plan: { provider: "claude", name: "Claude Max" },
				estimatePct: 15,
				minutes: 9,
				model: "opus",
			},
		]);
		expect(draftRoute("easy", agents, true).map((row) => row.agent)).toEqual(["codex"]);
		expect(draftRoute("hard", agents, false)).toEqual([{ agent: "relay" }]);
		expect(draftRoute("medium", [], true)).toEqual([{ agent: "relay" }]);
		for (const row of draftRoute("hard", agents, true)) expect(row.estimatePct).toBeLessThanOrEqual(25);
	});

	test("an edit is the person's: renumbered, empty lines dropped, an unchanged inferred line keeps its mark", async () => {
		const draft = await understandRequest(REQUEST, ports());
		const texts = draft.requirements.map((each) => each.text);
		const edited = editDraft(draft, [texts[0] ?? "", "", texts[2] ?? "", texts[3] ?? "", "files over 10 MB get 413"]);
		expect(edited.writtenBy).toBe("person");
		expect(edited.understanding.edited).toBe(true);
		expect(edited.requirements.map((each) => each.id)).toEqual(["R1", "R2", "R3", "R4"]);
		expect(edited.requirements[2]?.inferred).toEqual({ source: "src/api/upload.ts:4" });
		expect(edited.requirements[3]).toEqual({ id: "R4", text: "files over 10 MB get 413" });
		expect(editDraft(draft, texts)).toBe(draft);
		expect(requirementChanges(draft.requirements, edited.requirements).map((each) => each.change)).toEqual([
			"changed",
			"changed",
			"changed",
		]);
	});
});

function fakeHost() {
	const chat: Component[] = [];
	const calls = {
		editor: "",
		focused: undefined as Component | "editor" | undefined,
		typed: [] as string[],
		statuses: [] as string[],
		refreshed: 0,
	};
	const host: ChatSurfaceHost = {
		requestRender: () => {},
		columns: () => 137,
		rows: () => 40,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => 10_000,
		board: () => undefined,
		refreshBoard: async () => {
			calls.refreshed += 1;
			return undefined;
		},
		appendToChat: (component) => chat.push(component),
		isLatestInChat: (component) => chat[chat.length - 1] === component,
		focus: (component) => {
			calls.focused = component;
			(component as { focused?: boolean }).focused = true;
		},
		focusEditor: () => {
			if (calls.focused && calls.focused !== "editor") (calls.focused as { focused?: boolean }).focused = false;
			calls.focused = "editor";
		},
		editorText: () => calls.editor,
		setEditorText: (text) => {
			calls.editor = text;
		},
		typeIntoEditor: (data) => calls.typed.push(data),
		openUrl: () => {},
		runTaskVerb: async () => {},
		showOverlay: () => ({}) as never,
		showStatus: (text) => calls.statuses.push(text),
		isStreaming: () => false,
	};
	return { host, chat, calls };
}

function fakeStart() {
	const added: TaskDraft[] = [];
	let runs = 0;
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
	return { start, added, runs: () => runs };
}

const ENTER = "\r";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function openCard(message = REQUEST, draftPorts: DraftPorts = ports()) {
	const surface = new ChatSurface();
	const { host, chat, calls } = fakeHost();
	const { start, added, runs } = fakeStart();
	surface.attach(host, [
		taskCardPart({
			askToStart: () => "every",
			understand: (request) => understandRequest(request, draftPorts),
			start: () => start,
		}),
	]);
	calls.editor = message;
	const took = surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
	await flush();
	await flush();
	const card = chat.find((each): each is TaskCard => each instanceof TaskCard);
	return { surface, host, chat, calls, card, took, added, runs };
}

describe("the card in the chat", () => {
	test("is registered as a chat surface part", () => {
		expect(CHAT_SURFACE_PARTS.map((part) => part.id)).toContain("task-card");
	});

	test("↵ on a task opens the card instead of sending; a question, a command or streaming goes to the chat", async () => {
		const opened = await openCard();
		expect(opened.took).toBe(true);
		expect(opened.card?.state()).toBe("gate");
		expect(opened.calls.editor).toBe("");
		expect(opened.calls.focused).toBe(opened.card);
		const left = () =>
			opened.surface
				.statusSegments("left")
				.map((segment) => stripAnsi(segment.render({ columns: 137, board: undefined }) ?? ""))
				.join("");
		// A task said first, at 137 columns: T06's fields and its status words.
		expect(left()).toBe("add-rate-limiting-to-src-api-upload-ts · not started, your call");
		opened.card!.handleInput("e");
		expect(left()).toBe("add-rate-limiting-to-src-api-upload-ts · not started · editing requirements");
		opened.card!.handleInput("\x1b");
		opened.card!.handleInput("\x1b");
		expect(left()).toBe("");

		for (const message of ["why does upload.ts accept anonymous uploads?", "/status"]) {
			const asked = await openCard(message);
			expect(asked.took).toBe(false);
			expect(asked.card).toBeUndefined();
		}
		const surface = new ChatSurface();
		const { host, calls } = fakeHost();
		surface.attach(host, [taskCardPart({ askToStart: () => "every", understand: async () => ({}) as TaskDraft })]);
		calls.editor = REQUEST;
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: true })).toBe(false);
		calls.editor = "add a limit to @src/api/up";
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false })).toBe(false);
	});

	test("below 139 columns: T06's fields, inferred mark with file:line, plan % route, the one question", async () => {
		const { card } = await openCard();
		const lines = plain(card!.render(110));
		const text = lines.join("\n");
		expect(text).toContain("Understood in 3s · Read src/api/upload.ts");
		expect(text).toMatch(/Kind\s+feature/u);
		expect(text).toMatch(/History\s+2 similar tasks in this repo/u);
		expect(text).toMatch(/Lesson\s+Redis only through lib\/redis/u);
		expect(text).toMatch(/R4\s+anonymous uploads are limited by IP\s+inferred · src\/api\/upload\.ts:4/u);
		expect(text).toMatch(/Assumed\s+store is Redis/u);
		expect(text).toMatch(/Route\s+codex\s+\w+ effort\s+~\d+% of 5h\s+ChatGPT Pro/u);
		// TUI craft spec §6: the rule in one wording, from the plan constant.
		expect(text).toContain("a task pauses at 25% of a 5-hour window");
		expect(text).not.toContain("$");
		const question = lines.find((line) => line.startsWith("?"));
		expect(question).toMatch(/Y yes {3}n no {3}c chat {3}e edit {3}r route {3}q queue/u);
		expect(plain(card!.render(137)).find((line) => line.startsWith("?"))).toMatch(
			/Y yes {3}n no {3}c send as chat {3}e edit requirements {3}r change route {3}q queue it/u,
		);
		for (const line of card!.render(110)) expect(visibleWidth(line)).toBeLessThanOrEqual(110);
	});

	test("P1's box is the bottom of the screen: the prompt gives way while it asks, and comes back after", async () => {
		const opened = await openCard();
		let replacement: Component | undefined;
		opened.host.replacePrompt = (component) => {
			replacement = component;
		};
		opened.host.promptReplacement = () => replacement;
		opened.card!.render(139);
		await flush();
		expect(replacement).toBeDefined();
		expect(replacement!.render(139)).toEqual([]);
		// Its keys are the card's: ↓ then Esc goes back, and the prompt comes back.
		replacement!.handleInput?.("\x1b[B");
		expect(plain(opened.card!.render(139)).join("\n")).toContain('❯ 2. Change what "done" means');
		replacement!.handleInput?.("\x1b");
		opened.card!.render(139);
		await flush();
		expect(replacement).toBeUndefined();
		// Below the hand-off's width (T06's fields) there is no empty P1 hold: T06's own question stands in the prompt's
		// place (#280, canvas round 2 stack).
		const narrow = await openCard();
		let other: Component | undefined;
		narrow.host.replacePrompt = (component) => {
			other = component;
		};
		narrow.card!.render(110);
		await flush();
		expect(other?.render(110).length ?? 1).toBeGreaterThan(0);
	});

	test("a task said first is P1's hand-off; after a question in this chat it is C03's card, at 140 columns", async () => {
		const first = await openCard();
		const handoff = plain(first.card!.render(139)).join("\n");
		expect(handoff).toContain("● Done means all four pass in tests that Relay runs itself, on a clean copy:");
		expect(handoff).toContain("❯ 1. Go — I'll be away");
		expect(handoff).toContain('2. Change what "done" means');

		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		const { start } = fakeStart();
		surface.attach(host, [
			taskCardPart({
				askToStart: () => "every",
				understand: (request) => understandRequest(request, ports()),
				start: () => start,
			}),
		]);
		calls.editor = "why does upload.ts accept anonymous uploads at all?";
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false })).toBe(false);
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		await flush();
		await flush();
		const card = chat.find((each): each is TaskCard => each instanceof TaskCard)!;
		expect(card.layout(145)).toBe("card");
		const text = plain(card.render(145)).join("\n");
		expect(text).toContain(
			"● That's a task. Here's how I read it — Relay itself will test exactly these four things",
		);
		expect(text).toContain("╭─Task add-rate-limiting-to-src-api-upload-ts");
		expect(text).toContain("❯ 1. Yes, start it");
		expect(text).toContain("2. Edit the requirements first");
		expect(text).toContain("3. Queue it and keep chatting");
		// ↓ ↓ then ↵ queues it; nothing started.
		card.handleInput("\x1b[B");
		card.handleInput("\x1b[B");
		card.handleInput(ENTER);
		await flush();
		await flush();
		expect(card.state()).toBe("settled");
		// Typing on the card goes to the prompt as a change to the requirements.
		expect(card.layout(150)).toBe("card");
		expect(card.layout(120)).toBe("fields");
	});

	test("C03: 'yes do that, …' after the chat offered a task opens C03's card, reading the offer and the reply together", async () => {
		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		const { start } = fakeStart();
		const asked: string[] = [];
		surface.attach(host, [
			taskCardPart({
				askToStart: () => "every",
				understand: (request) => {
					asked.push(request);
					return understandRequest(request, ports());
				},
				start: () => start,
			}),
		]);
		calls.editor =
			"why does upload.ts accept anonymous uploads at all? is anything stopping someone from hammering it?";
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false })).toBe(false);
		const offer = [
			"If you want this fixed, I can turn it into a task, for example:",
			"limit uploads to 10/min per signed-in user and 5/min per IP for anonymous ones,",
			"returning 429 with Retry-After.",
		].join("\n");
		surface.publishAgentEvent({
			type: "agent_end",
			messages: [
				{ role: "assistant", content: [{ type: "text", text: `Nothing limits it.\n\n${offer}` }] } as never,
			],
		});
		calls.editor = "yes do that, 10/min per user, 429 with retry-after, anonymous by IP";
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false })).toBe(true);
		await flush();
		await flush();
		const card = chat.find((each): each is TaskCard => each instanceof TaskCard)!;
		expect(card.layout(145)).toBe("card");
		expect(asked[0]).toContain(
			"limit uploads to 10/min per signed-in user and 5/min per IP for anonymous ones, returning 429",
		);
		expect(asked[0]).toContain(
			"returning 429 with Retry-After.; 10/min per user, 429 with retry-after, anonymous by IP",
		);
		expect(asked[0]).not.toContain("for example");
		// Without an offer, "yes" is just chat.
		const other = new ChatSurface();
		const second = fakeHost();
		other.attach(second.host, [
			taskCardPart({ askToStart: () => "every", understand: async () => ({}) as TaskDraft }),
		]);
		second.calls.editor = "yes thanks";
		expect(other.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false })).toBe(false);
	});

	test("at 80 columns nothing is wider than the terminal and the keys are shorter", async () => {
		const { card } = await openCard();
		const raw = card!.render(80);
		for (const line of raw) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		const text = plain(raw).join("\n");
		expect(text).toContain("R4  anonymous uploads are limited by IP");
		expect(plain(raw).find((line) => line.startsWith("?"))).toMatch(/Y yes {3}n no {3}c chat {3}e edit {3}q queue/u);
	});

	test("Y adds the task through the queue and starts its run; the card settles with the answer", async () => {
		const { card, added, runs, calls } = await openCard();
		card!.handleInput("Y");
		await flush();
		await flush();
		expect(added).toHaveLength(1);
		expect(added[0]?.requirements).toHaveLength(4);
		expect(runs()).toBe(1);
		expect(card!.state()).toBe("settled");
		expect(calls.refreshed).toBe(1);
		// Attached to this chat, the card folds to the request; the race block under it draws the steps (T08).
		expect(plain(card!.render(137))).toEqual([
			"",
			"› add rate limiting to @src/api/upload.ts, 10 req/min per user, 429 with retry-after",
		]);
	});

	test("q queues it without starting; n starts and sends nothing; c sends it to the chat; esc puts it back", async () => {
		const queued = await openCard();
		queued.card!.handleInput("q");
		await flush();
		await flush();
		expect(queued.added).toHaveLength(1);
		expect(queued.runs()).toBe(0);
		expect(plain(queued.card!.render(137)).join("\n")).toContain("○ Queued upload-limits, not started.");

		// 20 Nov 2026: no means no. Nothing is added or started, nothing goes to the chat, the words wait in the prompt.
		const no = await openCard();
		no.card!.handleInput("n");
		await flush();
		expect(no.added).toHaveLength(0);
		expect(no.runs()).toBe(0);
		expect(no.calls.editor).toBe(REQUEST);
		expect(no.calls.typed).toEqual([]);
		expect(no.card!.state()).toBe("settled");
		expect(plain(no.card!.render(137)).join("\n")).toContain(CANCELLED_LINE);

		// Sending it as a chat message is c, said on the card.
		const chat = await openCard();
		expect(plain(chat.card!.render(137)).join("\n")).toContain("c send as chat");
		chat.card!.handleInput("c");
		expect(chat.added).toHaveLength(0);
		expect(chat.calls.editor).toBe(REQUEST);
		expect(chat.calls.typed).toEqual(["\r"]);
		expect(plain(chat.card!.render(137)).join("\n")).toContain("Sent to the chat as you wrote it, not as a task.");

		const back = await openCard();
		back.card!.handleInput("\x1b");
		expect(back.added).toHaveLength(0);
		expect(back.calls.editor).toBe(REQUEST);
		expect(back.calls.typed).toEqual([]);
		expect(back.card!.state()).toBe("settled");
	});

	test("on Relay's models one agent is said once: the same model twice is one row, and the question says it", async () => {
		const draftWith = (retry: string) =>
			understandRequest(
				REQUEST,
				ports({
					agents: async () => [],
					relayModels: async () => ({ coder: "GLM-4.7", retry, reviewer: "Kimi K2.5" }),
				}),
			);
		const same = await draftWith("GLM-4.7");
		const sameRows = plain(fieldsView(same, 137));
		expect(sameRows.filter((row) => row.includes("Relay's own agent"))).toEqual([
			"  Route         relay          Relay's own agent, on GLM-4.7",
		]);
		expect(sameRows.join("\n")).toContain("? Start it with these requirements?");
		expect(sameRows.join("\n")).not.toContain("2 agents");
		// A different model trying again is a row of its own, and still one agent.
		const other = await draftWith("Kimi K2");
		const otherRows = plain(fieldsView(other, 137));
		expect(otherRows.filter((row) => row.includes("relay ") || row.includes("tries again"))).toEqual([
			"  Route         relay          Relay's own agent, on GLM-4.7",
			"                relay          Kimi K2 tries again only if a check fails",
		]);
		expect(otherRows.join("\n")).toContain("? Start it with these requirements?");
	});

	test("a hard task asks to start 2 agents, and says the second starts only if the first fails (D-116)", async () => {
		const hard: DraftPorts = {
			...ports(),
			agents: async () => [
				{ name: "claude", plan: "Claude Max" },
				{ name: "codex", plan: "ChatGPT Pro" },
			],
		};
		const understand = async (request: string) => {
			const draft = await understandRequest(request, hard);
			return {
				...draft,
				profile: { ...draft.profile, difficulty: "hard" as const },
				route: draftRoute(
					"hard",
					[
						{ name: "claude", plan: "Claude Max" },
						{ name: "codex", plan: "ChatGPT Pro" },
					],
					true,
				),
			};
		};
		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		const { start, runs } = fakeStart();
		surface.attach(host, [taskCardPart({ askToStart: () => "every", understand, start: () => start })]);
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		await flush();
		const card = chat[0] as TaskCard;
		const text = plain(card.render(110)).join("\n");
		expect(text).toMatch(/Route\s+codex\s+high effort\s+~10% of 5h\s+ChatGPT Pro/u);
		expect(text).toMatch(/\s+claude\s+opus\s+~15% of 5h\s+Claude Max/u);
		expect(text).toContain("a task pauses at 25% of a 5-hour window · the second only if the first fails");
		expect(text).toContain("? Start 2 agents with these requirements?");
		const handoff = plain(card.render(139)).join("\n");
		expect(handoff).toContain(
			"2 agents, one at a time · about 9 minutes · the second only if the first fails Relay's checks",
		);
		card.handleInput(ENTER);
		await flush();
		await flush();
		expect(runs()).toBe(1);
		expect(plain(card.render(137)).join("\n")).not.toContain("? Start 2 agents");
	});

	test("r says how the route is chosen, and nothing starts", async () => {
		const { card, added } = await openCard();
		card!.handleInput("r");
		expect(added).toHaveLength(0);
		expect(plain(card!.render(137)).join("\n")).toContain("The router picks the agents when the task starts");
	});

	test("e edits inline (T07): type, ⌫ on an empty line removes it, add a line, esc keeps the draft, ↵ saves and starts", async () => {
		const { card, added } = await openCard();
		card!.handleInput("e");
		expect(card!.state()).toBe("editing");
		let text = plain(card!.render(137)).join("\n");
		expect(text).toContain("editing · each line is one thing Relay will test itself, on a clean copy");
		expect(text).toContain("Agents haven't started. None of your plan has gone to code yet.");
		// R4: add ", 5 per minute".
		for (let index = 0; index < 3; index++) card!.handleInput("\x1b[B");
		card!.handleInput("\x1b[200~, 5 per minute\x1b[201~");
		// R3: empty it, then one more ⌫ removes the line.
		card!.handleInput("\x1b[A");
		for (let index = 0; index < "two users are limited independently".length + 1; index++) card!.handleInput("\x7f");
		// Move to "+ add a requirement" and type a new one.
		for (let index = 0; index < 5; index++) card!.handleInput("\x1b[B");
		for (const char of "files over 10 MB get 413") card!.handleInput(char);
		card!.handleInput("\x1b");
		expect(card!.state()).toBe("gate");
		const draft = card!.current()!;
		expect(draft.writtenBy).toBe("person");
		expect(draft.requirements.map((each) => each.text)).toEqual([
			"11th POST /api/upload in 60s from one user returns 429",
			"the 429 carries Retry-After between 1 and 60 seconds",
			"anonymous uploads are limited by IP, 5 per minute",
			"files over 10 MB get 413",
		]);
		// A changed inferred line is the person's.
		expect(draft.requirements[2]?.inferred).toBeUndefined();
		card!.handleInput("e");
		text = plain(card!.render(137)).join("\n");
		expect(text).toContain("? Start it with these requirements? e");
		card!.handleInput("\x1b[B");
		card!.handleInput("\x7f");
		expect(plain(card!.render(137)).join("\n")).toMatch(
			/changed {3}R2 {2}now the 429 carries Retry-After between 1 and 60 second$/mu,
		);
		card!.handleInput("s");
		card!.handleInput(ENTER);
		await flush();
		await flush();
		expect(added).toHaveLength(1);
		expect(added[0]?.writtenBy).toBe("person");
		expect(card!.state()).toBe("settled");
	});

	test("a card that cannot read the request puts the message back", async () => {
		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		surface.attach(host, [
			taskCardPart({
				askToStart: () => "every",
				understand: async () => {
					throw new Error("git is not installed");
				},
			}),
		]);
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		await flush();
		const card = chat[0] as TaskCard;
		expect(card.state()).toBe("failed");
		expect(calls.editor).toBe(REQUEST);
		expect(plain(card.render(100)).join("\n")).toContain("I couldn't read that as a task: git is not installed");
	});
});

describe("the queue ports, on a scratch repository", () => {
	const root = mkdtempSync(join(tmpdir(), "tc-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("add puts the task in the queue with the card's requirements, kept where Understand reuses them", async () => {
		const repo = join(root, "scriptonia");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		writeFileSync(join(repo, "README.md"), "hi\n");
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
		git("add", ".");
		git("commit", "-q", "-m", "first");
		const agentDir = join(root, "agent");
		const home = join(agentDir, "supervisor");
		let started: { repoPath: string; queueDir: string } | undefined;
		const start = queueStartPorts(repo, {
			agentDir,
			supervisorHome: home,
			startRun: async (input) => {
				started = input;
				return { logFile: join(input.queueDir, "runs", "unattended.log") };
			},
		});
		const draft = editDraft(await understandRequest(REQUEST, ports()), [
			"11th POST /api/upload in 60s from one user returns 429",
			"anonymous uploads are limited by IP",
		]);
		const added = await start.add(draft);
		expect(added.name).toBe("add-rate-limiting-to-src-api-upload-ts");

		const queues = execFileSync("find", [home, "-name", "queue.json"]).toString().trim().split("\n");
		expect(queues).toHaveLength(1);
		const queueDir = join(queues[0] ?? "", "..");
		const task = (await new QueueStore(queueDir).read()).tasks.find((each) => each.id === added.taskId)!;
		expect(task.status).toBe("queued");
		expect(task.brief).toBe(REQUEST);
		expect(task.doneCriteria).toEqual(draft.requirements.map((each) => each.text));

		const kept = await readUnderstanding(queueDir, added.taskId);
		expect(kept?.request).toBe(taskText(task));
		expect(kept?.writtenBy).toBe("person");
		expect(kept?.requirements).toEqual([
			{ id: "R1", text: "11th POST /api/upload in 60s from one user returns 429" },
			{ id: "R2", text: "anonymous uploads are limited by IP", inferred: { source: "src/api/upload.ts:4" } },
		]);
		expect(kept?.lessons).toEqual(["Redis only through lib/redis, never a client per upload request"]);

		expect(started).toBeUndefined();
		// The sign-in rule (D-71/D-81) holds a run on a machine nobody signed in on; adding was never refused.
		await start.run().catch((error: unknown) => expect(String(error)).toMatch(/sign/iu));
	});
});

describe("the card's choices behind the canvas (C03, T07)", () => {
	test("3. Just codex starts the first agent alone: the choice is kept for the run, which cuts the plan to it", async () => {
		const agents = [
			{ name: "claude" as const, plan: "Claude Max" },
			{ name: "codex" as const, plan: "ChatGPT Pro" },
		];
		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		const choices: Array<{ only?: string[] } | undefined> = [];
		const start: TaskStartPorts = {
			add: async (_draft, choice) => {
				choices.push(choice);
				return { taskId: "t1", name: "upload-limits" };
			},
			run: async () => "started",
		};
		const understand = async (request: string) => ({
			...(await understandRequest(request, ports())),
			route: draftRoute("hard", agents, true),
		});
		surface.attach(host, [taskCardPart({ askToStart: () => "every", understand, start: () => start })]);
		calls.editor = "what does upload.ts do?";
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		await flush();
		await flush();
		const card = chat.find((each): each is TaskCard => each instanceof TaskCard)!;
		const text = plain(card.render(145)).join("\n");
		expect(text).toContain("❯ 1. Yes, start both");
		expect(text).toContain("3. Just codex");
		card.handleInput("3");
		card.handleInput(ENTER);
		await flush();
		await flush();
		expect(choices).toEqual([{ only: ["codex"] }]);
		expect(plain(card.render(145)).join("\n")).not.toContain("Just codex");
		const plan = {
			arms: [
				{
					id: "a1",
					harness: "codex" as const,
					model: "default",
					strategy: "direct" as const,
					budgetUsd: 4,
					where: "local" as const,
				},
				{
					id: "a2",
					harness: "claude-code" as const,
					model: "default",
					strategy: "direct" as const,
					budgetUsd: 4,
					where: "local" as const,
				},
			],
			budgetUsd: 10,
			reason: "A hard feature.",
		};
		const cut = onlyAgents(plan, ["codex"]);
		expect(cut.arms.map((arm) => arm.harness)).toEqual(["codex"]);
		expect(cut.reason).toContain("You chose codex on the task card, so only it starts.");
		expect(onlyAgents(plan, ["relay"]).arms).toHaveLength(2);
	});

	test("C03: words typed on the card go to the prompt; ↵ there reads the task again with the change", async () => {
		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		const asked: string[] = [];
		surface.attach(host, [
			taskCardPart({
				askToStart: () => "every",
				understand: (request) => {
					asked.push(request);
					return understandRequest(request, ports());
				},
				start: () => fakeStart().start,
			}),
		]);
		calls.editor = "where is the upload route?";
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		await flush();
		await flush();
		const card = chat.find((each): each is TaskCard => each instanceof TaskCard)!;
		card.render(145);
		card.handleInput("x");
		expect(calls.typed).toEqual(["x"]);
		calls.editor = "files over 10 MB get 413";
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false })).toBe(true);
		await flush();
		await flush();
		expect(asked.at(-1)).toBe(`${REQUEST}. files over 10 MB get 413`);
		expect(card.state()).toBe("gate");
	});

	test("T07: a changed line is restated as a test, after a pause in typing", async () => {
		vi.useFakeTimers();
		try {
			const surface = new ChatSurface();
			const { host, chat, calls } = fakeHost();
			surface.attach(host, [
				taskCardPart({
					askToStart: () => "every",
					understand: (request) => understandRequest(request, ports()),
					start: () => fakeStart().start,
					check: async (requirement) =>
						`6th anonymous upload in 60s from one IP returns 429 (${requirement.length})`,
				}),
			]);
			calls.editor = REQUEST;
			surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
			await vi.advanceTimersByTimeAsync(1);
			const card = chat.find((each): each is TaskCard => each instanceof TaskCard)!;
			card.handleInput("e");
			for (let index = 0; index < 3; index++) card.handleInput("\x1b[B");
			card.handleInput("\x1b[200~, 5 per minute\x1b[201~");
			expect(plain(card.render(137)).join("\n")).not.toContain("checked");
			await vi.advanceTimersByTimeAsync(700);
			const text = plain(card.render(137)).join("\n");
			expect(text).toMatch(/changed {3}R4 {2}now anonymous uploads are limited by IP, 5 per minute/u);
			expect(text).toMatch(/checked {3}R4 is still testable: 6th anonymous upload in 60s from one IP returns 429/u);
			// ctrl+g hands the list to the prompt's editor key; ↵ in the prompt brings it back.
			card.handleInput("\x07");
			expect(calls.typed.at(-1)).toBe("\x07");
			calls.editor = "R1 one\nR2 two";
			surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
			expect(plain(card.render(137)).join("\n")).toMatch(/R2 {2}two/u);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("a folder that is not ready for a task (1 Nov 2026: git's raw 'ambiguous argument HEAD')", () => {
	async function openWith(issue: RepoIssue | undefined) {
		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		const added: TaskDraft[] = [];
		const fixed: RepoIssue[] = [];
		let current = issue;
		const start: TaskStartPorts = {
			add: async (draft) => {
				added.push(draft);
				return { taskId: "t1", name: "upload-limits" };
			},
			run: async () => "started",
			preflight: async () => (current ? { issue: current, notes: [] } : { notes: [] }),
			fix: async (each) => {
				fixed.push(each);
				current = undefined;
			},
		};
		surface.attach(host, [
			taskCardPart({
				askToStart: () => "every",
				understand: (request) => understandRequest(request, ports()),
				start: () => start,
			}),
		]);
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		await flush();
		await flush();
		const card = chat.find((each): each is TaskCard => each instanceof TaskCard)!;
		return { card, added, fixed, calls };
	}

	test("no commits: one sentence and its key, never git's words; c makes the first commit, then the task starts", async () => {
		const { card, added, fixed } = await openWith({ kind: "no-commits" });
		card.handleInput(ENTER);
		await flush();
		expect(card.state()).toBe("not-ready");
		expect(added).toEqual([]);
		const text = plain(card.render(137)).join("\n");
		expect(text).toContain("This repo has no commits yet. Relay works from your last commit.");
		expect(text).not.toMatch(/fatal|ambiguous|rev-parse/u);
		expect(card.promptRow(137) ?? text).toContain("c make a first commit of what's here");
		// Any other key changes nothing: never a commit without the key.
		card.handleInput("x");
		await flush();
		expect(fixed).toEqual([]);
		card.handleInput("c");
		await flush();
		await flush();
		expect(fixed).toEqual([{ kind: "no-commits" }]);
		expect(added).toHaveLength(1);
	});

	test("y, yes and Enter after the card's y (the founder's habit) say which key commits, and never commit", async () => {
		const { card, added, fixed } = await openWith({ kind: "no-commits" });
		card.handleInput("y");
		await flush();
		expect(card.state()).toBe("not-ready");
		for (const key of ["y", "e", "s", ENTER]) card.handleInput(key);
		await flush();
		expect(fixed).toEqual([]);
		expect(added).toEqual([]);
		expect(plain(card.render(137)).join("\n")).toContain(
			"Press c to make a first commit of what's here, or esc to go back.",
		);
	});

	test("typed answers reach the not-ready sentence: commit (or c) fixes, no goes back, yes points at the key", async () => {
		const first = await openWith({ kind: "no-commits" });
		first.card.handleInput(ENTER);
		await flush();
		const keys = first.card.answerKeys();
		expect(keys).toEqual(
			expect.arrayContaining([
				{ key: "c", words: ["commit"] },
				{ key: "y", yes: true },
				{ key: "n", no: true },
			]),
		);
		first.card.answer("n");
		expect(first.card.state()).toBe("gate");
		expect(first.fixed).toEqual([]);
		const second = await openWith({ kind: "no-commits" });
		second.card.handleInput(ENTER);
		await flush();
		second.card.answer("c");
		await flush();
		await flush();
		expect(second.fixed).toEqual([{ kind: "no-commits" }]);
		expect(second.added).toHaveLength(1);
	});

	test('"yes" typed fast while the folder is checked starts the task once, requirements untouched (was: "rows", twice)', async () => {
		const { card, added } = await openWith(undefined);
		const before = card.current()?.requirements.map((each) => each.text);
		for (const key of ["y", "e", "s", ENTER]) card.handleInput(key);
		await flush();
		await flush();
		await flush();
		expect(added).toHaveLength(1);
		expect(added[0]?.requirements.map((each) => each.text)).toEqual(before);
	});

	test("Esc goes back to the card, untouched", async () => {
		const { card, added, fixed } = await openWith({ kind: "not-git" });
		card.handleInput(ENTER);
		await flush();
		expect(card.state()).toBe("not-ready");
		card.handleInput("\x1b");
		expect(card.state()).toBe("gate");
		expect(fixed).toEqual([]);
		expect(added).toEqual([]);
	});

	test("uncommitted changes only ask: Enter starts from the last commit anyway", async () => {
		const { card, added, fixed } = await openWith({ kind: "dirty", files: 3 });
		card.handleInput(ENTER);
		await flush();
		expect(plain(card.render(137)).join("\n")).toContain("You have 3 uncommitted changes.");
		card.handleInput(ENTER);
		await flush();
		await flush();
		expect(fixed).toEqual([]);
		expect(added).toHaveLength(1);
	});

	test("a detached HEAD has no key: it says what to type", async () => {
		const { card } = await openWith({ kind: "detached" });
		card.handleInput(ENTER);
		await flush();
		const text = [...plain(card.render(137)), card.promptRow(137) ?? ""].join("\n");
		expect(text).toContain("Switch to a branch (git switch main), then start again.");
		expect(stripAnsi(card.promptRow(137) ?? "")).toBe("esc back");
	});
});

describe("starting on its own (6 Nov 2026)", () => {
	async function openWith(ask: "never" | "hard" | "every") {
		const surface = new ChatSurface();
		const { host, chat, calls } = fakeHost();
		const { start, added, runs } = fakeStart();
		surface.attach(host, [
			taskCardPart({
				askToStart: () => ask,
				understand: (request) => understandRequest(request, ports()),
				start: () => start,
			}),
		]);
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		for (let i = 0; i < 6; i++) await flush();
		const card = chat.find((each): each is TaskCard => each instanceof TaskCard);
		return { card, calls, added, runs };
	}

	test("never: the requirements are shown and the task starts with no key pressed", async () => {
		const { card, calls, added, runs } = await openWith("never");
		expect(card?.state()).toBe("settled");
		expect(added).toHaveLength(1);
		expect(runs()).toBe(1);
		// The keyboard stays with the prompt: nothing waits for an answer.
		expect(calls.focused).toBe("editor");
		const shown = stripAnsi((card?.render(137) ?? []).join("\n"));
		expect(shown).toContain("R1");
		expect(shown).toContain("Started upload-limits");
		expect(shown).toContain("Started on its own · /stop upload-limits stops it");
		expect(shown).not.toContain("? Start");
	});

	test("every: the card still asks, and nothing is added until yes", async () => {
		const { card, added } = await openWith("every");
		expect(card?.state()).toBe("gate");
		expect(added).toHaveLength(0);
	});
});
