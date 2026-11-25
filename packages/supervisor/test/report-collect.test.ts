import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePlanRecord } from "../src/plans.js";
import { collectReport, type LoggedEvent, parseEventLog } from "../src/report/collect.js";
import {
	ATTEMPTS_HEADING,
	hasAttemptsTable,
	needsYou,
	renderReport,
	withoutAttemptsTable,
} from "../src/report/render.js";
import { emptySetupRecord, writeSetupRecord } from "../src/setup.js";
import type { Task } from "../src/types.js";
import { git, initRepo, scratch } from "./helpers.js";

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "t0001",
		slug: "add-a-helper",
		title: "Add a helper",
		brief: "Add a helper",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "verified",
		attempts: 1,
		maxAttempts: 2,
		branch: "relay/add-a-helper",
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

const at = (minute: number) => `2026-09-15T22:${String(minute).padStart(2, "0")}:00.000Z`;

describe("collectReport (D-44)", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("report-collect-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("reads attempts, tests, changes, commits, steering and a timeline from the log, the artifacts and git", async () => {
		git(repo, "checkout", "-q", "-b", "relay/add-a-helper");
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "helper.js"), "export const helper = 1;\n");
		writeFileSync(join(repo, "helper.test.js"), "test\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "Add a helper");
		mkdirSync(join(repo, ".relay", "reports"), { recursive: true });
		writeFileSync(join(repo, ".relay", "reports", "2026-09-15-add-a-helper.md"), "report\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "Add the relay queue report for add-a-helper");
		git(repo, "checkout", "-q", "main");
		const runDir = join(root, "run");
		mkdirSync(join(runDir, "artifacts"), { recursive: true });
		writeFileSync(
			join(runDir, "artifacts", "d1.xml"),
			'<testsuites><testcase classname="helper" name="works" time="0.004"/><testcase classname="helper" name="fails"><failure message="no"/></testcase></testsuites>',
		);
		const events: LoggedEvent[] = [
			{ ts: at(0), run: "r1", type: "run.started", model: "openai-codex/gpt-5.6-sol", base: "main" },
			{
				ts: at(1),
				run: "r1",
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				branch: "relay/add-a-helper",
				base: "main",
			},
			{ ts: at(2), run: "r1", type: "attempt.progress", taskId: "t0001", attempt: 1, turn: 1 },
			{
				ts: at(3),
				run: "r1",
				type: "attempt.stuck",
				taskId: "t0001",
				attempt: 1,
				signal: "idle",
				detail: "3 turns in a row without a tool call",
				turn: 3,
			},
			{
				ts: at(4),
				run: "r1",
				type: "attempt.viability",
				taskId: "t0001",
				attempt: 1,
				viable: true,
				reason: "It is close.",
				nextStep: "Run the tests.",
			},
			{ ts: at(5), run: "r1", type: "attempt.handoff", taskId: "t0001", attempt: 1, handoff: 1, turn: 3 },
			{
				ts: at(6),
				run: "r1",
				type: "check.tests",
				taskId: "t0001",
				attempt: 1,
				command: "npm test",
				artifact: "artifacts/d1.xml",
				digest: "d1",
				tests: 2,
				failed: 1,
				skipped: 0,
			},
			{
				ts: at(7),
				run: "r1",
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "verified",
				startedAt: 1,
				finishedAt: 2,
				turns: 9,
				costUsd: 0.4,
				budget: "turns",
				gates: [{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 50, test: true }],
			},
			{
				ts: at(8),
				run: "r1",
				type: "task.verified",
				taskId: "t0001",
				attempt: 1,
				pullRequest: "https://github.com/acme/lib/pull/5",
			},
			{
				ts: at(9),
				run: "r1",
				type: "run.finished",
				verified: 1,
				parked: 0,
				retried: 0,
				interrupted: 0,
				costUsd: 0.4,
				stopReason: "drained",
			},
		];

		const data = await collectReport({
			events,
			runDir,
			repo,
			repoName: "acme/lib",
			fullName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task(), task({ id: "t0002", title: "Later", status: "queued", branch: "relay/later" })],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(9)),
			readLearning: async () => [{ at: Date.parse(at(5)), summary: "Remember it", expected: "Less", edits: [] }],
		});

		expect(data).toMatchObject({
			title: "Add a helper",
			model: "openai-codex/gpt-5.6-sol",
			stopReason: "drained",
			base: "main",
			waiting: [{ id: "t0002", title: "Later", status: "queued" }],
		});
		const [collected] = data.tasks;
		expect(collected).toMatchObject({
			id: "t0001",
			state: "verified",
			outcome: "verified",
			pullRequest: "https://github.com/acme/lib/pull/5",
			attempts: [
				{
					attempt: 1,
					outcome: "verified",
					turns: 9,
					costUsd: 0.4,
					budget: "turns",
					gates: [{ command: "npm test", test: true }],
				},
			],
		});
		expect(collected?.checks[0]?.tests.map((test) => [test.name, test.status])).toEqual([
			["works", "pass"],
			["fails", "fail"],
		]);
		expect(collected?.changes).toEqual([
			{ path: "helper.test.js", status: "added", major: false, reason: "tests" },
			{ path: "src/helper.js", status: "added", major: true, reason: "source, so behaviour may change" },
		]);
		expect(collected?.commits.map((commit) => commit.subject)).toEqual([
			"Add a helper",
			"Add the relay queue report for add-a-helper",
		]);
		expect(collected?.steering.map((line) => line.text)).toEqual([
			"looked stuck at turn 3: 3 turns in a row without a tool call",
			"its model was asked whether the task can still be finished and said yes: It is close. Suggested next step: Run the tests.",
			"a fresh session took over, starting from a handoff note",
		]);
		expect(collected?.learning).toHaveLength(1);
		expect(data.timeline.some((line) => line.text.includes("progress"))).toBe(false);
		expect(data.timeline[0]?.text).toBe("run started with openai-codex/gpt-5.6-sol on main");
		expect(data.timeline.at(-1)?.text).toBe(
			"run finished: 1 done, 0 stopped or needing you, 0 tried again, $0.40 spent",
		);
	});

	it("reports one task with the attempt that just ended, before its record reaches the log", async () => {
		const record = {
			attempt: 1,
			outcome: "blocked" as const,
			startedAt: 10,
			finishedAt: 20,
			turns: 4,
			costUsd: 0.05,
			detail: "The agent reported it is blocked: no network.\n\nDetails follow.",
		};

		const data = await collectReport({
			events: [],
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task({ status: "running" })],
			startedAt: 10,
			finishedAt: 30,
			taskId: "t0001",
			pending: {
				record,
				state: "parked",
				parkedReason: "The agent reported it is blocked: no network. (attempt 1 of 2)",
			},
		});

		expect(data).toMatchObject({ title: "Add a helper", branch: "relay/add-a-helper", waiting: [] });
		expect(data.tasks[0]).toMatchObject({
			state: "parked",
			outcome: "blocked",
			parkedReason: "The agent reported it is blocked: no network. (attempt 1 of 2)",
			attempts: [{ attempt: 1, outcome: "blocked", turns: 4, detail: record.detail }],
			changes: [],
			commits: [],
		});
		expect(data.tasks[0]?.steering.map((line) => line.text)).toEqual([
			"the agent wrote BLOCKED.md, and the task needs you: The agent reported it is blocked: no network. (attempt 1 of 2)",
		]);
		expect(data.timeline.map((line) => line.text)).toEqual(["t0001 try 1 ended: needs you"]);
	});

	it("says which blueprint commands this machine did not use, first, in the run's report and each task's (REPO-03)", async () => {
		/* A teammate's e2e command failed here, so it was not a gate; the guard put the build off. Every "verified" in
		   this run means less than the file says, and the pull request's own report must say so. A command setup left
		   out of the file is not repeated: it is not in the blueprint, so nobody expects it to be a gate. */
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), "test:\n  - npm test\n  - npm run test:e2e\n");
		const queueDir = join(root, "queue");
		await writeSetupRecord(queueDir, {
			...emptySetupRecord(at(0)),
			verified: [{ field: "test", command: "npm test", at: at(0), how: "passed" }],
			unverified: [
				{ field: "test", command: "npm run test:e2e", reason: "exit 1, 2 failed", at: at(0) },
				{ field: "lint", command: "npm run lint", reason: "exit 2", at: at(0) },
			],
			notYetVerified: [{ field: "build", command: "npm run build", reason: "put off by the ten-minute guard" }],
		});
		const options = {
			events: [],
			repo,
			queueDir,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(1)),
		};

		const run = await collectReport(options);
		const one = await collectReport({ ...options, taskId: "t0001" });

		expect(run.notGates).toEqual([
			{ field: "test", command: "npm run test:e2e", reason: "exit 1, 2 failed", kind: "failed" },
			{ field: "build", command: "npm run build", reason: "put off by the ten-minute guard", kind: "deferred" },
		]);
		expect(one.notGates).toEqual(run.notGates);
		const needs = needsYou(run);
		expect(needs[0]?.text).toContain(
			"`npm run test:e2e` is in the blueprint's test but was not a gate on this machine",
		);
		expect(needs[0]?.text).toContain("The tasks were verified without it");
		expect(needs[1]?.text).toContain("`npm run build` (build) was put off by setup's ten-minute guard");
		expect(renderReport(one, "r").text).toContain("npm run test:e2e");

		// Without a record there is nothing to say: the file's commands are the gates, as they always were.
		expect((await collectReport({ ...options, queueDir: join(root, "no-queue") })).notGates).toBeUndefined();
	});

	it("says under Needs you what is being done about a failing command: the task queued to fix it, or the branch it passes on (REPO-06)", async () => {
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), "test:\n  - npm run test:e2e\nlint: []\nbuild: []\n");
		const queueDir = join(root, "queue");
		await writeSetupRecord(queueDir, {
			...emptySetupRecord(at(0)),
			base: "origin/main",
			unverified: [
				// Left out of the file by setup, with a task queued to fix it.
				{ field: "test", command: "npm test", reason: "exit 1, 40 passed, 3 failed", at: at(0) },
				// Left out, and fixed on a task's branch that is not merged yet.
				{
					field: "lint",
					command: "npm run lint",
					reason: "exit 1",
					at: at(0),
					passedOn: { task: "t0002", branch: "relay/fix-lint", commit: "abc", at: at(0) },
				},
				// Left out, and nobody is on it: the file's own note is all there is to say, as before.
				{ field: "build", command: "npm run build", reason: "exit 2", at: at(0) },
				// In the file, failing here, with a task queued to fix it.
				{ field: "test", command: "npm run test:e2e", reason: "exit 1", at: at(0) },
			],
		});
		const tasks = [
			task({
				id: "t0001",
				status: "queued",
				title: "Fix the 3 failing tests in 2 files",
				fixes: { field: "test", command: "npm test" },
			}),
			task({
				id: "t0002",
				slug: "fix-lint",
				branch: "relay/fix-lint",
				title: "Fix lint",
				fixes: { field: "lint", command: "npm run lint" },
			}),
			task({
				id: "t0003",
				status: "queued",
				title: "Fix e2e",
				fixes: { field: "test", command: "npm run test:e2e" },
			}),
			// A task a person took off the queue fixes nothing.
			task({
				id: "t0004",
				status: "removed",
				title: "Fix the build",
				fixes: { field: "build", command: "npm run build" },
			}),
		];

		const data = await collectReport({
			events: [],
			repo,
			queueDir,
			repoName: "acme/lib",
			runId: "r1",
			// A task that builds on another starts from its branch; setup tried the commands on the queue's base.
			baseBranch: "relay/fix-part-one",
			tasks,
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(1)),
		});

		expect(data.notGates).toEqual([
			{
				field: "test",
				command: "npm test",
				reason: "exit 1, 40 passed, 3 failed",
				kind: "left_out",
				base: "origin/main",
				fix: { id: "t0001", title: "Fix the 3 failing tests in 2 files" },
			},
			{
				field: "lint",
				command: "npm run lint",
				reason: "exit 1",
				kind: "left_out",
				base: "origin/main",
				passedOn: { task: "t0002", branch: "relay/fix-lint" },
			},
			{
				field: "test",
				command: "npm run test:e2e",
				reason: "exit 1",
				kind: "failed",
				base: "origin/main",
				fix: { id: "t0003", title: "Fix e2e" },
			},
		]);
		const needs = needsYou(data).map((item) => item.text);
		expect(needs[0]).toBe(
			"`npm test` (test) did not pass on origin/main when setup tried it, so it is not a gate on this machine and the tasks were verified without it: exit 1, 40 passed, 3 failed. t0001 Fix the 3 failing tests in 2 files is queued to fix it, and it becomes a gate once that task is verified and its branch merged",
		);
		expect(needs[1]).toBe(
			"`npm run lint` (lint) did not pass on origin/main when setup tried it, so it is not a gate on this machine and the tasks other than t0002 were verified without it: exit 1. It passes on `relay/fix-lint`, the branch of t0002, and it becomes a gate once that branch is merged: the first `relay queue run` after that tries it before any task",
		);
		expect(needs[2]).toContain("`npm run test:e2e` is in the blueprint's test but was not a gate on this machine");
		expect(needs[2]).toContain("t0003 Fix e2e is queued to fix it");
		expect(needs.join("\n")).not.toContain("npm run build");
	});

	it("says in a fix task's report that its command still fails on its branch, and in the timeline how it went (REPO-06)", async () => {
		const events: LoggedEvent[] = [
			{
				ts: at(1),
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				branch: "relay/add-a-helper",
				base: "main",
			},
			{
				ts: at(2),
				type: "fix.tried",
				taskId: "t0001",
				attempt: 1,
				field: "test",
				command: "npm test",
				branch: "relay/add-a-helper",
				commit: "abc",
				outcome: "failed",
				detail: "exit 1, 41 passed, 2 failed",
			},
			{ ts: at(3), type: "task.verified", taskId: "t0001", attempt: 1, commit: "abc" },
		];

		const data = await collectReport({
			events,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task({ fixes: { field: "test", command: "npm test" } })],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(4)),
			taskId: "t0001",
		});

		expect(data.tasks[0]?.fix).toEqual({
			field: "test",
			command: "npm test",
			branch: "relay/add-a-helper",
			outcome: "failed",
			detail: "exit 1, 41 passed, 2 failed",
		});
		expect(needsYou(data).map((item) => item.text)).toContain(
			"t0001 Add a helper was chosen to fix `npm test`, which still fails on `relay/add-a-helper`: exit 1, 41 passed, 2 failed. It is still not a gate, and the task was verified without it",
		);
		expect(data.timeline.map((line) => line.text)).toContain("t0001 `npm test` still fails on relay/add-a-helper");
		// A pass is said by its command's line, from setup.json, which keeps it until the command is a gate.
		const passed = await collectReport({
			events: events.map((event) =>
				event.type === "fix.tried" ? { ...event, outcome: "passed", detail: undefined } : event,
			),
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task({ fixes: { field: "test", command: "npm test" } })],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(4)),
			taskId: "t0001",
		});
		expect(
			needsYou(passed)
				.map((item) => item.text)
				.join("\n"),
		).not.toContain("npm test");
		expect(passed.timeline.map((line) => line.text)).toContain("t0001 `npm test` passes on relay/add-a-helper");
	});

	it("reads the usage limit that stopped a run", async () => {
		const retryAt = Date.parse("2026-10-16T10:12:45Z");
		const data = await collectReport({
			events: [
				{
					ts: at(1),
					run: "r1",
					type: "run.finished",
					verified: 0,
					parked: 0,
					retried: 0,
					interrupted: 1,
					costUsd: 0,
					stopReason: "provider_limit",
					providerLimit: { message: "You have hit your ChatGPT usage limit.", retryAt },
				},
			],
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(1)),
		});

		expect(data).toMatchObject({
			stopReason: "provider_limit",
			providerLimit: { message: "You have hit your ChatGPT usage limit.", retryAt },
		});
	});

	it("reads the ceiling that stopped a run, and a task a person cancelled mid-attempt", async () => {
		const data = await collectReport({
			events: [
				{
					ts: at(0),
					run: "r1",
					type: "attempt.started",
					taskId: "t0001",
					attempt: 1,
					branch: "relay/add-a-helper",
				},
				{
					ts: at(1),
					run: "r1",
					type: "control.applied",
					taskId: "t0001",
					attempt: 1,
					commandId: "c-1",
					action: "message",
					text: "use   the v2 API",
				},
				{
					ts: at(2),
					run: "r1",
					type: "control.applied",
					taskId: "t0001",
					attempt: 1,
					commandId: "c-2",
					action: "budget",
					turns: 40,
					usd: 1.5,
				},
				{
					ts: at(3),
					run: "r1",
					type: "attempt.finished",
					taskId: "t0001",
					attempt: 1,
					outcome: "interrupted",
					startedAt: Date.parse(at(0)),
					finishedAt: Date.parse(at(3)),
					detail: "cancelled by a person: wrong approach",
				},
				{ ts: at(3), run: "r1", type: "task.cancelled", taskId: "t0001", attempt: 1, note: "wrong approach" },
				{
					ts: at(4),
					run: "r1",
					type: "run.finished",
					verified: 0,
					parked: 0,
					retried: 0,
					interrupted: 0,
					cancelled: 1,
					costUsd: 0,
					stopReason: "ceiling",
					ceiling: "the repository's daily ceiling of $5.00 was reached",
				},
			],
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task({ status: "removed" })],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(4)),
		});

		expect(data).toMatchObject({
			stopReason: "ceiling",
			ceiling: "the repository's daily ceiling of $5.00 was reached",
		});
		expect(data.tasks[0]).toMatchObject({ state: "removed", removedReason: "cancelled by a person: wrong approach" });
		expect(data.tasks[0]?.steering.map((line) => line.text)).toEqual([
			'a person told the session: "use the v2 API"',
			"a person set the attempt's budget to 40 turns and $1.50 of spend",
		]);
		expect(data.timeline.map((line) => line.text)).toEqual([
			"t0001 try 1 started on relay/add-a-helper",
			't0001 a person told the session: "use the v2 API"',
			"t0001 a person set the attempt's budget to 40 turns and $1.50 of spend",
			"t0001 try 1 ended: interrupted",
			"t0001 cancelled by a person: wrong approach",
			"run finished: 0 done, 0 stopped or needing you, 0 tried again, 1 cancelled, $0.00 spent",
		]);
	});

	it("reads a task moved past a parked one, a blocked retry and a request check that sent work back (D-74, D-75)", async () => {
		const data = await collectReport({
			events: [
				{ ts: at(0), run: "r1", type: "task.rebased", taskId: "t0001", passedOver: "t0000" },
				{
					ts: at(0),
					run: "r1",
					type: "attempt.started",
					taskId: "t0001",
					attempt: 1,
					branch: "relay/add-a-helper",
				},
				{
					ts: at(1),
					run: "r1",
					type: "attempt.finished",
					taskId: "t0001",
					attempt: 1,
					outcome: "blocked",
					startedAt: Date.parse(at(0)),
					finishedAt: Date.parse(at(1)),
				},
				{ ts: at(1), run: "r1", type: "task.retry", taskId: "t0001", attempt: 1, outcome: "blocked" },
				{
					ts: at(1),
					run: "r1",
					type: "attempt.started",
					taskId: "t0001",
					attempt: 2,
					branch: "relay/add-a-helper",
				},
				{
					ts: at(2),
					run: "r1",
					type: "request.check",
					taskId: "t0001",
					attempt: 2,
					turn: 9,
					unmet: [{ requirement: "prints `N not run`", problem: "It does not." }],
				},
				{ ts: at(2), run: "r1", type: "request.check", taskId: "t0001", attempt: 2, turn: 12, unmet: [] },
			],
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task({ status: "running" })],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(3)),
		});

		expect(data.tasks[0]?.steering.map((line) => line.text)).toEqual([
			"built on the base branch instead of t0000, which stopped",
			"the agent wrote BLOCKED.md; its note went to a second try, told what BLOCKED.md is for",
			'checked against the request at turn 9, and sent back for 1 detail it may not meet: "prints `N not run`"',
		]);
		expect(data.timeline.map((line) => line.text)).toEqual([
			"t0001 builds on the base branch instead: t0000 stopped",
			"t0001 try 1 started on relay/add-a-helper",
			"t0001 try 1 ended: needs you",
			"t0001 gets another try",
			"t0001 try 2 started on relay/add-a-helper",
			"t0001 request check sent the work back: 1 detail may not be met",
			"t0001 request check found every stated detail met",
		]);
	});

	it("reads an attempt a person paused at the end of its turn, and a pause a resume called off (DASH-10)", async () => {
		const data = await collectReport({
			events: [
				{
					ts: at(0),
					run: "r1",
					type: "attempt.started",
					taskId: "t0001",
					attempt: 1,
					branch: "relay/add-a-helper",
				},
				{
					ts: at(1),
					run: "r1",
					type: "control.applied",
					taskId: "t0001",
					attempt: 1,
					commandId: "c-1",
					action: "resume",
					cleared: true,
				},
				{
					ts: at(1),
					run: "r1",
					type: "control.applied",
					taskId: "t0001",
					attempt: 1,
					commandId: "c-2",
					action: "resume",
				},
				{
					ts: at(2),
					run: "r1",
					type: "control.applied",
					taskId: "t0001",
					attempt: 1,
					commandId: "c-3",
					action: "pause",
					turn: 7,
					reason: "lunch",
				},
				{
					ts: at(3),
					run: "r1",
					type: "attempt.finished",
					taskId: "t0001",
					attempt: 1,
					outcome: "interrupted",
					startedAt: Date.parse(at(0)),
					finishedAt: Date.parse(at(3)),
					turns: 7,
					detail: "paused by a person: lunch",
				},
				{ ts: at(3), run: "r1", type: "task.paused", taskId: "t0001", attempt: 1, turns: 7, reason: "lunch" },
				{
					ts: at(4),
					run: "r1",
					type: "run.finished",
					verified: 0,
					parked: 0,
					retried: 0,
					interrupted: 1,
					paused: 1,
					costUsd: 0,
					stopReason: "paused",
				},
			],
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task({ status: "queued" })],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(4)),
		});

		expect(data.stopReason).toBe("paused");
		expect(data.tasks[0]).toMatchObject({ state: "unfinished" });
		// A resume that called nothing off changed nothing, so it is not steering.
		expect(data.tasks[0]?.steering.map((line) => line.text)).toEqual([
			"a person resumed the queue before the attempt reached the end of its turn, so it went on",
			"a person paused the attempt, which stopped at the end of turn 7: lunch",
		]);
		expect(data.timeline.map((line) => line.text)).toEqual([
			"t0001 try 1 started on relay/add-a-helper",
			"t0001 a person resumed the queue before the attempt reached the end of its turn, so it went on",
			"t0001 a person resumed the queue",
			"t0001 a person paused the attempt, which stopped at the end of turn 7: lunch",
			"t0001 try 1 ended: interrupted, 7 turns",
			"t0001 paused, back in the queue; the next run resumes its session",
			"run finished: 0 done, 0 stopped or needing you, 0 tried again, 1 paused, $0.00 spent",
		]);
	});

	it("puts a Decider the run replaced in the run report's steering and timeline, and not in a task's report (D-61)", async () => {
		const events: LoggedEvent[] = [
			{ ts: at(0), run: "r1", type: "run.started", model: "anthropic/claude-sonnet-5", base: "main" },
			{
				ts: at(1),
				run: "r1",
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				branch: "relay/add-a-helper",
			},
			{
				ts: at(2),
				run: "r1",
				type: "decider.replaced",
				from: "anthropic/claude-fable-5-1",
				to: "anthropic/claude-fable-5",
				reason: "Claude Code 2.1.75 does not support this model;   version 2.1.251 or newer is required.",
			},
			{ ts: at(3), run: "r1", type: "task.verified", taskId: "t0001" },
		];
		const options = {
			events,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(3)),
		};
		const line =
			"the provider refused the Decider's model anthropic/claude-fable-5-1, so anthropic/claude-fable-5 was the Decider from then on. The provider said: Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required.";

		const run = await collectReport(options);
		expect(run.steering).toEqual([{ at: Date.parse(at(2)), text: line }]);
		expect(run.timeline.map((entry) => entry.text)).toContain(line);
		const { text } = renderReport(run, "r1");
		expect(text).toContain(`- 22:02:00: ${line}`);

		const one = await collectReport({ ...options, taskId: "t0001" });
		expect(one.steering).toBeUndefined();
		expect(one.timeline.map((entry) => entry.text)).not.toContain(line);
	});

	it("reads an event log line by line, skipping a torn last line", () => {
		expect(
			parseEventLog('{"type":"run.started","ts":"x"}\n\n{"type":"task.verified","taskId":"t1"}\n{"type":"att').map(
				(event) => event.type,
			),
		).toEqual(["run.started", "task.verified"]);
	});
});

describe("collectReport with routing (D-46, D-47)", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("report-collect-route-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("reads each task's route from the log, and its plan from beside the queue", async () => {
		const queueDir = join(root, "queue");
		const planId = "plan-20260915T210000Z-aa11";
		await writePlanRecord(queueDir, {
			id: planId,
			createdAt: Date.parse("2026-09-15T21:00:00Z"),
			prompt: "Add string helpers\n\nWith tests for each.",
			decider: "faux/decider",
			costUsd: 0.05,
			calls: 1,
			taskIds: ["t0001", "t0002"],
		});
		const events: LoggedEvent[] = [
			{ ts: at(0), run: "r1", type: "run.started", model: "faux/default", base: "main", deciderBudgetUsd: 1.5 },
			{
				ts: at(1),
				run: "r1",
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				branch: "relay/add-a-helper",
				base: "main",
			},
			{
				ts: at(2),
				run: "r1",
				type: "route.assigned",
				taskId: "t0001",
				tier: "strong",
				model: "faux/strong",
				decider: "faux/decider",
				row: "unprofiled",
				reviewAtDone: false,
				policyVersion: "abc123def456",
				costUsd: 0,
				skipped: "budget",
			},
			{
				ts: at(3),
				run: "r1",
				type: "attempt.started",
				taskId: "t0002",
				attempt: 2,
				branch: "relay/second",
				base: "main",
				model: "faux/fast",
				tier: "fast",
			},
		];

		const data = await collectReport({
			events,
			repo,
			queueDir,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [
				task({ planId, status: "running" }),
				task({ id: "t0002", slug: "second", title: "Second", branch: "relay/second", planId, status: "running" }),
			],
			startedAt: 0,
			finishedAt: 1,
		});

		expect(data.title).toBe("Add string helpers");
		expect(data.deciderBudgetUsd).toBe(1.5);
		const [first, second] = data.tasks;
		expect(first).toMatchObject({
			model: "faux/strong",
			tier: "strong",
			route: { row: "unprofiled", skipped: "budget", costUsd: 0, decider: "faux/decider" },
			plan: { id: planId, decider: "faux/decider", costUsd: 0.05, taskIds: ["t0001", "t0002"] },
		});
		expect(first?.steering.map((line) => line.text)).toEqual([
			'planned before this run, on 2026-09-15, by faux/decider: t0001, t0002 from the prompt "Add string helpers", for $0.05',
			"routed to the strong tier, faux/strong: the Decider budget was used up, so the Decider was not asked about it",
		]);
		expect(second).toMatchObject({ model: "faux/fast", tier: "fast", plan: { id: planId } });
		expect(second?.route).toBeUndefined();
		expect(second?.steering).toEqual([]);
		expect(data.timeline.map((line) => line.text)).toContain("t0001 routed to the strong tier, faux/strong");
	});
});

describe("collectReport with consults and reviews (D-48, D-49)", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("report-collect-consult-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("reads each consult, what the Decider said and what came next, and the Decider's reviews", async () => {
		git(repo, "checkout", "-q", "-b", "relay/add-a-helper");
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "helper.js"), "export const helper = 1;\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "Add a helper");
		git(repo, "checkout", "-q", "main");
		const events: LoggedEvent[] = [
			{ ts: at(0), run: "r1", type: "run.started", model: "faux/default", base: "main" },
			{
				ts: at(1),
				run: "r1",
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				branch: "relay/add-a-helper",
				base: "main",
			},
			{
				ts: at(2),
				run: "r1",
				type: "consult.request",
				taskId: "t0001",
				attempt: 1,
				reason: "design_choice",
				turn: 2,
				detail: "Middleware or gateway?",
			},
			{
				ts: at(3),
				run: "r1",
				type: "consult.direction",
				taskId: "t0001",
				attempt: 1,
				reason: "design_choice",
				direction: "continue",
				instructions: "Use middleware.",
				decider: "faux/decider",
				costUsd: 0.01,
			},
			{
				ts: at(4),
				run: "r1",
				type: "consult.request",
				taskId: "t0001",
				attempt: 1,
				reason: "claimed_done",
				turn: 6,
				skipped: "budget",
			},
			{
				ts: at(5),
				run: "r1",
				type: "review.final",
				taskId: "t0001",
				attempt: 1,
				scope: "task",
				summary: "Adds the helper.",
				changes: [{ path: "src/helper.js", major: true, reason: "a new helper." }],
				needsYou: ["Check the helper's name."],
				decider: "faux/decider",
				costUsd: 0.02,
			},
			{
				ts: at(6),
				run: "r1",
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "verified",
				startedAt: 1,
				finishedAt: 2,
				turns: 6,
			},
			{ ts: at(7), run: "r1", type: "task.verified", taskId: "t0001", attempt: 1 },
			{
				ts: at(8),
				run: "r1",
				type: "review.final",
				scope: "run",
				summary: "The run added a helper.",
				needsYou: [],
				decider: "faux/decider",
				costUsd: 0.01,
			},
		];

		const data = await collectReport({
			events,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: 0,
			finishedAt: 1,
		});

		expect(data.review).toMatchObject({ summary: "The run added a helper.", costUsd: 0.01, decider: "faux/decider" });
		const [first] = data.tasks;
		expect(first?.review).toMatchObject({
			summary: "Adds the helper.",
			needsYou: ["Check the helper's name."],
			costUsd: 0.02,
		});
		expect(first?.changes).toEqual([
			{ path: "src/helper.js", status: "added", major: true, reason: "a new helper", byDecider: true },
		]);
		expect(first?.consults).toEqual([
			{
				at: Date.parse(at(2)),
				attempt: 1,
				reason: "design_choice",
				detail: "Middleware or gateway?",
				direction: "continue",
				instructions: "Use middleware.",
				decider: "faux/decider",
				costUsd: 0.01,
				after: "then the Decider was consulted again",
			},
			{
				at: Date.parse(at(4)),
				attempt: 1,
				reason: "claimed_done",
				costUsd: 0,
				skipped: "budget",
				after: "then the try ended done",
			},
		]);
		expect(first?.steering.map((line) => line.text)).toEqual([
			'The worker had a design question: "Middleware or gateway?" Decider ($0.01): carry on. Use middleware. Then the Decider was consulted again.',
			"The worker claimed done. The Decider was not asked, because its budget was used up. Then the try ended done.",
		]);
		expect(data.timeline.map((line) => line.text)).toEqual(
			expect.arrayContaining([
				"t0001 consulted the Decider: design_choice",
				"t0001 Decider's direction: continue",
				"t0001 consulted the Decider: claimed_done, not asked",
				"t0001 task reviewed by the Decider",
				"run reviewed by the Decider",
			]),
		);
	});
});

describe("what a task's E2B sandboxes cost (D-89)", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("report-e2b-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("adds up the attempt's sandbox and its checks', and shows it beside the model spend", async () => {
		const runDir = join(root, "run");
		mkdirSync(runDir, { recursive: true });
		const events: LoggedEvent[] = [
			{ ts: at(0), run: "r1", type: "run.started", model: "faux/m", base: "main" },
			{ ts: at(1), run: "r1", type: "attempt.started", taskId: "t0001", attempt: 1, branch: "relay/add-a-helper" },
			{
				ts: at(20),
				run: "r1",
				type: "attempt.sandbox",
				taskId: "t0001",
				attempt: 1,
				sandboxId: "sbx-1",
				seconds: 600,
				usd: 0.0182,
			},
			{
				ts: at(22),
				run: "r1",
				type: "check.sandbox",
				taskId: "t0001",
				attempt: 1,
				sandboxId: "sbx-2",
				template: "snap",
				minutes: 2,
				usd: 0.0036,
			},
			{
				ts: at(23),
				run: "r1",
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "verified",
				startedAt: 1,
				finishedAt: 2,
				turns: 9,
				costUsd: 0.4,
			},
		];
		const data = await collectReport({
			events,
			runDir,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(23)),
		});
		expect(data.tasks[0]?.e2b?.seconds).toBe(720);
		expect(data.tasks[0]?.e2b?.usd).toBeCloseTo(0.0218, 6);
		const { text } = renderReport(data, "r1");
		expect(text).toContain("| # | Task | Model | Outcome | Turns | Spend | E2B | PR |");
		expect(text).toContain("| $0.40 | $0.02 |");
		expect(text).toContain(
			"E2B: the tasks' sandboxes and their checks ran 12 min in your E2B account, about $0.02 at E2B's published prices, beside the model spend above.",
		);

		// Without a sandbox in the person's account, the report is what it was.
		const without = await collectReport({
			events: events.filter((event) => event.type !== "attempt.sandbox" && event.type !== "check.sandbox"),
			runDir,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(23)),
		});
		expect(without.tasks[0]?.e2b).toBeUndefined();
		const plain = renderReport(without, "r1").text;
		expect(plain).toContain("| # | Task | Model | Outcome | Turns | Spend | PR |");
		expect(plain).not.toContain("E2B");
	});
});

describe("a task's attempts at once (D-98, amended 25 Oct 2026)", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("report-arms-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const row = (arm: string, picked: boolean, words: Partial<Record<string, string>> = {}) => ({
		arm,
		harness: "relay",
		picked,
		costUsd: 0.3,
		words: {
			harness: "Relay",
			model: "its own default",
			strategy: "straight to the change",
			where: "this machine",
			ending: "finished",
			cost: "$0.30",
			time: "4 min",
			...words,
		},
	});

	it("shows each attempt in a table on the task's report, its E2B sandbox in its spend, and says so", async () => {
		const runDir = join(root, "run");
		mkdirSync(runDir, { recursive: true });
		const events: LoggedEvent[] = [
			{ ts: at(0), run: "r1", type: "run.started", model: "faux/m", base: "main" },
			{ ts: at(1), run: "r1", type: "attempt.started", taskId: "t0001", attempt: 1, branch: "relay/add-a-helper" },
			{
				ts: at(10),
				run: "r1",
				type: "attempt.sandbox",
				taskId: "t0001",
				attempt: 1,
				arm: "a2",
				inSpend: true,
				sandboxId: "sbx-9",
				seconds: 600,
				usd: 0.0182,
			},
			{
				ts: at(20),
				run: "r1",
				type: "meta.pick",
				taskId: "t0001",
				attempt: 1,
				picked: "a2",
				reason: "a2 is the first attempt whose change passed the project's checks",
				attempts: [
					row("a1", false, { ending: "failed: Codex is not installed on this machine", harness: "Codex" }),
					row("a2", true, {
						harness: "Claude Code",
						strategy: "test first",
						where: "E2B",
						cost: "$1.20, $0.02 of it E2B",
					}),
				],
			},
			{
				ts: at(23),
				run: "r1",
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "verified",
				startedAt: 1,
				finishedAt: 2,
				costUsd: 1.5,
			},
		];
		const data = await collectReport({
			events,
			runDir,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(23)),
		});
		expect(data.tasks[0]?.arms?.rows.map((each) => [each.arm, each.picked])).toEqual([
			["a1", false],
			["a2", true],
		]);
		expect(data.tasks[0]?.e2b?.inSpendUsd).toBeCloseTo(0.0182, 6);
		const { text } = renderReport(data, "r1");
		expect(text).toContain(
			`${ATTEMPTS_HEADING}\n\nt0001 had 2 tries at once, each in its own copy of the repository, and a2's change was kept.\n\n| Try | Agent | Model | How it worked | Where | Ended | Cost | Time |`,
		);
		expect(text).toContain(
			"| a1 | Codex | its own default | straight to the change | this machine | failed: Codex is not installed on this machine | $0.30 | 4 min |",
		);
		expect(text).toContain(
			"| a2 (kept) | Claude Code | its own default | test first | E2B | finished | $1.20, $0.02 of it E2B | 4 min |",
		);
		// The table ends the Tasks section, before Tests.
		expect(text.indexOf(ATTEMPTS_HEADING)).toBeLessThan(text.indexOf("## Tests"));
		expect(text).toContain(
			"E2B: the tasks' sandboxes and their checks ran 10 min in your E2B account, about $0.02 at E2B's published prices, of which $0.02, for tries run at the same time, is in the spend above and the rest beside it.",
		);

		// A pull request whose proof shows the same rows leaves the table out, and nothing else.
		expect(hasAttemptsTable(text)).toBe(true);
		const without = withoutAttemptsTable(text);
		expect(hasAttemptsTable(without)).toBe(false);
		expect(without).not.toContain("| a2 (kept) |");
		expect(without).toContain("\n\n## Tests\n");
		// A report written before 25 Nov 2026 says "### Attempts at once"; its table is still found and left out.
		const older = text.replace(ATTEMPTS_HEADING, "### Attempts at once");
		expect(hasAttemptsTable(older)).toBe(true);
		expect(withoutAttemptsTable(older)).toBe(without);
		expect(without.replace(/\n+/gu, "\n")).toBe(
			text.replace(/### Tries[\s\S]*?(?=\n## Tests)/u, "").replace(/\n+/gu, "\n"),
		);

		// Without the meta-harness there is no table.
		const plain = await collectReport({
			events: events.filter((event) => event.type !== "meta.pick"),
			runDir,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(23)),
		});
		expect(plain.tasks[0]?.arms).toBeUndefined();
		expect(renderReport(plain, "r1").text).not.toContain(ATTEMPTS_HEADING);
	});
	it("says in one sentence what was tried and where the closest attempt's work is kept, when none was (round 3)", async () => {
		const runDir = join(root, "run");
		mkdirSync(runDir, { recursive: true });
		const kept =
			"Relay made 2 attempts at once (Relay and Claude Code) and gave a1 one more try, but none was handed over: the closest, a1's, still fails `npm test`, and its work is kept on the local branch relay/t0001/best-attempt (never pushed) and in ~/.relay/agent/supervisor/acme/lib/meta/best/t0001.patch.";
		const events: LoggedEvent[] = [
			{ ts: at(0), run: "r1", type: "run.started", model: "faux/m", base: "main" },
			{ ts: at(1), run: "r1", type: "attempt.started", taskId: "t0001", attempt: 1, branch: "relay/add-a-helper" },
			{
				ts: at(20),
				run: "r1",
				type: "meta.pick",
				taskId: "t0001",
				attempt: 1,
				picked: null,
				reason: "No attempt is good enough to hand over.",
				attempts: [row("a1", false), row("a2", false, { harness: "Claude Code" })],
				kept,
			},
		];
		const data = await collectReport({
			events,
			runDir,
			repo,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task()],
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(23)),
		});
		expect(data.tasks[0]?.arms?.kept).toBe(kept);
		const { text } = renderReport(data, "r1");
		expect(text).toContain(
			`t0001 had 2 tries at once, each in its own copy of the repository, and none was kept.\n\n${kept}\n\n| Try |`,
		);
	});
});
