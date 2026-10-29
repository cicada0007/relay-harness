/**
 * E1 (D-104's amendment of 30 Oct 2026): the per-task log, `<queue>/tasks/<id>/log.jsonl`. Written by the run's event
 * log from the events the queue's own runner and the meta-harness's runner already send; replayed here from a scripted
 * run, and written by the supervisor around scripted workers.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	formatTaskLog,
	formatTaskLogLine,
	parseTaskLog,
	RunEventLog,
	readTaskLog,
	streamTaskLog,
	TaskLog,
	TaskLogWriter,
	taskLogFile,
} from "../src/events.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskEvent, TaskLogEntry, TaskRunner } from "../src/types.js";
import { initRepo, localRepo, scratch } from "./helpers.js";

/** Main §05, "The task log", as the canvas prints it. */
const MAIN_05 = `
0036  06:58  codex   edit   src/lib/ratelimit.ts            +36
0037  07:00  claude  edit   src/lib/ratelimit.ts            +41
0038  07:01  codex   edit   src/middleware/rateLimit.ts     +21
0039  07:01  codex   run    pnpm test                       419 passing · claim
0040  07:02  codex   said   done
0041  07:02  relay   run    pnpm test · clean · a4c9e12     exit 0
0042  07:03  claude  edit   src/middleware/rateLimit.ts     +22
0043  07:31  claude  write  tests/api/upload.limit.test.ts  +38
0044  07:50  claude  said   done
0045  08:40  relay   proven ✓ codex · L1 · R1–R4 · 0 tests touched
`
	.trim()
	.split("\n");

/** 25 Oct 2026, the canvas's day, at hh:mm UTC. */
const at = (hh: number, mm: number) => Date.UTC(2026, 9, 25, hh, mm);

/** The events a meta-harness run of upload-limits sends, from its route to its verdict (Main §05). */
function uploadLimitsRun(): TaskEvent[] {
	const task = "upload-limits";
	const codex = { taskId: task, attempt: 1, arm: "a1", actor: "codex" };
	const claude = { taskId: task, attempt: 1, arm: "a2", actor: "claude" };
	const early: TaskEvent[] = [
		{ type: "attempt.started", taskId: task, attempt: 1, at: at(6, 20) },
		{
			type: "meta.route",
			taskId: task,
			attempt: 1,
			arms: [
				{ id: "a1", harness: "codex", model: "openai/gpt-6.1-sol" },
				{ id: "a2", harness: "claude-code", model: "anthropic/opus-5.5" },
			],
		},
		{ type: "arm.started", ...codex, at: at(6, 20), model: "gpt-6.1-sol", sandbox: "a", harness: "codex" },
		{ type: "arm.started", ...claude, at: at(6, 20), model: "opus-5.5", sandbox: "b", harness: "claude-code" },
	];
	// What the agents read and ran before Main §05's excerpt: 35 lines in all with the four above.
	const before: TaskEvent[] = Array.from({ length: 32 }, (_, index) => ({
		type: "arm.command",
		...(index % 2 === 0 ? codex : claude),
		at: at(6, 21 + index),
		command: `cat src/file-${index}.ts`,
		exitCode: 0,
	}));
	return [
		...early,
		...before,
		{ type: "arm.edit", ...codex, at: at(6, 58), path: "src/lib/ratelimit.ts", added: 36, removed: 0 },
		{ type: "arm.edit", ...claude, at: at(7, 0), path: "src/lib/ratelimit.ts", added: 41, removed: 0 },
		{ type: "arm.edit", ...codex, at: at(7, 1), path: "src/middleware/rateLimit.ts", added: 21, removed: 0 },
		{ type: "arm.command", ...codex, at: at(7, 1), command: "pnpm test", exitCode: 0, summary: "419 passing" },
		{ type: "arm.said", ...codex, at: at(7, 2), change: { files: 4, added: 74, removed: 2 } },
		{
			type: "meta.checks",
			taskId: task,
			attempt: 1,
			at: at(7, 2),
			checks: {
				a1: [{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0 · 419 passed · 0 failed" }],
			},
			commits: { a1: "a4c9e12" },
		},
		{ type: "arm.edit", ...claude, at: at(7, 3), path: "src/middleware/rateLimit.ts", added: 22, removed: 0 },
		{ type: "arm.edit", ...claude, at: at(7, 31), path: "tests/api/upload.limit.test.ts", write: true, added: 38 },
		{ type: "arm.said", ...claude, at: at(7, 50), change: { files: 3, added: 71, removed: 0 } },
		{
			type: "meta.pick",
			taskId: task,
			attempt: 1,
			at: at(8, 40),
			picked: "a1",
			requirements: "R1–R4",
			testsTouched: 0,
			attempts: [
				{ arm: "a1", ending: "finished", picked: true },
				{ arm: "a2", ending: "finished", picked: false },
			],
		},
		// The supervisor then checks the picked change on a clean checkout, and the task is proven.
		{
			type: "attempt.finished",
			taskId: task,
			attempt: 1,
			at: at(8, 42),
			outcome: "verified",
			commit: "a4c9e12f00",
			gates: [{ command: "pnpm test", exitCode: 0, timedOut: false, durationMs: 41_000 }],
		},
		{
			type: "task.verified",
			taskId: task,
			attempt: 1,
			at: at(8, 43),
			commit: "a4c9e12f00",
			pullRequest: "https://github.com/scriptonia/scriptonia/pull/231",
		},
	];
}

describe("the per-task log (E1)", () => {
	let root: string;

	beforeEach(() => {
		root = scratch("task-log-");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("replays a scripted meta-harness run into Main §05's log, line for line", async () => {
		const writer = new TaskLogWriter(root);
		for (const event of uploadLimitsRun()) await writer.write(event);

		const entries = await readTaskLog(root, "upload-limits");
		const text = formatTaskLog(entries, { timeZone: "UTC" });
		const excerpt = text.slice(35, 45);
		expect(excerpt).toEqual(MAIN_05);
		// Before it, each agent started on its own copy; after it, Relay's own check and the task's state.
		expect(text.slice(0, 2)).toEqual([
			"0001  06:20  relay   state  running",
			"0002  06:20  codex   start  gpt-6.1-sol                     sandbox a",
		]);
		expect(text.slice(45)).toEqual([
			"0046  08:42  relay   run    pnpm test · clean · a4c9e12     exit 0",
			"0047  08:43  relay   state  proven                          a4c9e12 · PR #231",
		]);
		// One line per command with its exit code, the claims and the verdict, as data too.
		expect(entries[38]).toMatchObject({
			kind: "run",
			actor: "codex",
			arm: "a1",
			command: "pnpm test",
			exitCode: 0,
			summary: "419 passing",
			claim: true,
		});
		expect(entries[44]).toMatchObject({
			kind: "verdict",
			verdict: "proven",
			actor: "relay",
			about: "codex",
			level: "L1",
			requirements: "R1–R4",
			testsTouched: 0,
		});
		expect(entries[46]).toMatchObject({
			kind: "state",
			state: "proven",
			pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
		});
		expect(entries.map((entry) => entry.seq)).toEqual(entries.map((_, index) => index + 1));
	});

	it("is append only: numbering runs on across writers, and lines already written are never changed", async () => {
		const first = new TaskLog(root, "t0001", () => at(9, 0));
		await first.append({ actor: "relay", kind: "state", state: "running" });
		const written = readFileSync(taskLogFile(root, "t0001"), "utf8");
		// A later run's writer, in another process, goes on from the last number.
		const second = new TaskLog(root, "t0001", () => at(9, 5));
		await Promise.all([
			second.append({ actor: "codex", kind: "run", command: "ls", exitCode: 0 }),
			second.append({ actor: "codex", kind: "run", command: "false", exitCode: 1 }),
		]);
		const after = readFileSync(taskLogFile(root, "t0001"), "utf8");
		expect(after.startsWith(written)).toBe(true);
		const entries = [...parseTaskLog(after)];
		expect(entries.map((entry) => [entry.seq, entry.kind, entry.kind === "run" ? entry.exitCode : null])).toEqual([
			[1, "state", null],
			[2, "run", 0],
			[3, "run", 1],
		]);
		const streamed: TaskLogEntry[] = [];
		for await (const entry of streamTaskLog(root, "t0001")) streamed.push(entry);
		expect(streamed).toEqual(entries);
	});

	it("skips lines that are not entries, reads a missing log as empty, and refuses a path as a task id", async () => {
		expect(await readTaskLog(root, "t0404")).toEqual([]);
		const none: TaskLogEntry[] = [];
		for await (const entry of streamTaskLog(root, "t0404")) none.push(entry);
		expect(none).toEqual([]);
		const log = new TaskLog(root, "t0002");
		await log.append({ actor: "relay", kind: "state", state: "queued" });
		writeFileSync(
			taskLogFile(root, "t0002"),
			`${readFileSync(taskLogFile(root, "t0002"), "utf8")}not json\n{"x":1}\n`,
		);
		expect((await readTaskLog(root, "t0002")).map((entry) => entry.kind)).toEqual(["state"]);
		expect(() => taskLogFile(root, "../escape")).toThrow(/not a task id/u);
	});

	it("writes a tokens line every 5k tokens and always the last, and stalls, questions and answers as lines", async () => {
		const writer = new TaskLogWriter(root, () => at(10, 0));
		const arm = { taskId: "t0003", arm: "a1", actor: "claude" };
		for (const tokens of [1_000, 4_000, 6_000, 9_000, 12_000])
			await writer.write({ type: "arm.usage", ...arm, tokens });
		await writer.write({ type: "arm.usage", ...arm, tokens: 12_400, final: true });
		await writer.write({ type: "arm.stalled", ...arm, quietMs: 90_000 });
		await writer.write({ type: "arm.active", ...arm, quietMs: 130_000 });
		await writer.write({
			type: "task.question",
			...arm,
			text: "UTC or the viewer's timezone?",
			choices: ["UTC", "Viewer's timezone"],
		});
		await writer.write({ type: "task.answered", taskId: "t0003", answer: "UTC" });
		await writer.write({ type: "check.tests", taskId: "t0003" });
		const text = formatTaskLog(await readTaskLog(root, "t0003"), { timeZone: "UTC" });
		expect(text).toEqual([
			"0001  10:00  claude  tokens 6.0k tok",
			"0002  10:00  claude  tokens 12.0k tok",
			"0003  10:00  claude  tokens 12.4k tok",
			"0004  10:00  claude  quiet  no output for 1m30s",
			"0005  10:00  claude  active output again after 2m10s",
			`0006  10:00  claude  asked  "UTC or the viewer's timezone?"`,
			"0007  10:00  relay   state  needs-answer",
			`0008  10:00  you     answer "UTC"`,
			"0009  10:00  relay   state  running",
		]);
	});

	it("says which checks failed for an attempt that was checked and not picked, and why none was", async () => {
		const writer = new TaskLogWriter(root, () => at(11, 0));
		await writer.write({ type: "attempt.started", taskId: "t0004", attempt: 2 });
		await writer.write({
			type: "meta.route",
			taskId: "t0004",
			arms: [
				{ id: "a1", harness: "relay", model: "default" },
				{ id: "a2", harness: "cli:aider", model: "default" },
			],
		});
		await writer.write({
			type: "meta.proven",
			taskId: "t0004",
			arm: "a1",
			stopped: ["a2"],
			reason: "every check passed",
		});
		await writer.write({
			type: "meta.pick",
			taskId: "t0004",
			picked: "a1",
			attempts: [{ arm: "a1" }, { arm: "a2" }],
			failed: { a2: ["R4"] },
		});
		await writer.write({ type: "attempt.started", taskId: "t0004", attempt: 3 });
		await writer.write({ type: "meta.route", taskId: "t0004", arms: [{ id: "a1", harness: "codex", model: "x" }] });
		await writer.write({
			type: "meta.pick",
			taskId: "t0004",
			picked: null,
			reason: "no attempt passed its checks",
			attempts: [{ arm: "a1" }],
			failed: { a1: ["pnpm test"] },
		});
		await writer.write({ type: "task.parked", taskId: "t0004", reason: "no attempt passed\nmore detail" });
		expect(formatTaskLog(await readTaskLog(root, "t0004"), { timeZone: "UTC" })).toEqual([
			"0001  11:00  relay   state  running                         attempt 2",
			"0002  11:00  relay   proven ✓ relay · L1 · as it ended · stopped aider · every check passed",
			"0003  11:00  relay   failed ✗ aider · R4",
			"0004  11:00  relay   state  running                         attempt 3",
			"0005  11:00  relay   failed ✗ codex · pnpm test",
			"0006  11:00  relay   failed ✗ no attempt proven · no attempt passed its checks",
			"0007  11:00  relay   state  stopped                         no attempt passed",
		]);
	});

	it("formats each kind of line without colour, so it reads the same piped", () => {
		const entry = (line: Partial<TaskLogEntry>): TaskLogEntry =>
			({ seq: 7, at: at(12, 5), taskId: "t", actor: "relay", ...line }) as TaskLogEntry;
		const lines = [
			entry({ kind: "state", state: "waiting", resumesAt: at(21, 0), reason: "Claude's limit" }),
			entry({ kind: "run", command: "pnpm test", exitCode: null, timedOut: true }),
			entry({ kind: "run", command: "pnpm lint", exitCode: null }),
			entry({ actor: "codex", kind: "edit", path: "a.ts", added: 3, removed: 1 }),
			entry({ actor: "codex", kind: "edit", path: "old.ts", deleted: true }),
			entry({ actor: "codex", kind: "plan", index: 4, of: 6, text: "running the API tests" }),
			entry({ kind: "check", name: "Reproduce", check: "reproduce", passed: null, about: "claude" }),
			entry({ actor: "claude", kind: "ended", ending: "superseded", why: "codex was proven", durationMs: 544_000 }),
		].map((line) => formatTaskLogLine(line, { timeZone: "UTC" }));
		expect(lines).toEqual([
			"0007  12:05  relay   state  waiting                         resumes 21:00 · Claude's limit",
			"0007  12:05  relay   run    pnpm test                       timed out",
			"0007  12:05  relay   run    pnpm lint                       no exit code",
			"0007  12:05  codex   edit   a.ts                            +3 −1",
			"0007  12:05  codex   delete old.ts",
			"0007  12:05  codex   plan   4/6                             running the API tests",
			"0007  12:05  relay   check  Reproduce · claude              ○",
			"0007  12:05  claude  ended  superseded                      codex was proven · 9m04s",
		]);
	});
});

class ScriptedRunner implements TaskRunner {
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		return this.script(request);
	}
}

function commands(gates: string[]): QueueCommands {
	return { initialize: [], maintenance: [], gates };
}

describe("the supervisor writes each task's log (E1)", () => {
	let root: string;
	let repo: string;
	let state: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("task-log-run-");
		repo = join(root, "repo");
		state = join(root, "state");
		initRepo(repo);
		store = await QueueStore.init(state, { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const events = (name: string) => new RunEventLog(join(state, "runs", name), name, Date.now, { queueDir: state });

	it("logs the worker's commands, its claim, Relay's checks with exit codes, the verdict and each state", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		// The queue's own worker, scripted: it reports each command it ran as the real one does after every turn.
		const runner = new ScriptedRunner(({ cwd, onEvent }) => {
			onEvent?.({ type: "arm.command", actor: "relay", command: "ls", exitCode: 0 });
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			onEvent?.({ type: "arm.edit", actor: "relay", path: "done.txt", write: true, added: 1 });
			onEvent?.({
				type: "attempt.progress",
				turn: 1,
				costUsd: 0.01,
				toolCalls: 2,
				tokens: { input: 4000, output: 2000, cacheRead: 90_000, cacheWrite: 0 },
			});
			return {};
		});
		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f done.txt"]),
			worktreesDir: join(root, "worktrees"),
			events: events("r1"),
		});
		expect(summary.verified).toBe(1);
		const entries = await readTaskLog(state, task.id);
		expect(entries.map((entry) => [entry.actor, entry.kind])).toEqual([
			["relay", "state"],
			["relay", "run"],
			["relay", "edit"],
			["relay", "tokens"],
			["relay", "said"],
			["relay", "run"],
			["relay", "verdict"],
			["relay", "state"],
		]);
		expect(entries[0]).toMatchObject({ state: "running", attempt: 1 });
		expect(entries[3]).toMatchObject({ tokens: 6000 });
		expect(entries[4]).toMatchObject({ claim: "done", change: { files: 1, added: 1, removed: 0 } });
		expect(entries[5]).toMatchObject({ command: "test -f done.txt", exitCode: 0, clean: true });
		expect(entries[6]).toMatchObject({ verdict: "proven", level: "L1", about: "relay" });
		expect(entries[7]).toMatchObject({ state: "proven" });
		// The run's own log is as it was: the claim is only in the task's.
		const runLog = readFileSync(join(state, "runs", "r1", "events.jsonl"), "utf8");
		expect(runLog).toContain('"type":"task.verified"');
		expect(runLog).not.toContain('"type":"attempt.said"');
	});

	it("logs a failed check's exit code, the retry and the stop", async () => {
		const { task } = await store.addTask({ title: "Never passes", brief: "Never passes" });
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, `try-${attempt}.txt`), "x\n");
			return {};
		});
		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f never.txt"]),
			worktreesDir: join(root, "worktrees"),
			events: events("r2"),
		});
		const entries = await readTaskLog(state, task.id);
		const lines = entries.map((entry) =>
			entry.kind === "state" ? `state ${entry.state}` : entry.kind === "run" ? `run ${entry.exitCode}` : entry.kind,
		);
		expect(lines).toEqual([
			"state running",
			"said",
			"run 1",
			"state queued",
			"state running",
			"said",
			"run 1",
			"state stopped",
		]);
	});

	it("puts a task back at a plan limit as waiting, until its reset, and its next attempt clears it", async () => {
		const { task } = await store.addTask({ title: "Hit the limit", brief: "Hit the limit" });
		const resetsAt = Date.now() + 3_600_000;
		const runner = new ScriptedRunner(() => ({
			providerLimit: { message: "Claude usage limit reached", retryAt: resetsAt, provider: "claude" },
		}));
		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir: join(root, "worktrees"),
			events: events("r3"),
		});
		expect(summary.stopReason).toBe("provider_limit");
		const [waiting] = (await store.read()).tasks;
		expect(waiting?.status).toBe("queued");
		expect(waiting?.waiting).toMatchObject({
			resumesAt: resetsAt,
			provider: "claude",
			reason: "Claude usage limit reached",
		});
		const entries = await readTaskLog(state, task.id);
		expect(entries.at(-1)).toMatchObject({
			kind: "state",
			state: "waiting",
			resumesAt: resetsAt,
			provider: "claude",
		});

		// The next run claims it: it is running, no longer waiting.
		const done = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "ok.txt"), "ok\n");
			return {};
		});
		await runSupervisor({
			repo,
			store,
			runner: done,
			commands: commands(["true"]),
			worktreesDir: join(root, "worktrees"),
			events: events("r4"),
		});
		const [after] = (await store.read()).tasks;
		expect(after?.status).toBe("verified");
		expect(after?.waiting).toBeUndefined();
		expect((await readTaskLog(state, task.id)).at(-1)).toMatchObject({ kind: "state", state: "proven" });
	});

	it("puts a task stopped by something other than a plan's limit back as queued, not waiting", async () => {
		const { task } = await store.addTask({ title: "Session elsewhere", brief: "Session elsewhere" });
		const runner = new ScriptedRunner(() => ({
			providerLimit: { message: "busy", what: "this task's Claude plan session is open in another Relay process" },
		}));
		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir: join(root, "worktrees"),
			events: events("r5"),
		});
		expect((await store.read()).tasks[0]?.waiting).toBeUndefined();
		expect((await readTaskLog(state, task.id)).at(-1)).toMatchObject({ kind: "state", state: "queued" });
	});

	it("writes no task log when the run's log is not given the queue's folder", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		await runSupervisor({
			repo,
			store,
			runner: new ScriptedRunner(({ cwd }) => {
				writeFileSync(join(cwd, "done.txt"), "ok\n");
				return {};
			}),
			commands: commands(["test -f done.txt"]),
			worktreesDir: join(root, "worktrees"),
			events: new RunEventLog(join(state, "runs", "r6"), "r6"),
		});
		expect(await readTaskLog(state, task.id)).toEqual([]);
	});
});
