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
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readUnderstanding } from "../src/core/meta/understand/understanding.js";
import { taskText } from "../src/core/queue/task-text.js";
import {
	type DraftPorts,
	draftRoute,
	editDraft,
	looksLikeTask,
	requirementChanges,
	requirementsFromRequest,
	type TaskDraft,
	titleOf,
	understandRequest,
} from "../src/core/tasks/draft.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
import { TaskCard, taskCardPart } from "../src/modes/interactive/components/task-card.js";
import { queueStartPorts, type TaskStartPorts } from "../src/modes/interactive/components/task-card-ports.js";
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
			{ agent: "codex", plan: { provider: "codex", name: "ChatGPT Pro" }, estimatePct: 10 },
			{ agent: "claude", plan: { provider: "claude", name: "Claude Max" }, estimatePct: 15 },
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
		taskCardPart({ understand: (request) => understandRequest(request, draftPorts), start: () => start }),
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
		expect(left()).toBe("not started, your call");
		opened.card!.handleInput("e");
		expect(left()).toBe("editing requirements");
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
		surface.attach(host, [taskCardPart({ understand: async () => ({}) as TaskDraft })]);
		calls.editor = REQUEST;
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: true })).toBe(false);
		calls.editor = "add a limit to @src/api/up";
		expect(surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false })).toBe(false);
	});

	test("the card at 137 columns: C03/T06's fields, inferred mark with file:line, plan % route, the one question", async () => {
		const { card } = await openCard();
		const lines = plain(card!.render(137));
		const text = lines.join("\n");
		expect(text).toContain("● That's a task. Here's how I read it — Relay itself will test exactly these 4 things");
		expect(text).toContain("Understood in 3s · Read src/api/upload.ts");
		expect(text).toContain("Task add-rate-limiting-to-src-api-upload-ts");
		expect(text).toMatch(/Kind\s+feature/u);
		expect(text).toMatch(/History\s+2 similar tasks in this repo · 1 proven/u);
		expect(text).toMatch(/Lesson\s+Redis only through lib\/redis/u);
		expect(text).toMatch(/R4\s+anonymous uploads are limited by IP\s+inferred · src\/api\/upload\.ts:4/u);
		expect(text).toMatch(/Assumed\s+store is Redis/u);
		expect(text).toMatch(/Route\s+codex\s+~\d+% of 5h\s+ChatGPT Pro/u);
		expect(text).toContain("up to 25% of a 5-hour window");
		expect(text).toContain("keeps 20% of each weekly limit for you");
		expect(text).not.toContain("$");
		const question = lines.find((line) => line.startsWith("?"));
		expect(question).toMatch(/Y yes {3}n keep chatting {3}e edit requirements {3}r change route {3}q queue it/u);
		for (const line of card!.render(137)) expect(visibleWidth(line)).toBeLessThanOrEqual(137);
	});

	test("at 80 columns nothing is wider than the terminal, requirements wrap rather than cut, the keys are shorter", async () => {
		const { card } = await openCard();
		const raw = card!.render(80);
		for (const line of raw) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		const text = plain(raw).join("\n");
		expect(text).toContain("inferred · src/api/upload.ts:4");
		expect(text).toContain("11th POST /api/upload in 60s from one user returns 429");
		expect(plain(raw).find((line) => line.startsWith("?"))).toMatch(/Y yes {3}n no {3}e edit {3}r route {3}q queue/u);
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
		const text = plain(card!.render(137)).join("\n");
		expect(text).toContain("● Started upload-limits · codex · attached to this chat · /watch upload-limits");
		expect(text).not.toMatch(/^\? Start/mu);
	});

	test("q queues it without starting; n sends the message to the chat as it was; esc puts it back in the prompt", async () => {
		const queued = await openCard();
		queued.card!.handleInput("q");
		await flush();
		await flush();
		expect(queued.added).toHaveLength(1);
		expect(queued.runs()).toBe(0);
		expect(plain(queued.card!.render(137)).join("\n")).toContain("○ Queued upload-limits, not started.");

		const no = await openCard();
		no.card!.handleInput("n");
		expect(no.added).toHaveLength(0);
		expect(no.calls.editor).toBe(REQUEST);
		expect(no.calls.typed).toEqual(["\r"]);

		const back = await openCard();
		back.card!.handleInput("\x1b");
		expect(back.added).toHaveLength(0);
		expect(back.calls.editor).toBe(REQUEST);
		expect(back.calls.typed).toEqual([]);
		expect(back.card!.state()).toBe("settled");
	});

	test("a hard task asks to start 2 agents, and says the first proven stops the other", async () => {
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
		surface.attach(host, [taskCardPart({ understand, start: () => start })]);
		calls.editor = REQUEST;
		surface.dispatchKey(ENTER, { editorFocused: true, editorEmpty: false, streaming: false });
		await flush();
		const card = chat[0] as TaskCard;
		const text = plain(card.render(137)).join("\n");
		expect(text).toMatch(/Route\s+codex\s+~10% of 5h\s+ChatGPT Pro/u);
		expect(text).toMatch(/\s+claude\s+~15% of 5h\s+Claude Max/u);
		expect(text).toContain("up to 25% of a 5-hour window each, then it pauses · the first proven stops the other");
		expect(text).toContain("? Start 2 agents with these requirements?");
		card.handleInput(ENTER);
		await flush();
		await flush();
		expect(runs()).toBe(1);
		expect(plain(card.render(137)).join("\n")).toContain(
			"● Started upload-limits · 2 agents · attached to this chat",
		);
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
		text = plain(card!.render(137)).join("\n");
		expect(text).toContain("● Your requirements. Relay itself will test exactly these 4 things");
		expect(text).toMatch(/changed\s+R3 {2}now: anonymous uploads are limited by IP, 5 per minute/u);
		card!.handleInput("e");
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
