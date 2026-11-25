/**
 * Checks on GitHub Actions (D-70), against a fake GitHub API on localhost and a bare repository standing in for origin.
 * No network, no real token.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionsCheckRunner, type ActionsCheckRunnerOptions } from "../src/actions-runner.js";
import { type CheckRequest, LOCAL_CHECKS } from "../src/checks.js";
import { RunEventLog } from "../src/events.js";
import { RUNNER_SERVICES } from "../src/runners.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskRunner } from "../src/types.js";
import { unzipTo } from "../src/zip.js";
import { FakeGitHub, type FakeGitHubOptions, FULL_NAME, WORKFLOW, zipOf } from "./fake-github.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

const TOKEN = "test-token-not-real";
const JUNIT_XML = '<testsuites><testsuite name="ci"><testcase name="builds"/></testsuite></testsuites>';
const TIMING = { firstPollMs: 10, maxPollMs: 40, appearMs: 600 };

function readEvents(events: RunEventLog): Record<string, unknown>[] {
	return readFileSync(events.file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("checks on GitHub Actions (D-70)", () => {
	let root: string;
	let repo: string;
	let origin: string;
	let worktreesDir: string;
	let store: QueueStore;
	let github: FakeGitHub | undefined;

	beforeEach(async () => {
		root = scratch("actions-runner-test-");
		repo = join(root, "repo");
		origin = join(root, "origin.git");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		execFileSync("git", ["init", "-q", "--bare", origin]);
		git(repo, "remote", "add", "origin", origin);
		git(repo, "push", "-q", "origin", "main");
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(async () => {
		await github?.stop();
		github = undefined;
		rmSync(root, { recursive: true, force: true });
	});

	async function serve(options: Omit<FakeGitHubOptions, "origin"> = {}): Promise<FakeGitHub> {
		github = new FakeGitHub({ origin, ...options });
		await github.start();
		return github;
	}

	function runner(options: Partial<ActionsCheckRunnerOptions> = {}): ActionsCheckRunner {
		return new ActionsCheckRunner({
			repo,
			worktreesDir,
			workflow: WORKFLOW,
			fullName: FULL_NAME,
			token: async () => TOKEN,
			api: github?.base ?? "http://127.0.0.1:9",
			timing: TIMING,
			...options,
		});
	}

	/** A commit on the task's branch, as an attempt leaves it. */
	async function request(gates = ["npm test"], extra: Partial<QueueCommands> = {}): Promise<CheckRequest> {
		const { task } = await store.addTask({ title: "Fix the build", brief: "Fix the build" });
		git(repo, "checkout", "-q", "-b", task.branch);
		writeFileSync(join(repo, "fix.txt"), "fixed\n");
		git(repo, "add", "fix.txt");
		git(repo, "commit", "-q", "-m", "fix");
		const head = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", "main");
		return {
			task,
			attempt: 1,
			head,
			base: "main",
			commands: { initialize: [], maintenance: [], gates, ...extra },
			timeoutMs: 30_000,
		};
	}

	const pushed = (branch: string): string | undefined => {
		try {
			return execFileSync("git", ["rev-parse", `refs/heads/${branch}`], {
				cwd: origin,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
		} catch {
			return undefined;
		}
	};

	it("pushes the commit, dispatches the workflow on its branch, waits for its run, and passes on success", async () => {
		const fake = await serve({
			completeAfterPolls: 2,
			artifact: zipOf({
				"junit/results.xml": JUNIT_XML,
				"browser/home/shot.png": "png",
				"browser/notes.txt": "not a browser result",
			}),
		});
		const checked = await request();

		const result = await runner().check(checked);

		expect(pushed(checked.task.branch)).toBe(checked.head);
		expect(result.report.passed).toBe(true);
		expect(result.fallback).toBeUndefined();
		expect(result.where).toBe("on GitHub Actions (relay-checks.yml, run #1)");
		expect(result.place).toBe(`GitHub Actions run #1 of relay-checks.yml at commit ${checked.head.slice(0, 12)}`);
		expect(result.report.runs).toEqual([
			expect.objectContaining({ command: WORKFLOW, exitCode: 0, timedOut: false }),
		]);
		expect(result.report.runs[0]?.output).toContain("https://github.com/acme/widgets/actions/runs/1001");
		expect(result.runner).toMatchObject({
			kind: "github_actions",
			target: WORKFLOW,
			url: "https://github.com/acme/widgets/actions/runs/1001",
		});
		expect(
			result.files.map((found) => [found.command, found.kind, found.path, Buffer.from(found.content).toString()]),
		).toEqual([
			[WORKFLOW, "junit", "junit/results.xml", JUNIT_XML],
			[WORKFLOW, "screenshot", "browser/home/shot.png", "png"],
		]);
		const dispatch = fake.requests.find((call) => call.path.endsWith("/dispatches"));
		expect(dispatch?.body).toEqual({ ref: checked.task.branch, inputs: { relay_head: checked.head } });
		const list = fake.requests.find((call) => call.path.includes("/runs?"));
		expect(list?.path).toContain("event=workflow_dispatch");
		expect(list?.path).toContain(`branch=${encodeURIComponent(checked.task.branch)}`);
		expect(list?.path).toContain("created=%3E%3D");
		// The token goes to the API, and never to the storage an artifact is downloaded from.
		for (const call of fake.requests) expect(call.authorization).toBe(`Bearer ${TOKEN}`);
		expect(fake.storage).toHaveLength(1);
		expect(fake.storage[0]?.authorization).toBeUndefined();
	});

	it("fails with the failed jobs and steps and the run's page, never falling back", async () => {
		await serve({
			completeAfterPolls: 1,
			conclusion: "failure",
			jobs: [
				{
					name: "checks",
					conclusion: "failure",
					steps: [
						{ name: "Set up job", conclusion: "success" },
						{ name: "Run sh check.sh", conclusion: "failure" },
						{ name: "Upload relay-results", conclusion: "success" },
					],
				},
				{ name: "lint", conclusion: "success", steps: [] },
			],
			artifact: zipOf({ "junit/results.xml": JUNIT_XML }),
		});
		const checked = await request();

		const result = await runner().check(checked);

		expect(result.report.passed).toBe(false);
		expect(result.fallback).toBeUndefined();
		expect(result.report.runs[0]).toMatchObject({ command: WORKFLOW, exitCode: 1, timedOut: false });
		expect(result.report.runs[0]?.output).toBe(
			[
				"The run concluded failure: https://github.com/acme/widgets/actions/runs/1001",
				"- job `checks` failure at step `Run sh check.sh`",
			].join("\n"),
		);
		// The tests that failed come back too.
		expect(result.files.map((found) => found.path)).toEqual(["junit/results.xml"]);
	});

	it("never counts a run on another commit, and picks the run on this one", async () => {
		const fake = await serve({ completeAfterPolls: 1, decoy: true, conclusion: "success" });
		const checked = await request();

		const result = await runner().check(checked);

		expect(fake.runs.map((run) => run.head_sha)).toEqual([checked.head, "f".repeat(40)]);
		expect(result.where).toBe("on GitHub Actions (relay-checks.yml, run #1)");
		expect(fake.runs[1]?.polls).toBe(0);
		expect(result.report.passed).toBe(true);
	});

	it("dispatches again without the input when the workflow declares none", async () => {
		const fake = await serve({ completeAfterPolls: 1, acceptsInputs: false });
		const checked = await request();

		const result = await runner().check(checked);

		expect(result.report.passed).toBe(true);
		expect(fake.requests.filter((call) => call.path.endsWith("/dispatches")).map((call) => call.body)).toEqual([
			{ ref: checked.task.branch, inputs: { relay_head: checked.head } },
			{ ref: checked.task.branch },
		]);
	});

	it("passes when the run uploads no artifact", async () => {
		const fake = await serve({ completeAfterPolls: 1 });

		const result = await runner().check(await request());

		expect(result.report.passed).toBe(true);
		expect(result.files).toEqual([]);
		expect(fake.storage).toEqual([]);
	});

	describe("falls back to this machine, saying what to fix", () => {
		it("when the workflow is not found", async () => {
			await serve({ workflowExists: false });
			const result = await runner().check(await request(["test -f README.md"]));
			expect(result).toMatchObject({
				where: LOCAL_CHECKS,
				fallbackFrom: "github_actions",
				fallback:
					"relay-checks.yml was not found in acme/widgets: commit it to .github/workflows/ on the default branch",
				report: { passed: true },
			});
		});

		it("when the workflow does not take workflow_dispatch", async () => {
			await serve({ dispatchable: false });
			const result = await runner().check(await request(["test -f README.md"]));
			expect(result.fallback).toBe("relay-checks.yml must list `workflow_dispatch` under `on:`");
			expect(result.where).toBe(LOCAL_CHECKS);
		});

		it("when there is no token, without pushing or asking GitHub anything", async () => {
			const fake = await serve();
			const checked = await request(["test -f README.md"]);
			const result = await runner({ token: async () => undefined }).check(checked);
			expect(result.fallback).toBe(
				`there is no GitHub token to push ${checked.task.branch} and start relay-checks.yml: set GH_TOKEN or GITHUB_TOKEN, or run \`gh auth login\``,
			);
			expect(fake.requests).toEqual([]);
			expect(pushed(checked.task.branch)).toBeUndefined();
		});

		it("when the push is refused", async () => {
			const fake = await serve();
			writeFileSync(
				join(origin, "hooks", "pre-receive"),
				"#!/bin/sh\necho 'pushes to relay/ are not allowed here' >&2\nexit 1\n",
				{
					mode: 0o755,
				},
			);
			const checked = await request(["test -f README.md"]);
			const result = await runner().check(checked);
			expect(result.where).toBe(LOCAL_CHECKS);
			expect(result.fallback).toMatch(
				new RegExp(
					`^the push of ${checked.task.branch} to origin was refused \\(remote: pushes to relay/ are not allowed here\\): the token needs push access to acme/widgets$`,
					"u",
				),
			);
			expect(result.fallback).not.toContain(TOKEN);
			expect(fake.requests).toEqual([]);
		});

		it("when no run for the commit appears in time", async () => {
			await serve({ createsRun: false });
			const checked = await request(["test -f README.md"]);
			const result = await runner().check(checked);
			expect(result.fallback).toBe(
				`no run of relay-checks.yml for commit ${checked.head.slice(0, 12)} appeared within 1 min of the dispatch: check that it runs on \`workflow_dispatch\` and that Actions is turned on for acme/widgets`,
			);
			expect(result.report.passed).toBe(true);
		});

		it("when the test gates need the blueprint's services, without asking GitHub", async () => {
			const fake = await serve();
			const checked = await request(["test -f README.md"], {
				tests: ["test -f README.md"],
				services: [{ name: "postgres", start: "docker compose up -d postgres" }],
			});
			const result = await runner({
				docker: {
					run: async (command) => ({ command, exitCode: 1, timedOut: false, durationMs: 1, output: "no docker" }),
					runSync: () => undefined,
					watch: () => () => undefined,
				},
			}).check(checked);
			expect(result.fallback).toBe(RUNNER_SERVICES);
			expect(fake.requests).toEqual([]);
		});
	});

	it("cancels the run and fails as timed out at the timeout", async () => {
		const fake = await serve({ completeAfterPolls: undefined });
		const checked = await request();

		const result = await runner({ timeoutMs: 400 }).check(checked);

		expect(result.fallback).toBeUndefined();
		expect(result.report.passed).toBe(false);
		expect(result.report.runs[0]).toMatchObject({ command: WORKFLOW, timedOut: true, exitCode: null });
		expect(result.report.runs[0]?.output).toContain(
			"and Relay cancelled it: https://github.com/acme/widgets/actions/runs/1001",
		);
		expect(fake.cancelled).toEqual([1001]);
	});

	it("cancels the run when the run of the queue is stopped", async () => {
		const fake = await serve({ completeAfterPolls: undefined });
		const checked = await request();
		const stop = new AbortController();
		const stopWhenRunning = setInterval(() => {
			if ((fake.runs[0]?.polls ?? 0) > 0) stop.abort();
		}, 10);

		const result = await runner().check({ ...checked, signal: stop.signal });
		clearInterval(stopWhenRunning);

		expect(result.report.passed).toBe(false);
		expect(result.report.runs[0]).toMatchObject({ timedOut: false, exitCode: null });
		expect(result.report.runs[0]?.output).toContain("The run was stopped, and Relay cancelled it");
		expect(fake.cancelled).toEqual([1001]);
	});

	it("unpacks only what lands inside the folder", async () => {
		const dir = join(root, "unzipped");
		mkdirSync(dir);
		const written = await unzipTo(
			zipOf({
				"../escape.txt": "out",
				"/abs.txt": "out",
				"junit/a.xml": JUNIT_XML,
				"junit/big.xml": "x".repeat(300),
			}),
			dir,
			{ maxEntryBytes: 200, maxTotalBytes: 1000 },
		);
		expect(written).toEqual(["junit/a.xml"]);
		expect(readdirSync(dir)).toEqual(["junit"]);
		expect(existsSync(join(root, "escape.txt"))).toBe(false);
	});

	describe("runSupervisor on GitHub Actions", () => {
		class ClaimingRunner implements TaskRunner {
			async run({ cwd }: RunRequest): Promise<RunResult> {
				writeFileSync(join(cwd, "done.txt"), "ok\n");
				writeFileSync(join(cwd, "CHECKS.md"), "All checks passed on CI.\n");
				return { turns: 1 };
			}
		}

		it("verifies on a successful run, logs check.runner with the run, and no sandbox minutes", async () => {
			await serve({ completeAfterPolls: 1, artifact: zipOf({ "junit/results.xml": JUNIT_XML }) });
			const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
			const events = new RunEventLog(join(root, "run"), "r1");

			const summary = await runSupervisor({
				repo,
				store,
				runner: new ClaimingRunner(),
				checkRunner: runner(),
				commands: { initialize: [], maintenance: [], gates: ["npm test"] },
				worktreesDir,
				events,
			});

			expect(summary.verified).toBe(1);
			const logged = readEvents(events).filter((event) => String(event.type).match(/^(check|quota)\./u));
			expect(logged.map((event) => event.type)).toEqual(["check.runner", "check.tests"]);
			expect(logged[0]).toMatchObject({
				kind: "github_actions",
				target: WORKFLOW,
				runUrl: "https://github.com/acme/widgets/actions/runs/1001",
			});
			const [saved] = (await store.read()).tasks;
			const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
			expect(report).toContain(
				"is done: its checks passed in a run on GitHub Actions (relay-checks.yml, run #1) of",
			);
			expect(report).toContain("Where checks ran: on GitHub Actions (relay-checks.yml, run #1).");
			expect(report).toContain(
				"checks ran on GitHub Actions (relay-checks.yml) in 0s: https://github.com/acme/widgets/actions/runs/1001",
			);
		});

		it("keeps a task the agent calls passing unverified when its run fails", async () => {
			await serve({ completeAfterPolls: 1, conclusion: "failure" });
			await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
			const events = new RunEventLog(join(root, "run"), "r1");

			const summary = await runSupervisor({
				repo,
				store,
				runner: new ClaimingRunner(),
				checkRunner: runner(),
				commands: { initialize: [], maintenance: [], gates: ["npm test"] },
				worktreesDir,
				events,
			});

			expect(summary.verified).toBe(0);
			const [saved] = (await store.read()).tasks;
			expect(saved?.status).toBe("parked");
			expect(saved?.history.map((entry) => entry.outcome)).toEqual(["gate_failed", "gate_failed"]);
			expect(saved?.lastFailure).toContain("GitHub Actions run #2 of relay-checks.yml at commit");
			expect(saved?.lastFailure).toContain("The run concluded failure");
			const logged = readEvents(events);
			expect(logged.filter((event) => event.type === "quota.tick" || event.type === "check.sandbox")).toEqual([]);
			expect(logged.filter((event) => event.type === "check.runner")).toHaveLength(2);
		});
	});
});
