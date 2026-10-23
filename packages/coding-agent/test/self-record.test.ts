/**
 * Relay's self record (D-77): one record per project, built for a repository path from the files Relay writes. Every
 * value names its source and the moment it holds for, and a source that cannot be read is named in `unread` rather
 * than guessed. The fixtures are written here into scratch folders; GitHub and the first-task suggestions are stood in
 * for, so nothing goes over the network.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	emptySetupRecord,
	type FirstTaskSuggestions,
	localIdentity,
	newRunId,
	QueueStore,
	writeRunReport,
	writeSetupRecord,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { ModelWatch } from "../src/core/model-watch.js";
import { type HarnessState, saveHarnessState } from "../src/core/refinement/refinement.js";
import { buildSelfRecord, SelfMemory, type SelfSources } from "../src/core/self/self-record.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelEvent, SelfRecord } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import type { GitHubHistory, GitHubHistorySource } from "../src/panel/github-reader.js";
import { createPanelServer } from "../src/panel/server.js";
import { PanelState, tildePath } from "../src/panel/state.js";
import { type SuggestFirstTasks, TaskSuggestions } from "../src/panel/suggestions.js";
import { get, getJson } from "./panel-test-server.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		stdio: "ignore",
	});
}

/** A repository with one commit on `main`, and `origin` when given. */
function gitRepo(path: string, origin?: string): void {
	mkdirSync(path, { recursive: true });
	git(path, "init", "-q", "-b", "main");
	writeFileSync(join(path, "README.md"), "# app\n");
	git(path, "add", "README.md");
	git(path, "commit", "-q", "-m", "init");
	if (origin) git(path, "remote", "add", "origin", origin);
}

function writeLog(dir: string, runId: string, events: PanelEvent[]): string {
	mkdirSync(join(dir, "runs", runId), { recursive: true });
	const file = join(dir, "runs", runId, "events.jsonl");
	writeFileSync(file, `${events.map((event) => JSON.stringify({ ...event, run: runId })).join("\n")}\n`);
	return file;
}

function lessons(): HarnessState {
	return {
		schema: 1,
		entries: {
			prompt: {},
			memory: {
				deploy_is_manual: {
					id: "deploy_is_manual",
					kind: "memory",
					title: "Deploys are manual",
					content: "Nothing deploys on merge; a person runs the deploy.",
					path: "general",
					scope: "global",
					reference: {},
					arguments: {},
					metadata: {},
					source: "refine",
					created_at: "2026-10-01T09:00:00.000Z",
					updated_at: "2026-10-02T09:00:00.000Z",
					version: 1,
				},
			},
			skill: {},
			subagent: {},
		},
		refinements: [],
	};
}

const suggested: FirstTaskSuggestions = {
	suggestions: [
		{
			id: "lint:npm run lint",
			kind: "lint",
			title: "Fix the 3 lint errors in src/api.ts",
			why: "found during setup: `npm run lint` reported 3 errors",
			files: ["src/api.ts"],
			score: 40,
			task: { title: "Fix the 3 lint errors in src/api.ts", brief: "Make `npm run lint` pass." },
		},
		{
			id: "todo:src/jobs.ts",
			kind: "todo",
			title: "Resolve the TODO notes in src/jobs.ts",
			why: "2 TODO notes in a 40-line file",
			files: ["src/jobs.ts"],
			score: 10,
			task: { title: "Resolve the TODO notes in src/jobs.ts", brief: "Resolve them." },
		},
	],
	excluded: [],
	notes: ["open issues are not among these: no GitHub token (set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`)"],
};

/** Everything a record can hold: a blueprint, setup's record, a queue with a live run and a reported one, lessons. */
interface Everything {
	repo: string;
	dir: string;
	now: number;
	/** What GitHub says about acme/app, read five minutes ago. */
	answer: GitHubHistory;
}

async function writeEverything(root: string, agentDir: string): Promise<Everything> {
	const now = Date.now();
	const yesterday = now - DAY_MS;
	const iso = (at: number) => new Date(at).toISOString();
	const repo = join(root, "app");
	gitRepo(repo, "https://github.com/acme/app.git");
	mkdirSync(join(repo, ".relay"), { recursive: true });
	writeFileSync(
		join(repo, ".relay", "blueprint.yaml"),
		[
			"version: 1",
			"runtime: node 22",
			"package_manager: npm",
			"initialize: [npm ci]",
			"test: [npm test]",
			"build: [npm run build]",
			"",
		].join("\n"),
	);

	const dir = join(agentDir, "supervisor", "acme", "app");
	const store = await QueueStore.init(dir, {
		repo: { owner: "acme", name: "app", path: repo, github: "acme/app" },
		baseBranch: "main",
	});
	await store.addTask({ title: "Add a health route", brief: "Add a health route" });
	await store.addTask({ title: "Fix the rounding", brief: "Fix the rounding" });
	await store.addTask({ title: "Rename the flag", brief: "Rename the flag" });
	await store.addTask({ title: "Reach the staging database", brief: "Reach the staging database" });
	const pull = (number: number) => ({ number, url: `https://github.com/acme/app/pull/${number}` });
	await store.update("t0001", (task) => {
		task.status = "verified";
		task.attempts = 1;
		task.pullRequest = pull(7);
		task.finishedAt = yesterday + 10 * 60_000;
	});
	await store.update("t0002", (task) => {
		task.status = "verified";
		task.attempts = 1;
		task.pullRequest = pull(8);
		task.finishedAt = yesterday + 20 * 60_000;
	});
	await store.update("t0003", (task) => {
		task.status = "running";
		task.startedAt = now - 10 * 60_000;
	});
	await store.update("t0004", (task) => {
		task.status = "parked";
		task.attempts = 1;
		task.parkedReason = "The agent reported it is blocked: the staging database cannot be reached.";
		task.finishedAt = yesterday + 30 * 60_000;
	});

	const setupAt = iso(now - 2 * DAY_MS);
	await writeSetupRecord(dir, {
		...emptySetupRecord(setupAt),
		base: "main",
		commit: "0123456789abcdef",
		verified: [
			{ field: "initialize", command: "npm ci", at: setupAt, how: "passed" },
			{ field: "test", command: "npm test", at: setupAt, how: "passed" },
		],
		unverified: [{ field: "lint", command: "npm run lint", reason: "exit 1", at: setupAt }],
		notYetVerified: [{ field: "build", command: "npm run build", reason: "put off by setup's ten-minute guard" }],
		steps: [
			{ field: "initialize", command: "npm ci", outcome: "passed", exitCode: 0, durationMs: 9000 },
			{
				field: "test",
				command: "npm test",
				outcome: "passed",
				exitCode: 0,
				durationMs: 4000,
				tests: { tests: 42, failed: 0, skipped: 0 },
			},
			{ field: "lint", command: "npm run lint", outcome: "failed", exitCode: 1, durationMs: 1000 },
		],
	});

	// Yesterday's run: two tasks verified with pull requests, one parked on what its agent could not reach.
	const at = (minute: number) => iso(yesterday + minute * 60_000);
	const gate = (command: string) => ({ command, exitCode: 0, timedOut: false, durationMs: 3000 });
	const reportRun = newRunId(yesterday);
	const eventsFile = writeLog(dir, reportRun, [
		{ ts: at(0), type: "run.started", model: "p/worker", base: "main" },
		{ ts: at(1), type: "attempt.started", taskId: "t0001", attempt: 1, model: "p/worker" },
		{
			ts: at(9),
			type: "attempt.finished",
			taskId: "t0001",
			attempt: 1,
			outcome: "verified",
			turns: 12,
			costUsd: 1.25,
			gates: [gate("npm test")],
		},
		{ ts: at(10), type: "task.verified", taskId: "t0001", pullRequest: pull(7).url },
		{ ts: at(11), type: "attempt.started", taskId: "t0002", attempt: 1, model: "p/worker" },
		{
			ts: at(19),
			type: "attempt.finished",
			taskId: "t0002",
			attempt: 1,
			outcome: "verified",
			turns: 6,
			costUsd: 0.5,
			gates: [gate("npm test"), gate("npm run build")],
		},
		{ ts: at(20), type: "task.verified", taskId: "t0002", pullRequest: pull(8).url },
		{ ts: at(21), type: "attempt.started", taskId: "t0004", attempt: 1, model: "p/worker" },
		{
			ts: at(29),
			type: "attempt.finished",
			taskId: "t0004",
			attempt: 1,
			outcome: "blocked",
			turns: 4,
			costUsd: 0.25,
		},
		{
			ts: at(30),
			type: "task.parked",
			taskId: "t0004",
			outcome: "blocked",
			reason: "The agent reported it is blocked: the staging database cannot be reached.",
		},
		{ ts: at(31), type: "run.finished", verified: 2, parked: 1, costUsd: 2, stopReason: "drained" },
	]);
	await writeRunReport({
		dir,
		runId: reportRun,
		repo,
		repoName: "acme/app",
		fullName: "acme/app",
		store,
		eventsFile,
		startedAt: Date.parse(at(0)),
		finishedAt: Date.parse(at(31)),
	});

	// The run working now: t0003 on its third turn. Its lock names this process, which is alive.
	const liveRun = newRunId(now - 10 * 60_000);
	writeLog(dir, liveRun, [
		{ ts: iso(now - 10 * 60_000), type: "run.started", model: "p/worker", base: "main" },
		{ ts: iso(now - 9 * 60_000), type: "attempt.started", taskId: "t0003", attempt: 1, model: "p/worker" },
		{
			ts: iso(now - 2 * 60_000),
			type: "attempt.progress",
			taskId: "t0003",
			attempt: 1,
			turn: 3,
			toolCalls: 2,
			costUsd: 0.3,
		},
	]);
	writeFileSync(join(dir, "supervisor.pid"), `${process.pid}\n`);

	saveHarnessState(join(agentDir, "harness"), lessons());

	const answer: GitHubHistory = {
		ok: true,
		merged: [
			{
				number: 7,
				url: pull(7).url,
				title: "Add a health route",
				headRef: "relay/add-a-health-route",
				headSha: "h7",
				mergeSha: "m7",
				mergedAt: yesterday + 2 * HOUR_MS,
			},
			// A person's pull request: merged, but not one Relay opened.
			{
				number: 9,
				url: "https://github.com/acme/app/pull/9",
				title: "Bump the parser",
				headRef: "bump-parser",
				headSha: "h9",
				mergeSha: "m9",
				mergedAt: yesterday + 3 * HOUR_MS,
			},
		],
		closed: [
			{
				number: 8,
				url: pull(8).url,
				title: "Fix the rounding",
				headRef: "relay/fix-the-rounding",
				closedAt: yesterday + 4 * HOUR_MS,
			},
		],
		reverts: [{ sha: "r1", reverts: ["m7"], date: now - HOUR_MS }],
		readAt: now - 5 * 60_000,
	};
	return { repo, dir, now, answer };
}

function github(read: () => Promise<GitHubHistory>): GitHubHistorySource {
	return { history: read };
}

const suggestNothing: SuggestFirstTasks = async () => ({
	suggestions: [],
	excluded: [],
	notes: ["failing tests and lint errors are not among these: setup has not run on this machine yet"],
});

/** Every value in the record names a source and the moment it holds for; every gap says what and why. */
function expectSourced(record: SelfRecord): void {
	const values: Array<{ source: string; at: number }> = [
		record.project,
		...(record.project.queue ? [record.project.queue] : []),
		...(record.branch ? [record.branch] : []),
		...record.lookingAt,
		...record.doing,
		...record.needsYou,
		...record.worthDoing,
		record.knows,
		...(record.lately.spend ? [record.lately.spend] : []),
	];
	for (const value of values) {
		expect(value.source, JSON.stringify(value)).toMatch(/\S/u);
		expect(Number.isFinite(value.at), JSON.stringify(value)).toBe(true);
	}
	const pulls = record.lately.pullRequests;
	if (pulls) {
		expect(pulls.source).toMatch(/\S/u);
		const counted = [pulls.merged, pulls.closed, pulls.reverted].some((count) => count !== undefined);
		// A count always says when it was read; only a stale read may have none.
		if (counted) expect(Number.isFinite(pulls.at)).toBe(true);
		if (!pulls.stale) expect(counted).toBe(true);
		if (pulls.stale) expect(pulls.why).toMatch(/\S/u);
	}
	for (const gap of record.unread) {
		expect(gap.source).toMatch(/\S/u);
		expect(gap.why).toMatch(/\S/u);
		expect(gap.parts.length).toBeGreaterThan(0);
	}
}

describe("Relay's self record (D-77)", () => {
	let root: string;
	let agentDir: string;
	let state: PanelState;

	const sources = (overrides: Partial<SelfSources> = {}): SelfSources => ({
		state,
		agentDir,
		github: github(async () => ({ ok: false, reason: "No GitHub in this test." })),
		suggestions: new TaskSuggestions(async () => suggested),
		memory: new SelfMemory(),
		...overrides,
	});

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-self-")));
		agentDir = join(root, "agent");
		state = new PanelState(join(agentDir, "supervisor"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("holds everything Relay knows about a repository it works, each value with where and when it was read", async () => {
		const { repo, dir, now, answer } = await writeEverything(root, agentDir);

		const record = await buildSelfRecord(repo, sources({ github: github(async () => answer) }));

		expectSourced(record);
		expect(record.project).toMatchObject({
			name: "acme/app",
			path: repo,
			github: "acme/app",
			queue: { key: "acme/app", baseBranch: "main" },
		});
		expect(record.branch?.name).toBe("main");
		expect(record.builtAt).toBeGreaterThanOrEqual(now);

		const looking = record.lookingAt.map((line) => line.text);
		expect(looking).toEqual(
			expect.arrayContaining([
				"The project runs on node 22 and uses npm",
				"Tests run with `npm test`",
				"It builds with `npm run build`",
				"`npm run lint` (lint) did not pass when setup tried it: exit 1",
				"`npm run build` (build) is not verified on this machine yet: put off by setup's ten-minute guard",
			]),
		);
		// The newest check is the run's gates from yesterday, not setup's two days ago.
		const check = record.lookingAt.find((line) => line.text.startsWith("Last check:"));
		expect(check?.text).toBe("Last check: `npm test` passed, `npm run build` passed, for t0002 in attempt 1");
		expect(check?.source).toMatch(/runs\/[^/]+\/events\.jsonl$/u);
		const blueprintLine = record.lookingAt.find((line) => line.text.startsWith("Tests run"));
		expect(blueprintLine?.source).toBe(tildePath(join(repo, ".relay", "blueprint.yaml")));
		const setupLine = record.lookingAt.find((line) => line.text.includes("did not pass when setup tried it"));
		expect(setupLine).toMatchObject({ source: tildePath(join(dir, "setup.json")), at: now - 2 * DAY_MS });

		expect(record.doing).toEqual([
			expect.objectContaining({
				task: { id: "t0003", title: "Rename the flag" },
				step: "finished turn 3 with 2 tool calls",
				turn: 3,
				working: true,
				at: now - 2 * 60_000,
			}),
		]);

		expect(record.needsYou.map((item) => item.task?.id)).toEqual(expect.arrayContaining(["t0001", "t0002", "t0004"]));
		for (const item of record.needsYou) {
			expect(item.source).toMatch(/reports\/[^/]+-run-[^/]+\.md$/u);
			expect(item.reportId).toMatch(/^run\/acme\/app\//u);
		}

		expect(record.lately.spend).toEqual({ usd: 2, source: expect.stringContaining("runs"), at: record.builtAt });
		// #7 merged and reverted, #8 closed unmerged; #9 is a person's and not counted.
		expect(record.lately.pullRequests).toEqual({
			merged: 1,
			closed: 1,
			reverted: 1,
			source: "GitHub: acme/app",
			at: answer.ok ? answer.readAt : 0,
		});

		expect(record.worthDoing).toEqual([
			expect.objectContaining({
				id: "lint:npm run lint",
				title: "Fix the 3 lint errors in src/api.ts",
				source: "found during setup: `npm run lint` reported 3 errors",
			}),
			expect.objectContaining({ id: "todo:src/jobs.ts", source: "2 TODO notes in a 40-line file" }),
		]);

		expect(record.knows.lessons).toEqual([
			{
				title: "Deploys are manual",
				kind: "memory",
				scope: "global",
				source: "refine",
				savedAt: Date.parse("2026-10-01T09:00:00.000Z"),
			},
		]);
		expect(record.knows.source).toBe(tildePath(join(agentDir, "harness", "harness_state.json")));

		// The only source not read is the one the suggestions said they left out.
		expect(record.unread).toEqual([
			{
				source: expect.stringContaining("first-task suggestions"),
				why: "Open issues are not among these: no GitHub token (set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`).",
				parts: ["worthDoing"],
			},
		]);
	});

	it("says what a blocked task needs, naming the task", async () => {
		const { repo } = await writeEverything(root, agentDir);

		const record = await buildSelfRecord(repo, sources());

		const blocked = record.needsYou.find((item) => item.task?.id === "t0004");
		expect(blocked).toMatchObject({
			task: { id: "t0004", title: "Reach the staging database" },
			needs: "needs_input",
			action: expect.stringContaining("Unblock t0004 Reach the staging database, then add it again."),
		});
		expect(blocked?.action).toContain("the staging database cannot be reached");
		expect(blocked?.key).toMatch(/\S/u);
		expect(Number.isFinite(blocked?.at)).toBe(true);
	});

	it("says what it has not read about a repository Relay has never seen, and invents nothing", async () => {
		const repo = join(root, "fresh");
		gitRepo(repo);

		const record = await buildSelfRecord(repo, sources({ suggestions: new TaskSuggestions(suggestNothing) }));

		expectSourced(record);
		const key = `local/${localIdentity(repo).name}`;
		const dir = join(agentDir, "supervisor", key);
		expect(record.project).toEqual({
			name: "fresh",
			path: repo,
			source: expect.stringContaining("no GitHub origin"),
			at: record.builtAt,
		});
		expect(record.branch?.name).toBe("main");
		expect(record.lookingAt).toEqual([]);
		expect(record.doing).toEqual([]);
		expect(record.needsYou).toEqual([]);
		expect(record.worthDoing).toEqual([]);
		expect(record.knows.lessons).toEqual([]);
		// No queue, so no spend and no pull requests: not zeros.
		expect(record.lately).toEqual({ days: 30, since: expect.any(Number) });

		const gaps = record.unread.map((gap) => [gap.source, gap.parts]);
		expect(gaps).toEqual([
			[tildePath(join(dir, "queue.json")), ["doing", "needsYou", "lately"]],
			[tildePath(join(repo, ".relay", "blueprint.yaml")), ["lookingAt"]],
			[tildePath(join(dir, "setup.json")), ["lookingAt"]],
			[expect.stringContaining("first-task suggestions"), ["worthDoing"]],
			[tildePath(join(agentDir, "harness", "harness_state.json")), ["knows"]],
		]);
		expect(record.unread[1]?.why).toBe("There is no blueprint yet: Relay writes one when it sets the repository up.");
		expect(record.unread[2]?.why).toBe("Setup has not run for this repository on this machine.");
		// Reading is all it does: no queue folder appears.
		expect(existsSync(dir)).toBe(false);
	});

	it("marks pull requests stale with when they were last read when GitHub cannot be reached, and builds the rest", async () => {
		const { repo, answer } = await writeEverything(root, agentDir);
		const memory = new SelfMemory();
		let reachable = true;
		const flaky = github(async () =>
			reachable ? answer : { ok: false, reason: "GitHub could not be read: fetch failed" },
		);

		const first = await buildSelfRecord(repo, sources({ github: flaky, memory }));
		expect(first.lately.pullRequests).toMatchObject({ merged: 1, closed: 1, reverted: 1 });
		expect(first.lately.pullRequests?.stale).toBeUndefined();

		reachable = false;
		const later = await buildSelfRecord(repo, sources({ github: flaky, memory }));
		expectSourced(later);
		expect(later.lately.pullRequests).toEqual({
			merged: 1,
			closed: 1,
			reverted: 1,
			source: "GitHub: acme/app",
			at: answer.ok ? answer.readAt : 0,
			stale: true,
			why: "GitHub could not be read: fetch failed",
		});
		expect(later.unread).toContainEqual({
			source: "GitHub: acme/app",
			why: "GitHub could not be read: fetch failed",
			parts: ["lately"],
		});
		expect(later.lookingAt.length).toBeGreaterThan(0);
		expect(later.doing).toHaveLength(1);

		// Never read in this panel: no counts at all, and no time.
		const never = await buildSelfRecord(repo, sources({ github: flaky, memory: new SelfMemory() }));
		expect(never.lately.pullRequests).toEqual({
			source: "GitHub: acme/app",
			stale: true,
			why: "GitHub could not be read: fetch failed",
		});
	});

	it("does not wait on a network read past its timeout", async () => {
		const { repo } = await writeEverything(root, agentDir);
		const hung = github(() => new Promise<GitHubHistory>(() => {}));
		const slowSuggestions = new TaskSuggestions(() => new Promise<FirstTaskSuggestions>(() => {}));

		const started = Date.now();
		const record = await buildSelfRecord(
			repo,
			sources({ github: hung, suggestions: slowSuggestions, timeoutMs: 50 }),
		);

		expect(Date.now() - started).toBeLessThan(5000);
		expectSourced(record);
		expect(record.lately.pullRequests).toEqual({
			source: "GitHub: acme/app",
			stale: true,
			why: "GitHub did not answer within 0.1 seconds.",
		});
		expect(record.worthDoing).toEqual([]);
		expect(record.unread.map((gap) => gap.parts)).toEqual([["lately"], ["worthDoing"]]);
		expect(record.lookingAt.length).toBeGreaterThan(0);
		expect(record.needsYou.length).toBeGreaterThan(0);
	});

	it("lists the lessons refine saved, and says when it saved none", async () => {
		const repo = join(root, "fresh");
		gitRepo(repo);

		const without = await buildSelfRecord(repo, sources());
		const lessonsFile = tildePath(join(agentDir, "harness", "harness_state.json"));
		expect(without.knows).toEqual({ lessons: [], source: lessonsFile, at: without.builtAt });
		expect(without.unread).toContainEqual({
			source: lessonsFile,
			why: "Refine has saved no lessons on this machine yet.",
			parts: ["knows"],
		});

		saveHarnessState(join(agentDir, "harness"), lessons());
		const withLessons = await buildSelfRecord(repo, sources());
		expect(withLessons.knows.lessons.map((lesson) => lesson.title)).toEqual(["Deploys are manual"]);
		expect(withLessons.unread.some((gap) => gap.parts.includes("knows"))).toBe(false);
	});

	it("names the release a task a run works was pinned to, only while that switch is on (D-88)", async () => {
		const { repo, dir } = await writeEverything(root, agentDir);
		await new QueueStore(dir).update("t0003", (task) => {
			task.release = {
				id: "0123456789ab",
				version: "0.6.121",
				build: "v0.6.121-3-g4eb70c6",
				catalog: { source: "bundled", pricesAsOf: "2026-10-01" },
				lessons: { count: 1, sha256: "c".repeat(64), hash: `sha256:${"d".repeat(64)}`, mode: "on" },
				pinnedAt: 1_000,
				attempt: 1,
				mismatches: [{ attempt: 2, at: 2_000, version: "0.6.122", build: "release-0.6.122" }],
			};
		});

		const off = await buildSelfRecord(repo, sources({ releases: false }));
		expect(off.doing[0]?.release).toBeUndefined();

		const on = await buildSelfRecord(repo, sources({ releases: true }));
		expect(on.doing[0]?.release).toEqual({
			version: "0.6.121",
			build: "v0.6.121-3-g4eb70c6",
			lessons: { count: 1, sha256: "c".repeat(64), hash: `sha256:${"d".repeat(64)}` },
			mismatches: 1,
			source: tildePath(join(dir, "queue.json")),
			at: 1_000,
		});
	});

	it("names the new models that wait for the exam only while model watch is on (D-93)", async () => {
		const repo = join(root, "watching");
		gitRepo(repo);
		const watch = ModelWatch.forAgentDir(agentDir);
		watch.observe(["anthropic/claude-sonnet-5-5"], 1);
		watch.observe(["anthropic/claude-sonnet-6"], 2);
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "test-key" } }));

		const off = await buildSelfRecord(repo, sources({ modelWatch: false }));
		expect(off.models).toBeUndefined();

		const on = await buildSelfRecord(repo, sources({ modelWatch: true }));
		expect(on.models?.waiting.map((entry) => entry.words)).toEqual([
			"New model: anthropic/claude-sonnet-6. Relay will use it after it passes the exam.",
		]);
		expect(on.models?.passed).toEqual([]);
		expect(on.models?.source).toContain(tildePath(join(agentDir, "model-watch.json")));
		expect(on.unread.some((gap) => gap.parts.includes("models"))).toBe(false);
	});

	it("refuses a path git does not place in a repository", async () => {
		const plain = join(root, "plain");
		mkdirSync(plain);
		await expect(buildSelfRecord(plain, sources())).rejects.toThrow(`${plain} is not in a git repository.`);
	});
});

describe("GET /api/self (D-77)", () => {
	let root: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-self-route-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("answers the record for a repository path, signed in and read-only, and refuses what is not one", async () => {
		const agentDir = join(root, "agent");
		const { repo, answer } = await writeEverything(root, agentDir);
		const state = new PanelState(join(agentDir, "supervisor"));
		const authStorage = AuthStorage.inMemory();
		const panel = createPanelServer({
			access: createPanelAccess("self-token"),
			state,
			setup: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				env: {},
			},
			agentDir,
			auditFile: join(agentDir, "audit.jsonl"),
			github: github(async () => answer),
			fleet: new FleetReader(state, agentDir, async () => []),
			suggestions: new TaskSuggestions(async () => suggested),
			setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
		});
		try {
			const port = await panel.listen(0);
			const login = await get(port, "", "/login?token=self-token");
			const setCookie = login.headers["set-cookie"];
			const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";
			const path = `/api/self?path=${encodeURIComponent(repo)}`;

			const record = await getJson<SelfRecord>(port, cookie, path);
			expectSourced(record);
			expect(record.project.queue?.key).toBe("acme/app");
			expect(record.doing.map((item) => item.task.id)).toEqual(["t0003"]);
			expect(record.lately.pullRequests).toMatchObject({ merged: 1, closed: 1, reverted: 1 });
			expect(record.worthDoing).toHaveLength(2);
			expect(record.knows.lessons).toHaveLength(1);

			expect((await get(port, "", path)).status).toBe(401);
			expect((await get(port, cookie, "/api/self")).status).toBe(400);
			expect((await get(port, cookie, "/api/self?path=app")).status).toBe(400);
			const plain = join(root, "plain");
			mkdirSync(plain);
			const refused = await get(port, cookie, `/api/self?path=${encodeURIComponent(plain)}`);
			expect(refused.status).toBe(400);
			expect(JSON.parse(refused.text)).toEqual({ error: `${plain} is not in a git repository.` });
			// It writes nothing, so nothing but GET is a route.
			expect((await post(port, cookie, path)).status).toBe(404);
		} finally {
			await panel.close();
		}
	});
});

function post(port: number, cookie: string, path: string): Promise<{ status: number }> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method: "POST",
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					origin: `http://127.0.0.1:${port}`,
					cookie,
					"content-type": "application/json",
				},
			},
			(response) => {
				response.resume();
				response.on("end", () => resolve({ status: response.statusCode ?? 0 }));
			},
		);
		request.on("error", reject);
		request.end("{}");
	});
}
