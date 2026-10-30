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
	detachNote,
	latestAttemptLines,
	workedTaskOf,
	workedTasks,
} from "../src/modes/interactive/components/arm-blocks.js";
import { ArmTranscript } from "../src/modes/interactive/components/arm-transcript.js";
import {
	ChatSurface,
	type ChatSurfaceHost,
	type KeyContext,
	LIVE_REGION_MAX_ROWS,
	LiveRegionComponent,
} from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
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
			"Bash pnpm test tests/api 14 passed · its own run, Relay re-runs the proof",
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
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(
			board(
				[routed],
				raceLog().filter((entry) => entry.kind !== "start"),
			),
		);
		const text = plain(blocks.render(137)).join("\n");
		blocks.dispose();
		expect(text).toContain("claude · your Claude Max · sandbox b");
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
		expect(workedTasks({ repo: "scriptonia", views: [issue230] }).map((task) => task.view.id)).toEqual(["230"]);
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
	test("C04 at 137×40: a block per agent with its header, folded tool lines and live line, in 12 rows", () => {
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		const lines = plain(blocks.render(137));
		blocks.dispose();
		expect(lines.length).toBeLessThanOrEqual(LIVE_REGION_MAX_ROWS);
		expect(lines.every((line) => visibleWidth(line) <= 137)).toBe(true);
		const text = lines.join("\n");
		expect(lines[1]).toMatch(
			/^upload-limits {2}. Working {2}4m 12s · 59\.1k tok · codex 4% · claude 5% of 5h · pauses at 25% of a window$/u,
		);
		expect(text).toContain("codex gpt-6.1-sol · your ChatGPT Pro · sandbox a · 4% of 5h");
		expect(text).toContain("● Edit src/middleware/rateLimit.ts  +21 −0");
		expect(text).toContain("● Bash pnpm test tests/api  14 passed · its own run, Relay re-runs the proof");
		expect(text).toMatch(/. Working {2}4m 12s · plan 4\/6 · running the API tests for R1–R3 · {2}31\.2k tok/u);
		expect(text).toContain("claude opus-5.5 · your Claude Max · sandbox b · 5% of 5h");
		expect(lines.at(-1)).toBe(
			"s stop   w watch   ctrl+o transcript   ^D detach · the agents keep running if you close this",
		);
	});

	test("T08/T23 at 80×24: one row per agent, columns dropping from the right, nothing wider than 80", () => {
		const { host } = fakeHost({ columns: 80, rows: 24 });
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		const lines = plain(blocks.render(80));
		blocks.dispose();
		expect(lines).toHaveLength(5);
		expect(lines.every((line) => visibleWidth(line) <= 80)).toBe(true);
		expect(lines[1]).toMatch(/^upload-limits {2}. Working {2}4m 12s · 59\.1k tok · codex 4% · claude 5% of 5h$/u);
		expect(lines[2]).toMatch(/^ {2}codex {4}. Working {8}4m 12s {2}Bash pnpm test tests\/api/u);
		expect(lines[3]).toMatch(/^ {2}claude {3}. Working {8}4m 12s {2}Edit src\/lib\/ratelimit\.ts {2}\+41 −0$/u);
		expect(lines[4]).toMatch(/^s stop {3}w watch {3}ctrl\+o transcript {3}\^D detach$/u);
	});

	test("draws nothing while nothing is worked", () => {
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard({ repo: "scriptonia", views: [pr231] });
		expect(blocks.render(137)).toEqual([]);
		blocks.setBoard(undefined);
		expect(blocks.render(137)).toEqual([]);
	});

	test("reduced motion draws ● and the timers keep counting (M01)", () => {
		setMotionMode("reduced");
		const { host, setNow } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		const first = plain(blocks.render(137)).join("\n");
		setNow(at(4, 13));
		const second = plain(blocks.render(137)).join("\n");
		blocks.dispose();
		expect(first).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
		expect(first).toContain("● Working  4m 12s");
		expect(second).toContain("● Working  4m 13s");
	});

	test("a stalled agent shows ◌ and its silence, and said done stays not verified (M02)", () => {
		const { host, setNow } = fakeHost();
		const log = raceLog([
			{ actor: "claude", at: at(4, 0), attempt: 2, kind: "stall", quietMs: 90_000 } as TaskLogDraft & { at: number },
			{ actor: "codex", at: at(4, 5), attempt: 2, kind: "said", claim: "done" } as TaskLogDraft & { at: number },
		]);
		const views = [{ ...uploadLimitsRacing, arms: uploadLimitsRacing.arms.map(({ phase: _p, ...arm }) => arm) }];
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board(views, log));
		setNow(at(5, 30));
		const text = plain(blocks.render(137)).join("\n");
		blocks.dispose();
		expect(text).toContain("◌ no output for 1m30s");
		expect(text).toContain("◇ said done · not verified yet");
	});
});

describe("the keys while a task is worked", () => {
	test("s asks in the block, y stops the task, and n keeps it running", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		expect(blocks.handleKey("s", EMPTY)).toBe(true);
		expect(plain(blocks.render(137)).at(-1)).toMatch(
			/^\? Stop upload-limits\? {2}y stop {2}N keep running · each agent/u,
		);
		expect(blocks.handleKey("n", EMPTY)).toBe(true);
		expect(blocks.pendingKind()).toBeUndefined();
		expect(calls.verbs).toEqual([]);
		blocks.handleKey("s", EMPTY);
		blocks.handleKey("y", EMPTY);
		expect(calls.verbs).toEqual(["stop upload-limits"]);
		blocks.dispose();
	});

	test("w then ↵ watches; w then any other key is typing, kept as written", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		blocks.handleKey("w", EMPTY);
		expect(plain(blocks.render(137)).at(-1)).toMatch(/^Watch upload-limits\? {2}↵ watch {2}esc cancel/u);
		blocks.handleKey("\r", EMPTY);
		expect(calls.verbs).toEqual(["watch upload-limits"]);
		blocks.handleKey("w", EMPTY);
		blocks.handleKey("h", EMPTY);
		blocks.handleKey("s", EMPTY);
		expect(calls.typed).toEqual(["w", "h"]);
		expect(blocks.pendingKind()).toBe("stop");
		blocks.handleKey("o", EMPTY);
		expect(calls.typed).toEqual(["w", "h", "s", "o"]);
		blocks.dispose();
	});

	test("letters typed into a sentence stay the sentence's, and nothing is taken while nothing is worked", () => {
		const { host } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		expect(blocks.handleKey("s", TYPING)).toBe(false);
		expect(blocks.handleKey("w", TYPING)).toBe(false);
		blocks.setBoard({ repo: "scriptonia", views: [pr231] });
		expect(blocks.handleKey("s", EMPTY)).toBe(false);
		expect(blocks.handleKey("\x0f", EMPTY)).toBe(false);
		blocks.dispose();
	});

	test("with two tasks worked, s asks which first", () => {
		const { host, calls } = fakeHost();
		const other: TaskView = {
			...uploadLimitsRacing,
			id: "search-index",
			name: "search-index",
			times: { ...uploadLimitsRacing.times, startedAt: at(-10) },
		};
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board([uploadLimitsRacing, other]));
		const rows = plain(blocks.render(137));
		expect(rows).toContain(rows.find((line) => line.startsWith("search-index  ")));
		blocks.handleKey("s", EMPTY);
		expect(plain(blocks.render(137)).at(-1)).toMatch(
			/^Stop which task\? {2}1 upload-limits {2}2 search-index · esc cancel/u,
		);
		blocks.handleKey("2", EMPTY);
		blocks.handleKey("y", EMPTY);
		expect(calls.verbs).toEqual(["stop search-index"]);
		blocks.dispose();
	});

	test("Esc cancels a question without typing anything", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		blocks.handleKey("s", EMPTY);
		blocks.handleKey("\x1b", EMPTY);
		expect(blocks.pendingKind()).toBeUndefined();
		expect(calls.typed).toEqual([]);
		blocks.dispose();
	});

	test("^D leaves as before, and the shell is told the agents keep running", () => {
		const { host } = fakeHost();
		const notes: string[] = [];
		const blocks = new ArmBlocks(host, { afterExit: (text) => notes.push(text) });
		blocks.setBoard(board());
		expect(blocks.handleKey("\x04", EMPTY)).toBe(false);
		blocks.dispose();
		expect(notes).toHaveLength(1);
		expect(notes[0]).toContain("Detached. upload-limits: 2 agents keep running.\nRelay re-runs the proof itself");
		expect(notes[0]).toContain("status shows where it is ·");
		expect(notes[0]).toContain("watch upload-limits follows it");
		expect(detachNote([])).toBe("\n");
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
	test("ctrl+o opens it as an overlay on the first working agent; Esc closes it and gives the prompt back", () => {
		const { host, calls } = fakeHost();
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board());
		expect(blocks.handleKey("\x0f", { ...EMPTY, streaming: true })).toBe(false);
		expect(blocks.handleKey("\x0f", TYPING)).toBe(true);
		expect(calls.overlays).toHaveLength(1);
		const overlay = calls.overlays[0] as ArmTranscript;
		expect(blocks.transcriptOpen()).toBe(true);
		// While it is open, the overlay has the keys.
		expect(blocks.handleKey("s", EMPTY)).toBe(false);
		const lines = plain(overlay.render(137));
		expect(lines).toHaveLength(40);
		expect(lines[0]).toBe(
			"codex gpt-6.1-sol · your ChatGPT Pro · sandbox a · 4m 12s · 4% of 5h (pauses at 25%) · 31.2k tok",
		);
		expect(lines[2]).toMatch(/^. codex {3}. claude {3}○ proof$/u);
		const body = lines.join("\n");
		expect(body).toContain("● Started on its own copy · sandbox a · gpt-6.1-sol");
		expect(body).toContain("● Write(src/lib/ratelimit.ts)\n  └  +36");
		expect(body).toContain(
			"● Bash(pnpm test tests/api)\n  └  exit 0 · 14 passed · its own run; Relay re-runs the proof itself at the end",
		);
		expect(body).not.toContain("src/old-attempt.ts");
		expect(lines.at(-1)).toBe("tab next   ↑↓ scroll   esc back to the chat");
		overlay.handleInput("\x1b");
		expect(calls.hidden).toBe(1);
		expect(calls.focusedEditor).toBe(1);
		expect(blocks.transcriptOpen()).toBe(false);
		blocks.dispose();
	});

	test("tab moves to the next agent, then to Relay's proof, where only its own checks are green", () => {
		const { host, calls } = fakeHost();
		const log = raceLog([
			{
				actor: "relay",
				about: "codex",
				at: at(4, 10),
				attempt: 2,
				kind: "check",
				name: "Reproduce",
				check: "reproduce",
				passed: true,
				detail: "R1–R4 fail on main",
			} as TaskLogDraft & { at: number },
		]);
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board([uploadLimitsRacing], log));
		blocks.openTranscript();
		const overlay = calls.overlays[0] as ArmTranscript;
		overlay.handleInput("\t");
		expect(overlay.selected()?.arm.name).toBe("claude");
		expect(plain(overlay.render(137))[0]).toMatch(/^claude opus-5\.5 · your Claude Max · sandbox b/u);
		overlay.handleInput("\t");
		expect(overlay.selected()).toBeUndefined();
		const proof = overlay.render(137);
		const reproduce = proof.find((line) => stripAnsi(line).includes("Reproduce"));
		expect(stripAnsi(reproduce ?? "")).toBe("✓ Reproduce · R1–R4 fail on main");
		expect(reproduce).toContain("\x1b[");
		// The codex tab shows Relay's check about it too.
		overlay.handleInput("1");
		expect(plain(overlay.render(137)).join("\n")).toContain("✓ Reproduce · R1–R4 fail on main");
		blocks.dispose();
	});

	test("at 80×24 it fits, scrolls, and holds its place until End", () => {
		const { host, calls } = fakeHost({ columns: 80, rows: 24 });
		const many = Array.from(
			{ length: 30 },
			(_, index) =>
				({
					actor: "codex",
					at: at(3, index),
					attempt: 2,
					kind: "edit",
					path: `src/file-${index}.ts`,
					added: index,
				}) as TaskLogDraft & { at: number },
		);
		const blocks = new ArmBlocks(host);
		blocks.setBoard(board([uploadLimitsRacing], raceLog(many)));
		blocks.openTranscript();
		const overlay = calls.overlays[0] as ArmTranscript;
		const lines = plain(overlay.render(80));
		expect(lines).toHaveLength(24);
		expect(lines.every((line) => visibleWidth(line) <= 80)).toBe(true);
		expect(lines.join("\n")).toContain("src/file-29.ts");
		overlay.handleInput("\x1b[5~");
		const up = plain(overlay.render(80));
		expect(up.join("\n")).not.toContain("src/file-29.ts");
		expect(up.at(-1)).toMatch(
			/^tab next {3}↑↓ scroll {3}esc back(?: to the chat)? {3}\d+ above · \d+ below · End follows$/u,
		);
		overlay.handleInput("G");
		expect(plain(overlay.render(80)).join("\n")).toContain("src/file-29.ts");
		blocks.dispose();
	});

	test("transcript lines for every kind of log line stay on one row each", () => {
		const { host } = fakeHost();
		const task = workedTaskOf(uploadLimitsRacing, raceLog());
		const transcript = new ArmTranscript({
			task: () => task,
			tab: 0,
			rows: () => 40,
			now: () => host.now(),
			tick: () => 0,
			requestRender: () => {},
			close: () => {},
		});
		expect(transcript.render(60).every((line) => visibleWidth(line) <= 60)).toBe(true);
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
		expect(calls.verbs).toEqual(["stop upload-limits"]);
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
