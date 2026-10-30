/**
 * E1 (D-104's amendment of 30 Oct 2026): task states and the per-task log, from the coding agent's side.
 * - The reducer that applies S0's `TaskEvent` to a `TaskView`, on the canvas fixtures.
 * - The reader that streams a task's log as `TaskEvent`s, and the view it replays.
 * - `taskViewFromRecords` filling S0's E1 TODOs: waiting, needs-answer, said-done, stalled, steps, tokens and change.
 * - The meta-harness's arms (the person's Claude Code and Codex, as fake CLIs) and the meta runner and the queue's own
 *   runner under the real supervisor, on scripted workers, writing the task's log. Nothing reaches a model.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
	formatTaskLog,
	type QueueCommands,
	QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	readTaskLog,
	runSupervisor,
	type Task,
	type TaskLogEntry,
	TaskLogWriter,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	changeOfDiff,
	exitCodeIn,
	relayToolEvents,
	StallWatch,
	testSummary,
	unwrapShell,
	verdictFields,
} from "../src/core/meta/arms/activity.js";
import { cliArmDriver } from "../src/core/meta/arms/cli-arm.js";
import { CLAUDE_CODE, CODEX } from "../src/core/meta/arms/harnesses.js";
import { type ArmEvent, createRunArms } from "../src/core/meta/arms/run-arms.js";
import { armBaseCommit } from "../src/core/meta/arms/worktrees.js";
import { queueRunnerFor } from "../src/core/meta/queue-runner.js";
import type { ArmSpec, MetaTask, RoutePlan, TaskProfile } from "../src/core/meta/types.js";
import { stateOfTask, taskViewFromRecords } from "../src/core/tasks/from-records.js";
import { readTaskEvents, TaskLogReader, taskEventsOfLog } from "../src/core/tasks/log.js";
import { applyTaskEvent, reduceTaskEvents } from "../src/core/tasks/reduce.js";
import type { TaskEvent, TaskView } from "../src/core/tasks/view.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";
import {
	CLAUDE_RESET,
	issue214,
	RACE_START,
	UPLOAD_LIMITS_EVENTS,
	uploadLimitsProven,
	uploadLimitsQuestion,
	uploadLimitsUnderstood,
} from "./fixtures/task-views.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const MINUTE = 60_000;
const at = (minutes: number) => RACE_START + minutes * MINUTE;

describe("the task view reducer (E1)", () => {
	it("replays upload-limits from Start to PR #231 into the proven card's facts (C04 → C06 → C07 → C08)", () => {
		const before = structuredClone(uploadLimitsUnderstood);
		const view = reduceTaskEvents(uploadLimitsUnderstood, UPLOAD_LIMITS_EVENTS);
		// The view it started from is untouched: a screen keeps the one it drew.
		expect(uploadLimitsUnderstood).toEqual(before);
		expect(view.state).toBe("proven");
		expect(view.phase).toBeUndefined();
		expect(view.question).toBeUndefined();
		expect(view.proof).toEqual(uploadLimitsProven.proof);
		expect(view.pullRequest).toEqual(uploadLimitsProven.pullRequest);
		// Its times are the proven card's; it was last changed by the pull request, after the proof.
		expect({ ...view.times, updatedAt: 0 }).toEqual({ ...uploadLimitsProven.times, updatedAt: 0 });
		expect(view.times.updatedAt).toBe(uploadLimitsProven.pullRequest ? RACE_START + 9 * MINUTE + 20_000 : 0);
		const facts = (arms: TaskView["arms"]) =>
			arms.map(({ name, model, plan, sandbox, change, ended, branch }) => ({
				name,
				model,
				plan,
				sandbox,
				change,
				ended,
				branch,
			}));
		expect(facts(view.arms)).toEqual(facts(uploadLimitsProven.arms));
		// What the stream said along the way stays: codex's step and tokens at 4m 12s (C04).
		expect(view.arms[0]).toMatchObject({ step: { index: 4, of: 6 }, tokens: 31_200 });
	});

	it("passes through C06: the question parks the task while codex said done, and the answer closes it", () => {
		const upTo = (type: TaskEvent["type"], nth = 1) => {
			let seen = 0;
			const index = UPLOAD_LIMITS_EVENTS.findIndex((event) => event.type === type && ++seen === nth);
			return reduceTaskEvents(uploadLimitsUnderstood, UPLOAD_LIMITS_EVENTS.slice(0, index + 1));
		};
		const asked = upTo("arm.phase");
		expect(asked.state).toBe("needs-answer");
		expect(asked.question).toEqual(uploadLimitsQuestion.question);
		expect(asked.arms.find((arm) => arm.name === "codex")).toMatchObject({
			phase: "said-done",
			change: { files: 4, added: 74, removed: 2 },
		});
		expect(upTo("task.answered").question).toBeUndefined();
		const verifying = upTo("task.state", 3);
		expect(verifying).toMatchObject({ state: "running", phase: "verifying" });
		const checked = upTo("proof.check", 9);
		expect(checked.arms[0]?.checks).toHaveLength(9);
	});

	it("clears what belonged to the state a task leaves, and ignores another task's events and plan usage", () => {
		const stopped = applyTaskEvent(uploadLimitsRacing(), {
			type: "task.stopped",
			taskId: "upload-limits",
			at: at(10),
			stop: { cause: "no WebKit" },
		});
		expect(stopped).toMatchObject({ state: "stopped", stop: { cause: "no WebKit" } });
		expect(stopped.times.finishedAt).toBe(at(10));
		const retried = applyTaskEvent(stopped, {
			type: "task.state",
			taskId: "upload-limits",
			at: at(11),
			state: "queued",
		});
		expect(retried.stop).toBeUndefined();
		const waiting = applyTaskEvent(retried, {
			type: "task.waiting",
			taskId: "upload-limits",
			at: at(12),
			provider: "claude",
			resumesAt: CLAUDE_RESET,
		});
		expect(waiting).toMatchObject({ state: "waiting", resumesAt: CLAUDE_RESET });
		expect(
			applyTaskEvent(waiting, { type: "task.state", taskId: "upload-limits", at: at(13), state: "running" })
				.resumesAt,
		).toBeUndefined();
		// A phase only goes with a task still worked.
		expect(
			applyTaskEvent(waiting, {
				type: "task.state",
				taskId: "upload-limits",
				at: at(13),
				state: "queued",
				phase: "stalled",
			}).phase,
		).toBeUndefined();
		const other = applyTaskEvent(waiting, { type: "task.state", taskId: "214", at: at(14), state: "proven" });
		expect(other).toBe(waiting);
		const usage = applyTaskEvent(waiting, {
			type: "plan.usage",
			at: at(14),
			usage: { provider: "claude", fiveHourPct: 40, weekPct: 50 },
		});
		expect(usage).toBe(waiting);
		// An event about an agent the view does not hold changes nothing.
		const unknown = applyTaskEvent(issue214, {
			type: "arm.step",
			taskId: "214",
			at: at(1),
			arm: "aider",
			step: { index: 1, of: 2, text: "x" },
		});
		expect(unknown.arms).toEqual(issue214.arms);
	});
});

function uploadLimitsRacing(): TaskView {
	return reduceTaskEvents(uploadLimitsUnderstood, UPLOAD_LIMITS_EVENTS.slice(0, 5));
}

/** The scripted meta-harness run of upload-limits, as its log has it (Main §05), through to PR #231. */
async function writeUploadLimitsLog(queueDir: string): Promise<TaskLogEntry[]> {
	const writer = new TaskLogWriter(queueDir);
	const task = "upload-limits";
	const codex = { taskId: task, attempt: 1, arm: "a1", actor: "codex" };
	const claude = { taskId: task, attempt: 1, arm: "a2", actor: "claude" };
	const events = [
		{ type: "attempt.started", taskId: task, attempt: 1, at: at(0) },
		{ type: "arm.started", ...codex, at: at(0), model: "gpt-6.1-sol", sandbox: "a" },
		{ type: "arm.started", ...claude, at: at(0), model: "opus-5.5", sandbox: "b" },
		{ type: "arm.plan", ...codex, at: at(4), index: 4, of: 6, text: "running the API tests for R1–R3" },
		{ type: "arm.usage", ...codex, at: at(4), tokens: 31_200 },
		{ type: "arm.edit", ...codex, at: at(5), path: "src/lib/ratelimit.ts", added: 36, removed: 0 },
		{ type: "arm.edit", ...claude, at: at(5), path: "src/lib/ratelimit.ts", added: 41, removed: 0 },
		{ type: "arm.stalled", ...claude, at: at(6), quietMs: 90_000 },
		{ type: "arm.command", ...codex, at: at(7), command: "pnpm test", exitCode: 0, summary: "419 passing" },
		{ type: "arm.said", ...codex, at: at(7), change: { files: 4, added: 74, removed: 2 } },
		{ type: "arm.ended", ...codex, at: at(7), ending: "finished", durationMs: 7 * MINUTE },
		{ type: "arm.active", ...claude, at: at(7), quietMs: 60_000 },
		{
			type: "meta.checks",
			taskId: task,
			attempt: 1,
			at: at(8),
			checks: {
				a1: [
					{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0 in a clean checkout here" },
					{ name: "R1", kind: "requirement", passed: true, detail: "429 on the 11th request" },
				],
			},
		},
		{ type: "meta.proven", taskId: task, attempt: 1, at: at(9), arm: "a1", stopped: ["a2"], reason: "all passed" },
		{
			type: "arm.ended",
			...claude,
			at: at(9),
			ending: "superseded",
			why: "codex was proven",
			durationMs: 9 * MINUTE,
		},
		{
			type: "meta.pick",
			taskId: task,
			attempt: 1,
			at: at(9),
			picked: "a1",
			attempts: [{ arm: "a1" }, { arm: "a2" }],
			failed: {},
		},
		{
			type: "attempt.finished",
			taskId: task,
			attempt: 1,
			at: at(9),
			commit: "a4c9e12abc",
			gates: [{ command: "pnpm test", exitCode: 0, timedOut: false }],
		},
		{
			type: "task.verified",
			taskId: task,
			attempt: 1,
			at: at(9),
			commit: "a4c9e12abc",
			pullRequest: "https://github.com/scriptonia/scriptonia/pull/231",
		},
	];
	for (const event of events) await writer.write(event);
	return readTaskLog(queueDir, task);
}

describe("the task's log, read back as task events (E1)", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "task-states-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("streams a task's log as the events a screen applies, and replays it into the proven view", async () => {
		const entries = await writeUploadLimitsLog(root);
		const streamed: TaskEvent[] = [];
		for await (const event of readTaskEvents(root, "upload-limits")) streamed.push(event);
		expect(streamed).toEqual([...taskEventsOfLog(entries)]);
		expect(streamed.map((event) => event.type)).toEqual([
			"task.state",
			"arm.started",
			"arm.started",
			"arm.step",
			"arm.usage",
			"arm.phase",
			"arm.phase",
			"arm.phase",
			"arm.phase",
			"task.state",
			"arm.ended",
			"arm.phase",
			"proof.check",
			"task.state",
			"proof.check",
			"arm.ended",
			"arm.ended",
			"proof.check",
			"arm.ended",
			"task.proven",
			"task.pr",
		]);
		const seed: TaskView = { ...uploadLimitsUnderstood, arms: [], state: "queued" };
		const view = reduceTaskEvents(seed, streamed);
		expect(view.state).toBe("proven");
		expect(view.pullRequest).toEqual({ number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" });
		expect(view.proof).toMatchObject({ level: "L1", by: "codex", commit: "a4c9e12" });
		expect(view.proof?.checks.map((check) => [check.name, check.passed])).toEqual([
			["pnpm test", true],
			["R1", true],
		]);
		expect(view.arms).toEqual([
			{
				name: "codex",
				model: "gpt-6.1-sol",
				sandbox: "a",
				plan: { provider: "codex" },
				step: { index: 4, of: 6, text: "running the API tests for R1–R3" },
				tokens: 31_200,
				change: { files: 4, added: 74, removed: 2 },
				ended: { ending: "finished", picked: true, proven: true, durationMs: 7 * MINUTE },
				checks: view.proof?.checks,
			},
			{
				name: "claude",
				model: "opus-5.5",
				sandbox: "b",
				plan: { provider: "claude" },
				change: { files: 1, added: 41, removed: 0 },
				ended: { ending: "superseded", picked: false, why: "codex was proven", durationMs: 9 * MINUTE },
			},
		]);
	});

	it("gives the task's phase as its agents go: stalled, said done, verifying (M02)", async () => {
		const entries = await writeUploadLimitsLog(root);
		const reader = new TaskLogReader();
		const seed: TaskView = { ...uploadLimitsUnderstood, arms: [], state: "queued" };
		let view = seed;
		const phases: Array<[number, string, string | undefined]> = [];
		for (const entry of entries) {
			view = reduceTaskEvents(view, reader.events(entry));
			phases.push([entry.seq, view.state, view.phase]);
		}
		const at = (seq: number) => phases.find(([each]) => each === seq)?.slice(1);
		// One agent stalled while the other works: no stall for the task. The claim of done makes it said-done.
		expect(at(8)).toEqual(["running", undefined]);
		expect(view.arms.length).toBe(2);
		expect(at(10)).toEqual(["running", "said-done"]);
		expect(at(13)).toEqual(["running", "verifying"]);
		expect(at(entries.length)).toEqual(["proven", undefined]);

		// A lone agent that falls silent stalls the task, and its next output ends the stall.
		const alone: TaskLogEntry[] = [
			{ seq: 1, at: at0(), taskId: "229", actor: "relay", kind: "state", state: "running", attempt: 1 },
			{ seq: 2, at: at0(), taskId: "229", actor: "codex", kind: "start", model: "gpt-6.1-sol", sandbox: "a" },
			{ seq: 3, at: at0(), taskId: "229", actor: "codex", kind: "stall", quietMs: 90_000 },
			{ seq: 4, at: at0(), taskId: "229", actor: "codex", kind: "active", quietMs: 95_000 },
		];
		const seed229: TaskView = { ...seed, id: "229", name: "#229" };
		const stalled = reduceTaskEvents(seed229, taskEventsOfLog(alone.slice(0, 3)));
		expect(stalled).toMatchObject({ state: "running", phase: "stalled" });
		expect(stalled.arms[0]?.phase).toBe("stalled");
		const again = reduceTaskEvents(seed229, taskEventsOfLog(alone));
		expect(again.phase).toBeUndefined();
		expect(again.arms[0]?.phase).toBeUndefined();
	});

	it("reads a question, its answer, a wait at a plan's reset and a stop from the log", () => {
		const base = { at: at0(), taskId: "230" };
		const lines: TaskLogEntry[] = [
			{ ...base, seq: 1, actor: "relay", kind: "state", state: "running", attempt: 1 },
			{
				...base,
				seq: 2,
				actor: "claude",
				kind: "question",
				text: "UTC or the viewer's timezone?",
				choices: ["UTC"],
			},
			{ ...base, seq: 3, actor: "relay", kind: "state", state: "needs-answer" },
			{ ...base, seq: 4, actor: "you", kind: "answer", text: "UTC" },
			{ ...base, seq: 5, actor: "relay", kind: "state", state: "running" },
			{
				...base,
				seq: 6,
				actor: "relay",
				kind: "state",
				state: "waiting",
				provider: "claude",
				resumesAt: CLAUDE_RESET,
			},
		];
		expect([...taskEventsOfLog(lines)].map((event) => event.type)).toEqual([
			"task.state",
			"task.question",
			"task.state",
			"task.answered",
			"task.state",
			"task.waiting",
		]);
		const seed: TaskView = { ...uploadLimitsUnderstood, id: "230", arms: [] };
		const asked = reduceTaskEvents(seed, taskEventsOfLog(lines.slice(0, 3)));
		expect(asked).toMatchObject({
			state: "needs-answer",
			question: { text: "UTC or the viewer's timezone?", choices: [{ label: "UTC" }], arm: "claude" },
		});
		expect(reduceTaskEvents(seed, taskEventsOfLog(lines))).toMatchObject({
			state: "waiting",
			resumesAt: CLAUDE_RESET,
		});
		const stop: TaskLogEntry = {
			...base,
			seq: 7,
			actor: "relay",
			kind: "state",
			state: "stopped",
			reason: "no WebKit",
		};
		expect([...taskEventsOfLog([stop])]).toEqual([
			{ type: "task.stopped", taskId: "230", at: at0(), stop: { cause: "no WebKit" } },
		]);
	});
});

function at0(): number {
	return RACE_START;
}

function queueTask(extra: Partial<Task> = {}): Task {
	return {
		id: "t0001",
		slug: "export-tz",
		title: "Export timezones",
		brief: "Export timezones",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "queued",
		attempts: 0,
		maxAttempts: 2,
		branch: "relay/export-tz",
		budgets: { turns: 10 },
		history: [],
		createdAt: at(-60),
		updatedAt: at(-60),
		...extra,
	};
}

describe("taskViewFromRecords fills E1's fields", () => {
	it("maps a task back at a plan limit to waiting, and a parked question to needs-answer", () => {
		expect(stateOfTask(queueTask())).toBe("queued");
		const waiting = queueTask({ waiting: { since: at(0), reason: "Claude usage limit", provider: "claude" } });
		expect(stateOfTask(waiting)).toBe("waiting");
		// The reset comes from the provider's word when it gave one, else from the plan-usage meter (E2's stub).
		expect(taskViewFromRecords({ task: waiting, repo: { name: "scriptonia" } }).resumesAt).toBeUndefined();
		expect(
			taskViewFromRecords({
				task: waiting,
				repo: { name: "scriptonia" },
				planUsage: [{ provider: "claude", fiveHourPct: 100, weekPct: 60, resetsAt: CLAUDE_RESET }],
			}),
		).toMatchObject({ state: "waiting", resumesAt: CLAUDE_RESET });
		expect(
			taskViewFromRecords({
				task: { ...waiting, waiting: { ...waiting.waiting!, resumesAt: at(300) } },
				repo: { name: "scriptonia" },
			}).resumesAt,
		).toBe(at(300));
		// A waiting task that is claimed again is running, whatever its record still says.
		expect(stateOfTask({ ...waiting, status: "running" })).toBe("running");

		const asked = queueTask({
			status: "running",
			question: {
				text: "UTC or the viewer's timezone?",
				arm: "claude",
				askedAt: at(3),
				choices: ["UTC", "Viewer's"],
			},
		});
		expect(stateOfTask(asked)).toBe("needs-answer");
		expect(taskViewFromRecords({ task: asked, repo: { name: "scriptonia" } }).question).toEqual({
			text: "UTC or the viewer's timezone?",
			choices: [{ label: "UTC" }, { label: "Viewer's" }],
			arm: "claude",
			askedAt: at(3),
		});
		expect(stateOfTask({ ...asked, status: "verified" })).toBe("proven");
	});

	it("gives each agent its step, tokens, phase and change, and the task its phase, from the log's latest attempt", () => {
		const route = {
			type: "meta.route",
			taskId: "t0001",
			attempt: 2,
			kind: "feature",
			difficulty: "hard",
			arms: [
				{ id: "a1", harness: "codex", model: "openai/gpt-6.1-sol" },
				{ id: "a2", harness: "claude-code", model: "anthropic/opus-5.5" },
			],
		};
		const line = (seq: number, rest: Partial<TaskLogEntry>): TaskLogEntry =>
			({ seq, at: at(seq), taskId: "t0001", actor: "relay", ...rest }) as TaskLogEntry;
		const log: TaskLogEntry[] = [
			// The first attempt's lines are not the view's.
			line(1, { kind: "state", state: "running", attempt: 1 }),
			line(2, { actor: "codex", kind: "start", model: "gpt-6.1-sol", sandbox: "a", attempt: 1 }),
			line(3, { actor: "codex", kind: "tokens", tokens: 99_000, attempt: 1 }),
			line(4, { kind: "state", state: "queued", reason: "another attempt" }),
			line(5, { kind: "state", state: "running", attempt: 2 }),
			line(6, { actor: "codex", kind: "start", model: "gpt-6.1-sol", sandbox: "a", attempt: 2 }),
			line(7, { actor: "claude", kind: "start", model: "opus-5.5", sandbox: "b", attempt: 2 }),
			line(8, { actor: "codex", kind: "plan", index: 2, of: 5, text: "writing the limiter", attempt: 2 }),
			line(9, { actor: "codex", kind: "tokens", tokens: 18_400, attempt: 2 }),
			line(10, { actor: "codex", kind: "edit", path: "src/a.ts", added: 30, removed: 2, attempt: 2 }),
			line(11, { actor: "claude", kind: "stall", quietMs: 90_000, attempt: 2 }),
			line(12, {
				actor: "codex",
				kind: "said",
				claim: "done",
				change: { files: 2, added: 40, removed: 3 },
				attempt: 2,
			}),
		];
		const view = taskViewFromRecords({
			task: queueTask({ status: "running", attempts: 1 }),
			repo: { name: "scriptonia" },
			events: [{ type: "attempt.started", taskId: "t0001", attempt: 2 }, route],
			log,
		});
		expect(view.phase).toBe("said-done");
		expect(view.arms).toEqual([
			{
				name: "codex",
				model: "gpt-6.1-sol",
				sandbox: "a",
				plan: { provider: "codex" },
				step: { index: 2, of: 5, text: "writing the limiter" },
				tokens: 18_400,
				phase: "said-done",
				change: { files: 2, added: 40, removed: 3 },
			},
			{ name: "claude", model: "opus-5.5", sandbox: "b", plan: { provider: "claude" }, phase: "stalled" },
		]);
		// Without the claim, the one agent left working is stalled, and so is the task.
		const quiet = taskViewFromRecords({
			task: queueTask({ status: "running", attempts: 1 }),
			repo: { name: "scriptonia" },
			events: [{ type: "attempt.started", taskId: "t0001", attempt: 2 }, route],
			log: [...log.slice(0, 11), line(12, { actor: "codex", kind: "stall", quietMs: 90_000, attempt: 2 })],
		});
		expect(quiet.phase).toBe("stalled");
		// Relay checking outranks both: the run log's checks say verifying.
		const checking = taskViewFromRecords({
			task: queueTask({ status: "running", attempts: 1 }),
			repo: { name: "scriptonia" },
			events: [{ type: "attempt.started", taskId: "t0001", attempt: 2 }, route, { type: "meta.proven", arm: "a1" }],
			log,
		});
		expect(checking.phase).toBe("verifying");
	});
});

describe("the arms' activity (E1)", () => {
	it("reads exit codes, test counts and shell wrappers as a person would", () => {
		expect(exitCodeIn("Exit code 2\nlint failed")).toBe(2);
		expect(exitCodeIn("output\n\nCommand exited with code 1")).toBe(1);
		expect(exitCodeIn("killed")).toBeNull();
		expect(testSummary("  419 passing (3s)\n")).toBe("419 passing");
		expect(testSummary("Tests  2 failed | 417 passed (419)")).toBe("2 failed");
		expect(testSummary("== 12 passed, 0 failed in 1.2s ==")).toBe("12 passed");
		expect(testSummary("built in 3s")).toBeUndefined();
		expect(unwrapShell("bash -lc 'pnpm test'")).toBe("pnpm test");
		expect(unwrapShell('/bin/zsh -lc "ls -la"')).toBe("ls -la");
		expect(unwrapShell("pnpm test")).toBe("pnpm test");
		expect(changeOfDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@\n-a\n+b\n+c\n")).toEqual({
			files: 1,
			added: 2,
			removed: 1,
		});
		expect(changeOfDiff("")).toBeUndefined();
		expect(
			verdictFields({
				picked: "a1",
				checks: {
					a1: [
						{ name: "npm test", kind: "project", passed: true, detail: "" },
						{ name: "first", kind: "requirement", passed: true, detail: "" },
						{ name: "second", kind: "requirement", passed: true, detail: "" },
					],
					a2: [
						{ name: "npm test", kind: "project", passed: true, detail: "" },
						{ name: "first", kind: "requirement", passed: true, detail: "" },
						{ name: "second", kind: "requirement", passed: false, detail: "" },
					],
					a3: [],
				},
			}),
		).toEqual({ failed: { a2: ["R2"] }, requirements: "R1–R2" });
	});

	it("reports Relay's own worker's commands with exit codes and its edits, paths from the repository's root", () => {
		const events = relayToolEvents(
			[
				{ id: "c1", name: "bash", arguments: { command: "npm test" } },
				{ id: "c2", name: "bash", arguments: { command: "npm run lint" } },
				{
					id: "c3",
					name: "edit",
					arguments: { path: "/w/src/a.ts", edits: [{ oldText: "a\nb", newText: "a\nc\nd" }] },
				},
				{ id: "c4", name: "read", arguments: { path: "/w/src/a.ts" } },
			],
			[
				{ toolCallId: "c1", isError: false, content: [{ type: "text", text: "Tests 3 passed" }] },
				{
					toolCallId: "c2",
					isError: true,
					content: [{ type: "text", text: "1 problem\n\nCommand exited with code 1" }],
				},
				{ toolCallId: "c3", isError: false, content: [{ type: "text", text: "ok" }] },
				{ toolCallId: "c4", isError: false, content: [{ type: "text", text: "..." }] },
			],
			"/w",
		);
		expect(events).toEqual([
			{ type: "arm.command", actor: "relay", command: "npm test", exitCode: 0, summary: "3 passed" },
			{ type: "arm.command", actor: "relay", command: "npm run lint", exitCode: 1 },
			{ type: "arm.edit", actor: "relay", path: "src/a.ts", added: 2, removed: 1 },
		]);
	});

	it("says stalled once after the silence, and active once on the next output", async () => {
		const said: string[] = [];
		const watch = new StallWatch({ stalled: () => said.push("stalled"), active: () => said.push("active") }, 40);
		watch.start();
		await new Promise((resolve) => setTimeout(resolve, 120));
		watch.output();
		watch.output();
		watch.stop();
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(said).toEqual(["stalled", "active"]);
	});
});

/** Appends each event to the run's log in order, as the supervisor's own chain does. */
function intoLog(events: RunEventLog, taskId: string) {
	let chain: Promise<void> = Promise.resolve();
	return {
		onEvent: (event: ArmEvent) => {
			chain = chain.then(() => events.append({ ...event, taskId, attempt: 1 }));
		},
		flush: () => chain,
	};
}

describe("the meta-harness's arms write the task's log as they work (E1)", () => {
	let root: string;
	let repo: string;
	let home: string;
	let bin: string;
	let queueDir: string;
	let task: MetaTask;

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "task-states-arms-")));
		repo = join(root, "repo");
		home = join(root, "home");
		bin = join(root, "bin");
		queueDir = join(root, "queue");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		task = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Write the files",
			baseCommit: await armBaseCommit(repo),
			budgetUsd: 3,
		};
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	const PROFILE: TaskProfile = {
		kind: "other",
		difficulty: "medium",
		runnable: { ok: true, checks: [] },
		reason: "test",
	};
	const arm = (id: string, harness: ArmSpec["harness"], model = "default"): ArmSpec => ({
		id,
		harness,
		model,
		strategy: "direct",
		budgetUsd: 1,
		where: "local",
	});
	const plan = (arms: ArmSpec[]): RoutePlan => ({ arms, budgetUsd: 2, reason: "test" });
	const env = (extra: Record<string, string>) => ({
		PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
		HOME: home,
		...extra,
	});

	it("logs Claude Code's plan, edits, commands with exit codes and claim, and Codex's, each as it came", async () => {
		const events = new RunEventLog(join(queueDir, "runs", "r1"), "r1", Date.now, { queueDir });
		const log = intoLog(events, task.id);
		const runArms = createRunArms({
			dir: join(queueDir, "meta", "arms"),
			drivers: {
				// E8: the fakes read what to do from FAKE_* variables, which the arm's clean environment lets through here.
				"claude-code": cliArmDriver({
					harness: CLAUDE_CODE,
					env: env({ FAKE_CLAUDE_MODE: "log" }),
					allowEnv: ["FAKE_*"],
				}),
				codex: cliArmDriver({ harness: CODEX, env: env({}), allowEnv: ["FAKE_*"] }),
			},
			onEvent: log.onEvent,
		});
		await events.append({ type: "attempt.started", taskId: task.id, attempt: 1 });
		await events.append({
			type: "meta.route",
			taskId: task.id,
			attempt: 1,
			arms: [arm("a1", "claude-code"), arm("a2", "codex")],
		});
		const attempts = await runArms(
			task,
			PROFILE,
			plan([arm("a1", "claude-code"), arm("a2", "codex", "openai/gpt-5.6-sol")]),
		);
		await log.flush();
		expect(attempts.map((attempt) => attempt.ending)).toEqual(["finished", "finished"]);

		const entries = await readTaskLog(queueDir, task.id);
		const of = (actor: string) =>
			formatTaskLog(entries.filter((entry) => entry.actor === actor)).map((line) => line.slice(13).trimEnd());
		expect(of("claude").filter((line) => !line.includes("tokens") && !line.startsWith("claude  ended"))).toEqual([
			// The model Claude Code chose, from its stream's first line, in place of the route's "default".
			"claude  start  claude-sonnet-5-5               sandbox a",
			"claude  plan   2/3                             Writing claude.txt",
			// The tool each call is on while it runs (the canvas match, lane "while it runs": T08's tool column).
			"claude  tool   Write claude.txt                running",
			"claude  write  claude.txt                      +2",
			"claude  tool   Edit README.md                  running",
			"claude  edit   README.md                       +1",
			"claude  plan   3/3                             Running the checks",
			"claude  tool   Bash npm test                   running",
			"claude  run    npm test                        3 passed · claim",
			"claude  tool   Bash npm run lint               running",
			"claude  run    npm run lint                    exit 2",
			"claude  said   done",
		]);
		// Its tokens: fresh input, output and cache writes of every message (5,400 each), never cache reads.
		expect(entries.filter((entry) => entry.actor === "claude" && entry.kind === "tokens").at(-1)).toMatchObject({
			tokens: 6 * 5_400,
		});
		expect(entries.find((entry) => entry.actor === "claude" && entry.kind === "ended")).toMatchObject({
			ending: "finished",
			change: { files: 2, added: 3, removed: 0 },
			arm: "a1",
			attempt: 1,
		});
		expect(of("codex").filter((line) => !line.includes("tokens") && !line.startsWith("codex   ended"))).toEqual([
			"codex   start  gpt-5.6-sol                     sandbox b",
			"codex   tool   Bash ls                         running",
			"codex   run    ls                              exit 0",
			// Its reasoning, line breaks kept (the canvas match, lane "while it runs": T09's think rows).
			'codex   think  "I should write codex.txt"',
			"codex   write  codex.txt",
			"codex   said   done",
		]);
		// The run's own log has the same events, in the order they came.
		expect(entries[0]).toMatchObject({ kind: "state", state: "running" });
	});

	it("logs an agent silent for longer than stall_after as stalled, and active again when it prints", async () => {
		const events = new RunEventLog(join(queueDir, "runs", "r2"), "r2", Date.now, { queueDir });
		const log = intoLog(events, task.id);
		const runArms = createRunArms({
			dir: join(queueDir, "meta", "arms"),
			drivers: {
				"claude-code": cliArmDriver({
					harness: CLAUDE_CODE,
					env: env({ FAKE_CLAUDE_MODE: "file", FAKE_CLAUDE_DELAY_MS: "900" }),
					allowEnv: ["FAKE_*"],
				}),
			},
			onEvent: log.onEvent,
			stallAfterMs: 250,
		});
		await runArms(task, PROFILE, plan([arm("a1", "claude-code")]));
		await log.flush();
		const kinds = (await readTaskLog(queueDir, task.id)).map((entry) => entry.kind);
		// Silence before its first line and during its long turn is a stall; each next line ends it, once.
		const quiet = kinds.filter((kind) => kind === "stall" || kind === "active");
		expect(quiet.slice(0, 2)).toEqual(["stall", "active"]);
		expect(quiet.every((kind, index) => kind === (index % 2 === 0 ? "stall" : "active"))).toBe(true);
		expect(kinds.indexOf("active")).toBeLessThan(kinds.indexOf("said"));
	});
});

/** A Relay worker, scripted: it reports a command as the real one does after each turn, and writes its answer. */
class ScriptedWorker implements TaskRunner {
	constructor(private readonly answer: string) {}
	async run(request: RunRequest): Promise<RunResult> {
		request.onEvent?.({ type: "arm.command", actor: "relay", command: "cat README.md", exitCode: 0 });
		writeFileSync(join(request.cwd, "answer.txt"), `${this.answer}\n`);
		request.onEvent?.({ type: "arm.edit", actor: "relay", path: "answer.txt", write: true, added: 1 });
		request.onCost?.(0.1);
		return {};
	}
}

describe("the meta runner and the queue's own runner write the task's log under the supervisor (E1)", () => {
	let root: string;
	let repo: string;
	let stateDir: string;
	let store: QueueStore;
	const commands: QueueCommands = { initialize: [], maintenance: [], gates: ['test "$(cat answer.txt)" = 42'] };

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "task-states-queue-"));
		repo = join(root, "repo");
		stateDir = join(root, "state");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	it("meta on: each arm's start, commands, claim and end, Relay's checks, the verdicts and the task's states", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const workers: Record<string, TaskRunner> = { a1: new ScriptedWorker("41"), a2: new ScriptedWorker("42") };
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ScriptedWorker("0"),
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: (spec: ArmSpec) => workers[spec.id],
				// The queue's default model: a "default" Relay arm's start names it (the audit's fixes).
				relayModel: "anthropic/claude-opus-5-5",
				worktreesDir: join(stateDir, "worktrees"),
				e2b: false,
				attempts: 2,
			}),
		});
		const summary = await runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events: new RunEventLog(join(stateDir, "runs", "r1"), "r1", Date.now, { queueDir: stateDir }),
		});
		expect(summary.verified).toBe(1);
		const lines = formatTaskLog(await readTaskLog(stateDir, "t0001")).map((line) =>
			line
				.slice(13)
				.replace(/\s+$/u, "")
				.replace(/ \d+s$/u, " Ns")
				.replace(/[0-9a-f]{7}/u, "<sha>"),
		);
		expect(lines[0]).toBe("relay   state  running");
		const rest = lines.slice(1);
		for (const line of [
			"relay   start  claude-opus-5-5                 sandbox a",
			"relay   start  claude-opus-5-5                 sandbox b",
		]) {
			expect(rest.filter((each) => each === line)).toHaveLength(1);
		}
		// Each arm's own lines, whichever order the two came in.
		for (const line of [
			"relay   run    cat README.md                   exit 0",
			"relay   write  answer.txt                      +1",
			"relay   said   done",
		]) {
			expect(rest.filter((each) => each === line)).toHaveLength(2);
		}
		expect(rest.filter((each) => each.startsWith("relay   ended  finished"))).toHaveLength(2);
		// Relay's checks of each attempt on a clean checkout, the verdicts, its own check of the picked change, and proven.
		const tail = rest.slice(rest.findIndex((line) => line.includes("· clean")));
		expect(tail).toEqual([
			'relay   run    test "$(cat answer.txt)" = 42 · clean exit 1',
			'relay   run    test "$(cat answer.txt)" = 42 · clean exit 0',
			'relay   failed ✗ relay · test "$(cat answer.txt)" = 42',
			'relay   run    test "$(cat answer.txt)" = 42 · clean · <sha> exit 0',
			"relay   state  proven                          <sha>",
		]);
		// The queue's own worker's claim is not said again under the meta-harness, and the picked arm has its verdict.
		const entries = await readTaskLog(stateDir, "t0001");
		expect(entries.filter((entry) => entry.kind === "said")).toHaveLength(2);
		expect(entries.find((entry) => entry.kind === "verdict" && entry.verdict === "proven")).toMatchObject({
			about: "relay",
			arm: "a2",
			level: "L1",
		});
	});

	it("meta off: the queue's own worker's commands, its claim, Relay's check with its exit code, and proven", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt" });
		const summary = await runSupervisor({
			repo,
			store,
			runner: new ScriptedWorker("42"),
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events: new RunEventLog(join(stateDir, "runs", "r2"), "r2", Date.now, { queueDir: stateDir }),
		});
		expect(summary.verified).toBe(1);
		const lines = formatTaskLog(await readTaskLog(stateDir, "t0001")).map((line) =>
			line
				.slice(13)
				.replace(/\s+$/u, "")
				.replace(/[0-9a-f]{7}/u, "<sha>"),
		);
		expect(lines).toEqual([
			"relay   state  running",
			"relay   run    cat README.md                   exit 0",
			"relay   write  answer.txt                      +1",
			"relay   said   done",
			'relay   run    test "$(cat answer.txt)" = 42 · clean · <sha> exit 0',
			"relay   proven ✓ relay · L1",
			"relay   state  proven                          <sha>",
		]);
		// And the view replayed from it: proven at L1 by Relay's check, with no agent rows for the queue's own worker.
		const view = reduceTaskEvents(
			{ ...uploadLimitsUnderstood, id: "t0001", arms: [], state: "queued" },
			taskEventsOfLog(await readTaskLog(stateDir, "t0001")),
		);
		expect(view).toMatchObject({
			state: "proven",
			proof: { level: "L1", checks: [{ kind: "project", passed: true }] },
		});
		expect(view.arms).toEqual([]);
	});
});
