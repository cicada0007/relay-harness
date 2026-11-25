/**
 * C-c (wave 2): the live arm blocks above the prompt (C04, T08), their keys (s, w, ctrl+o, ^D), C05's transcript overlay,
 * and the board reading each worked task's own log (E1), against the canvas fixtures and a fake running log.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	QueueStore,
	queueDirFor,
	resolveRepoIdentity,
	TaskLog,
	type TaskLogDraft,
	type TaskLogEntry,
} from "@relay/supervisor";
import { type Component, setMotionMode, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { queueTaskPorts } from "../src/cli/task-ports.js";
import type { TaskBoard } from "../src/cli/task-verbs.js";
import type { TaskView } from "../src/core/tasks/view.js";
import {
	ArmBlocks,
	armBlocksPart,
	askerOf,
	isParked,
	latestAttemptLines,
	relayChecking,
	rowState,
	workedTaskOf,
	workedTasks,
} from "../src/modes/interactive/components/arm-blocks.js";
import type { ArmTranscript } from "../src/modes/interactive/components/arm-transcript.js";
import {
	ChatSurface,
	type ChatSurfaceHost,
	type KeyContext,
	LIVE_REGION_MAX_ROWS,
	LiveRegionComponent,
} from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
import { armBlockRows } from "../src/modes/interactive/components/race-block.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { issue230, pr231, RACE_START, uploadLimitsRacing } from "./fixtures/task-views.js";

const MINUTE = 60_000;
const at = (minutes: number, seconds = 0) => RACE_START + minutes * MINUTE + seconds * 1000;
const NOW = at(4, 12);
const ID = "upload-limits";

/** upload-limits' log: an earlier attempt, then the race under way (C04). */
function raceLog(extra: TaskLogDraft[] = []): TaskLogEntry[] {
	const drafts: Array<TaskLogDraft & { at: number }> = [
		{ actor: "relay", at: at(-30), attempt: 1, kind: "state", state: "running" },
		{ actor: "codex", at: at(-29), attempt: 1, kind: "edit", path: "src/old-attempt.ts", added: 3 },
		{ actor: "relay", at: at(-20), attempt: 1, kind: "state", state: "stopped", reason: "no tests ran" },
		{ actor: "relay", at: at(0), attempt: 2, kind: "state", state: "running", reason: "attempt 2" },
		{ actor: "codex", at: at(0), attempt: 2, arm: "a1", kind: "start", model: "gpt-6.1-sol", sandbox: "a" },
		{ actor: "claude", at: at(0), attempt: 2, arm: "a2", kind: "start", model: "opus-5.5", sandbox: "b" },
		{ actor: "codex", at: at(0, 40), attempt: 2, kind: "plan", index: 2, of: 6, text: "reading the upload route" },
		{ actor: "codex", at: at(1, 10), attempt: 2, kind: "edit", path: "src/lib/ratelimit.ts", write: true, added: 36 },
		{ actor: "claude", at: at(1, 30), attempt: 2, kind: "edit", path: "src/lib/ratelimit.ts", added: 41, removed: 0 },
		{ actor: "codex", at: at(2, 5), attempt: 2, kind: "edit", path: "src/middleware/rateLimit.ts", added: 21 },
		{ actor: "claude", at: at(2, 40), attempt: 2, kind: "plan", index: 3, of: 7, text: "writing the test for R2" },
		{
			actor: "codex",
			at: at(3, 0),
			attempt: 2,
			kind: "plan",
			index: 4,
			of: 6,
			text: "running the API tests for R1–R3",
		},
		{
			actor: "codex",
			at: at(3, 34),
			attempt: 2,
			kind: "run",
			command: "pnpm test tests/api",
			exitCode: 0,
			summary: "14 passed",
			claim: true,
		},
		{ actor: "codex", at: at(3, 40), attempt: 2, kind: "tokens", tokens: 31_200 },
		{ actor: "claude", at: at(3, 50), attempt: 2, kind: "tokens", tokens: 27_900 },
	];
	return [...drafts, ...extra].map(
		(draft, index) => ({ seq: index + 1, taskId: ID, at: NOW, ...draft }) as unknown as TaskLogEntry,
	);
}

function board(views: TaskView[] = [uploadLimitsRacing], log: TaskLogEntry[] = raceLog()): TaskBoard {
	return { repo: "scriptonia", views, logs: { [ID]: log } };
}

function fakeHost(size: { columns: number; rows: number } = { columns: 137, rows: 40 }) {
	let now = NOW;
	const calls = {
		verbs: [] as string[],
		typed: [] as string[],
		overlays: [] as Component[],
		hidden: 0,
		focusedEditor: 0,
	};
	const host: ChatSurfaceHost = {
		requestRender: () => {},
		columns: () => size.columns,
		rows: () => size.rows,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => now,
		board: () => undefined,
		refreshBoard: async () => undefined,
		appendToChat: () => {},
		isLatestInChat: () => true,
		focus: () => {},
		focusEditor: () => {
			calls.focusedEditor += 1;
		},
		editorText: () => "",
		setEditorText: () => {},
		typeIntoEditor: (data) => calls.typed.push(data),
		openUrl: () => {},
		runTaskVerb: async (verb, args) => {
			calls.verbs.push(`${verb} ${args ?? ""}`.trim());
		},
		showOverlay: (component) => {
			calls.overlays.push(component);
			return {
				hide: () => {
					calls.hidden += 1;
				},
				setHidden: () => {},
				isHidden: () => false,
				focus: () => {},
				unfocus: () => {},
				isFocused: () => true,
			};
		},
		showStatus: () => {},
		isStreaming: () => false,
	};
	return { host, calls, setNow: (value: number) => (now = value) };
}

const EMPTY: KeyContext = { editorFocused: true, editorEmpty: true, streaming: false };
const TYPING: KeyContext = { editorFocused: true, editorEmpty: false, streaming: false };
const plain = (lines: string[]) => lines.map((line) => stripAnsi(line));

beforeAll(() => {
	initTheme("relay");
});

afterEach(() => {
	setMotionMode("full");
});

describe("the agents of a worked task, from its view and its log", () => {
	test("reads only the latest attempt", () => {
		const lines = latestAttemptLines(raceLog(), ID);
		expect(lines[0]).toMatchObject({ kind: "state", attempt: 2 });
		expect(lines.some((entry) => entry.kind === "edit" && entry.path === "src/old-attempt.ts")).toBe(false);
	});

	test("folds each agent's own edits and commands, and keeps its test count a claim", () => {
		const task = workedTaskOf(uploadLimitsRacing, raceLog());
		expect(task.arms.map((activity) => activity.arm.name)).toEqual(["codex", "claude"]);
		const codex = task.arms[0]!;
		expect(codex.startedAt).toBe(at(0));
		expect(codex.tools.map((tool) => `${tool.verb} ${tool.target} ${tool.detail ?? ""}`.trim())).toEqual([
			"Write src/lib/ratelimit.ts +36",
			"Edit src/middleware/rateLimit.ts +21 −0",
			"Bash pnpm test tests/api 14 passed · its own run, Relay runs the tests again",
		]);
		expect(task.arms[1]!.tools).toHaveLength(1);
	});

	test('names the model its start resolved, never the route\'s "default"', () => {
		const routed: TaskView = {
			...uploadLimitsRacing,
			arms: uploadLimitsRacing.arms.map((arm) => (arm.name === "claude" ? { ...arm, model: "default" } : arm)),
		};
		const task = workedTaskOf(routed, raceLog());
		expect(task.arms.map((activity) => activity.arm.model)).toEqual(["gpt-6.1-sol", "opus-5.5"]);
		// A model nothing resolved is left out of the block's head rather than shown as "default".
		const { host } = fakeHost({ columns: 140, rows: 44 });
		const added: Component[] = [];
		const blocks = new ArmBlocks({ ...host, appendToChat: (component) => added.push(component) });
		// The race starts after the chat opened (one already worked then is Home's to show).
		blocks.setBoard({ repo: "scriptonia", views: [] });
		blocks.setBoard(
			board(
				[routed],
				raceLog().filter((entry) => entry.kind !== "start"),
			),
		);
		const text = plain(added[0]?.render(140) ?? []).join("\n");
		blocks.dispose();
		expect(text).toContain(" claude  your Claude plan");
		// §6: never a sandbox's letter.
		expect(text).not.toContain("sandbox");
		expect(text).not.toContain("default");
	});

	test("takes the agents from the log when the view has none yet, and Relay's own worker as the relay agent", () => {
		const bare: TaskView = { ...uploadLimitsRacing, arms: [] };
		const fromLog = workedTaskOf(bare, raceLog());
		expect(fromLog.arms.map((activity) => [activity.arm.name, activity.arm.model, activity.arm.step?.index])).toEqual(
			[
				["codex", "gpt-6.1-sol", 4],
				["claude", "opus-5.5", 3],
			],
		);
		const worker = workedTaskOf(bare, [
			{ seq: 1, at: at(0), taskId: ID, actor: "relay", attempt: 1, kind: "state", state: "running" },
			{ seq: 2, at: at(1), taskId: ID, actor: "relay", attempt: 1, kind: "edit", path: "src/a.ts", added: 2 },
			{
				seq: 3,
				at: at(2),
				taskId: ID,
				actor: "relay",
				kind: "check",
				name: "pnpm test",
				check: "project",
				passed: true,
			},
		]);
		expect(worker.arms.map((activity) => activity.arm.name)).toEqual(["relay"]);
		expect(worker.arms[0]!.tools).toHaveLength(1);
		expect(worker.relay.map((entry) => entry.kind)).toEqual(["state", "check"]);
	});

	test("a task with a parked question keeps its block while its other agents work (C06)", () => {
		const both = { ...issue230, arms: [...issue230.arms, { ...issue230.arms[0]!, name: "codex", sandbox: "b" }] };
		expect(workedTasks({ repo: "scriptonia", views: [both] }).map((task) => task.view.id)).toEqual(["230"]);
	});

	test("a task whose only agent parked a question is not working: no spinner, no Working (spec §3, C06)", () => {
		expect(workedTasks({ repo: "scriptonia", views: [issue230] })).toEqual([]);
		expect(askerOf(issue230)).toBe("claude");
		expect(isParked(issue230, issue230.arms[0]!)).toBe(true);
	});

	test("the asker's row says it waits on you, static, while the other agent works (T08, C06)", () => {
		const both = {
			...issue230,
			arms: [...issue230.arms, { ...issue230.arms[0]!, name: "codex", sandbox: "b", plan: undefined }],
		};
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard({ repo: "scriptonia", views: [both] });
		const text = plain(blocks.render(137)).join("\n");
		expect(text).toContain(`claude         ? needs your answer "${issue230.question!.text}"`);
		expect(text).toMatch(/codex {10}\S Working/u);
		// C04 (tall terminals): the line above the prompt counts only the agent still working.
		const tall = fakeHost({ columns: 140, rows: 44 });
		const c04 = new ArmBlocks(tall.host, { afterExit: () => {} });
		c04.setBoard({ repo: "scriptonia", views: [both] });
		expect(plain(c04.render(140)).join("\n")).toMatch(/\S Working on #230 · 1 agent /u);
	});

	test("a lane names its model as rows do, and a said-done agent under check reads Verifying, whole (C04, T10)", () => {
		const task = workedTaskOf(
			{
				...uploadLimitsRacing,
				arms: uploadLimitsRacing.arms.map((arm) =>
					arm.name === "claude"
						? { ...arm, model: "claude-opus-5-5" }
						: {
								...arm,
								phase: "said-done" as const,
								checks: [
									{ name: "Reproduce", kind: "reproduce" as const, passed: true },
									{ name: "pnpm test", kind: "project" as const, passed: null },
								],
							},
				),
			},
			undefined,
		);
		const claude = task.arms.find((activity) => activity.arm.name === "claude")!;
		expect(plain(armBlockRows(claude, NOW, 0, 0)).join("\n")).toContain("claude  opus-5.5 · ");
		const codex = task.arms.find((activity) => activity.arm.name === "codex")!;
		// One wording for the whole phase (TUI craft spec §6): "Checking the work…", never "Verifying".
		expect(rowState(codex, NOW)).toEqual({ word: "Checking the work…", moving: true, stalled: false });
	});

	test("a stalled agent's word is never cut in the racing rows (M02: no output for 1m30s)", () => {
		const view = {
			...uploadLimitsRacing,
			arms: uploadLimitsRacing.arms.map((arm) =>
				arm.name === "codex" ? { ...arm, phase: "said-done" as const } : { ...arm, phase: "stalled" as const },
			),
		};
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard({ repo: "scriptonia", views: [view] });
		const text = plain(blocks.render(137)).join("\n");
		expect(text).toMatch(/claude +◌ no output( for \S+)? {2}/u);
		expect(text).not.toContain("no output …");
	});

	test("while Relay checks every attempt, the verifying card has the task's only live line (C07, T12)", () => {
		const checking = {
			...pr231,
			state: "running" as const,
			phase: "verifying" as const,
			arms: pr231.arms.map((arm) => ({ ...arm, ended: undefined, phase: "said-done" as const })),
		};
		expect(relayChecking(checking)).toBe(true);
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard({ repo: "scriptonia", views: [] });
		blocks.setBoard({ repo: "scriptonia", views: [checking] });
		expect(blocks.worked()).toEqual([]);
		// Already being checked when the chat opened: no card came for it, so its lines stay.
		const opened = new ArmBlocks(fakeHost().host, { afterExit: () => {} });
		opened.setBoard({ repo: "scriptonia", views: [checking] });
		expect(opened.worked().map((task) => task.view.id)).toEqual([checking.id]);
	});

	test("only tasks being worked have blocks, the newest start first", () => {
		const older: TaskView = {
			...uploadLimitsRacing,
			id: "search-index",
			name: "search-index",
			times: { ...uploadLimitsRacing.times, startedAt: at(-10) },
		};
		const tasks = workedTasks({ repo: "scriptonia", views: [older, pr231, uploadLimitsRacing] });
		expect(tasks.map((task) => task.view.id)).toEqual([ID, "search-index"]);
		expect(workedTasks(undefined)).toEqual([]);
	});
});

describe("the live arm blocks", () => {
	test("T08 at 137×40: the task's line, a row per agent, and the keys; nothing in the chat drawn there", () => {
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		const lines = plain(blocks.render(137));
		expect(lines[1]).toMatch(/^upload-limits {2}. Working 4m 12s · Claude 5% · ChatGPT 4% of 5h · esc to interrupt/u);
		// Token counts only on request (§1.6), and the plan constant's rule in §6's short form.
		expect(lines.join("\n")).not.toMatch(/\btok\b/u);
		expect(lines[1]).toContain("pauses at 25% of 5h");
		expect(lines[3]).toMatch(/^ {2}codex {10}. Working/u);
		expect(lines.at(-1)).toBe("s stop an agent   w watch   ctrl+o full transcript   ^D detach");
		expect(lines.length).toBeLessThanOrEqual(LIVE_REGION_MAX_ROWS);
	});

	test("C04 at 140×44: one working line above the prompt, and the agents' block put in the chat once", () => {
		const { host } = fakeHost({ columns: 140, rows: 44 });
		const added: Component[] = [];
		const blocks = new ArmBlocks(
			{ ...host, appendToChat: (component) => added.push(component) },
			{ afterExit: () => {} },
		);
		// The race starts after the chat opened (one already worked then is Home's to show).
		blocks.setBoard({ repo: "scriptonia", views: [] });
		blocks.setBoard(board());
		blocks.setBoard(board());
		expect(added).toHaveLength(1);
		expect(plain(blocks.render(140))).toEqual([
			"",
			expect.stringMatching(
				/^. Working on upload-limits · 2 agents 4m 12s · Claude 5% · ChatGPT 4% of 5h · esc to interrupt$/u,
			),
		]);
		const block = plain(added[0]!.render(140));
		expect(block[1]).toMatch(/^● Task upload-limits/u);
		expect(block[2]).toMatch(/^● Started 2 agents on this (laptop|machine), each in its own copy of /u);
		expect(block.some((line) => line.startsWith("│  codex  gpt-6.1-sol · your ChatGPT plan · 4% of 5h"))).toBe(true);
	});

	test("T23 at 80×24: rows drop their columns from the right, nothing wider than 80", () => {
		const { host } = fakeHost({ columns: 80, rows: 24 });
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		for (const line of blocks.render(80)) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});

	test("draws nothing while nothing is worked", () => {
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board([pr231]));
		expect(blocks.render(137)).toEqual([]);
	});

	test("reduced motion draws ● and the timers keep counting (M01)", () => {
		setMotionMode("reduced");
		const { host, setNow } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		expect(plain(blocks.render(137))[1]).toContain("● Working 4m 12s");
		setNow(NOW + 5000);
		expect(plain(blocks.render(137))[1]).toContain("● Working 4m 17s");
	});
});

describe("the keys while a task is worked", () => {
	test("w then ↵ watches; w then any other key is typing, kept as written", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		expect(blocks.handleKey("w", EMPTY)).toBe(true);
		expect(blocks.handleKey("\r", EMPTY)).toBe(true);
		expect(calls.verbs).toEqual(["watch upload-limits"]);
		expect(blocks.handleKey("w", EMPTY)).toBe(true);
		expect(blocks.handleKey("h", EMPTY)).toBe(true);
		expect(calls.typed).toEqual(["w", "h"]);
	});

	test("letters typed into a sentence stay the sentence's, and nothing is taken while nothing is worked", () => {
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		expect(blocks.handleKey("s", TYPING)).toBe(false);
		blocks.setBoard(board([pr231]));
		expect(blocks.handleKey("s", EMPTY)).toBe(false);
	});

	test("esc on an empty prompt asks which agent to stop, and esc again cancels", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		expect(blocks.handleKey("\x1b", EMPTY)).toBe(true);
		expect(plain(blocks.render(137)).join("\n")).toContain("Stop which agent?");
		expect(blocks.handleKey("\x1b", EMPTY)).toBe(true);
		expect(blocks.pendingKind()).toBeUndefined();
		expect(calls.verbs).toEqual([]);
	});

	test("the first ^D puts the walk-away card in the chat and stays; the second leaves and the shell is told", () => {
		const { host } = fakeHost();
		const added: Component[] = [];
		const notes: string[] = [];
		const card: Component = { render: () => ["4 tasks"], invalidate: () => {} };
		const blocks = new ArmBlocks(
			{ ...host, appendToChat: (component) => added.push(component) },
			{ afterExit: (text) => notes.push(text), walkAway: () => card },
		);
		blocks.setBoard(board());
		expect(blocks.handleKey("\x04", EMPTY)).toBe(true);
		expect(added).toContain(card);
		expect(blocks.awayShown()).toBe(true);
		expect(blocks.render(137)).toEqual([]);
		expect(blocks.handleKey("\x04", EMPTY)).toBe(false);
		blocks.dispose();
		expect(stripAnsi(notes[0] ?? "")).toBe(
			"^D\nDetached. Both agents keep running on this machine, even if you close this terminal. Leave it plugged in; Relay keeps it awake.\n" +
				"You'll hear only when a task needs you, is done, stops, or hits a limit: bell and desktop, naming the task and agent.\n",
		);
	});

	test("closing the chat without ^D says nothing", () => {
		const { host } = fakeHost();
		const notes: string[] = [];
		const blocks = new ArmBlocks(host, { afterExit: (text) => notes.push(text) });
		blocks.setBoard(board());
		blocks.dispose();
		expect(notes).toEqual([]);
	});
});

describe("C05: one agent's transcript (ctrl+o)", () => {
	test("ctrl+o opens it full screen on the first working agent; ctrl+] then d gives the prompt back", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		expect(blocks.handleKey("\x0f", EMPTY)).toBe(true);
		expect(blocks.transcriptOpen()).toBe(true);
		const view = calls.overlays[0] as ArmTranscript;
		expect(view.render(137)).toHaveLength(40);
		view.handleInput("\x1d");
		view.handleInput("d");
		expect(view.isClosed).toBe(true);
		expect(blocks.transcriptOpen()).toBe(false);
		expect(calls.focusedEditor).toBeGreaterThan(0);
	});

	test("→ moves to the next agent, then to Relay's proof", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host, { afterExit: () => {} });
		blocks.setBoard(board());
		blocks.openTranscript();
		const view = calls.overlays[0] as ArmTranscript;
		expect(view.selected()).toBe(0);
		view.handleInput("\x1b[C");
		expect(view.selected()).toBe(1);
		view.handleInput("\x1b[C");
		expect(view.selected()).toBe(2);
		expect(plain(view.render(137))[1]).toContain(" checks ");
	});
});

describe("the part on the chat surface", () => {
	test("is registered, draws in the live region and takes its keys through the surface", () => {
		expect(CHAT_SURFACE_PARTS.some((part) => part.id === "arm-blocks")).toBe(true);
		const surface = new ChatSurface();
		const { host, calls } = fakeHost();
		surface.attach(host, [armBlocksPart({ afterExit: () => {} })]);
		surface.publishBoard(board());
		const region = plain(new LiveRegionComponent(surface).render(137));
		expect(region[1]).toMatch(/^upload-limits {2}. Working/u);
		expect(surface.dispatchKey("s", EMPTY)).toBe(true);
		expect(surface.dispatchKey("y", EMPTY)).toBe(true);
		expect(calls.verbs).toEqual(["stop upload-limits codex"]);
		expect(surface.dispatchKey("s", TYPING)).toBe(false);
		surface.dispose();
		expect(new LiveRegionComponent(surface).render(137)).toEqual([]);
	});
});

describe("the board reads each worked task's own log (E1)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
		delete process.env.RELAY_CODING_AGENT_DIR;
	});

	test("a running task's agents come with their step, tokens and tool lines; a task at rest is not read", async () => {
		const root = mkdtempSync(join(tmpdir(), "armb-"));
		dirs.push(root);
		const repo = join(root, "scriptonia");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		process.env.RELAY_CODING_AGENT_DIR = join(root, "agent");
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(join(root, "agent", "supervisor"), identity);
		const store = await QueueStore.init(dir, { repo: identity, baseBranch: "main" });
		const running = await store.addTask({ title: "upload-limits", brief: "Rate limit uploads" });
		const resting = await store.addTask({ title: "export-tz", brief: "Export timezones" });
		await store.update(running.task.id, (task) => {
			task.status = "running";
			task.startedAt = at(0);
		});
		const log = new TaskLog(dir, running.task.id);
		const restingLog = new TaskLog(dir, resting.task.id);
		await restingLog.append({ actor: "relay", at: at(0), kind: "state", state: "queued" });
		await log.append({ actor: "relay", at: at(0), attempt: 1, kind: "state", state: "running" });
		await log.append({ actor: "codex", at: at(0), attempt: 1, arm: "a1", kind: "start", model: "gpt-6.1-sol" });
		await log.append({ actor: "codex", at: at(1), attempt: 1, kind: "plan", index: 2, of: 5, text: "writing it" });
		await log.append({ actor: "codex", at: at(2), attempt: 1, kind: "edit", path: "src/a.ts", added: 4 });
		const read = await queueTaskPorts(repo).board();
		expect(read).toBeDefined();
		expect(Object.keys(read?.logs ?? {})).toEqual([running.task.id]);
		const [task] = workedTasks(read);
		expect(
			task?.arms.map((activity) => [activity.arm.name, activity.arm.step?.index, activity.tools.length]),
		).toEqual([["codex", 2, 1]]);
	});
});
