/**
 * The contract before a queue's first task, and the first result (REPO-12, LOGIN_PLAN §2 F5 and F6).
 *
 * `relay queue run` runs for real against a scratch repository with no GitHub origin and a scratch agent folder, so
 * nothing reaches the network. The terminal is faked in two places only: stdin and stdout say they are a TTY, and
 * `askAtTerminal` answers from a script. Every answer here ends before a model would be asked for anything.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_SCOPE_DENY,
	emptySetupRecord,
	GitHubError,
	QueueStore,
	queueDirFor,
	resolveRepoIdentity,
	type SetupRecord,
	type Task,
	writeSetupRecord,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { CONTRACT_QUESTION, formatContract } from "../src/cli/first-task-screen.js";
import { runQueueCommand, supervisorHome } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { taskRunsOnClaudePlan } from "../src/core/claude-plan/unattended.js";
import {
	contractResult,
	contractRows,
	firstResultLines,
	firstTaskOf,
	type PushPorts,
	type TaskContract,
} from "../src/core/queue/contract.js";
import { writeSpendCeilings } from "../src/core/queue/policy.js";
import { CLAUDE_PLAN_SESSION_LOCKED_WHAT } from "../src/core/queue/task-runner.js";
import { FREE_PLAN, type PlanState, UNREACHABLE_LINE } from "../src/core/relay-account/plan.js";
import { NO_TASK_LIMIT_USD } from "../src/core/relay-credits/limits.js";
import { cacheRelayPlan } from "./utilities.js";

const terminal = vi.hoisted(() => ({ answers: [] as Array<string | undefined>, questions: [] as string[] }));

vi.mock("../src/cli/first-task-screen.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/cli/first-task-screen.js")>();
	return {
		...actual,
		askAtTerminal: () => async (question: string) => {
			terminal.questions.push(question);
			return terminal.answers.shift();
		},
	};
});

const AT = "2026-09-19T10:00:00.000Z";
const DEFAULT_DENY = "it never touches .git, .env files or keys";
const FREE_LINE = "On Free, it runs while this terminal is open; closing it puts the task back in the queue.";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** What setup kept when `npm test` failed with one named test and lint failed with two errors: neither is a gate. */
function setupFound(verified: SetupRecord["verified"] = []): SetupRecord {
	return {
		...emptySetupRecord(AT),
		base: "main",
		commit: "abcdef1234567890",
		verified,
		unverified: [
			{
				field: "test",
				command: "npm test",
				reason: "exit 1, 1 passed, 1 failed",
				at: AT,
				tests: { tests: 2, failed: 1, skipped: 0 },
				failing: [
					{ suite: "test", name: "takes the discount off once", file: "test/cart.test.js", message: "8.1 !== 9" },
				],
			},
			{
				field: "lint",
				command: "npm run lint",
				reason: "exit 1",
				at: AT,
				lint: { errors: 2, files: ["src/cart.js"], lines: ["src/cart.js:3:1: no-console Unexpected console"] },
			},
		],
	};
}

describe("the contract before a queue's first task (REPO-12)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let queueDir: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;
	let errorSpy: MockInstance<typeof console.error>;
	const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const logged = () => errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const tasks = async () => (await new QueueStore(queueDir).read()).tasks;
	const blueprint = (text: string) => {
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), text);
	};
	/** Nothing ran: no attempt, no worktree, no session. */
	const expectNothingRan = (task: Task | undefined) => {
		expect(task).toMatchObject({ status: "queued", attempts: 0, history: [] });
		expect(
			readdirSync(join(queueDir, "worktrees"), { withFileTypes: true }).filter((entry) => entry.isDirectory()),
		).toEqual([]);
		expect(existsSync(join(queueDir, "sessions"))).toBe(false);
	};

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queue-contract-")));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		mkdirSync(join(repo, "src"));
		mkdirSync(join(repo, "test"));
		writeFileSync(join(repo, "src", "cart.js"), "module.exports = {};\n");
		writeFileSync(join(repo, "test", "cart.test.js"), "require('node:test');\n");
		git(repo, "add", "-A");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		previousAgentDir = process.env[ENV_AGENT_DIR];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		queueDir = queueDirFor(supervisorHome(), await resolveRepoIdentity(repo));
		mkdirSync(join(queueDir, "worktrees"), { recursive: true });
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		terminal.answers.length = 0;
		terminal.questions.length = 0;
	});

	afterEach(() => {
		logSpy.mockRestore();
		errorSpy.mockRestore();
		for (const [stream, descriptor] of [
			[process.stdin, stdinTTY],
			[process.stdout, stdoutTTY],
		] as const) {
			if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
			else Reflect.deleteProperty(stream, "isTTY");
		}
		vi.unstubAllEnvs();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("shows the gates verified here and not a failing one, and not now leaves the task queued with nothing run", async () => {
		// Lint passed at setup and is the one gate; `npm test` failed, so it is not one.
		blueprint('lint:\n  - "true"\n');
		await writeSetupRecord(queueDir, setupFound([{ field: "lint", command: "true", at: AT, how: "passed" }]));
		expect(await runQueueCommand(["add", "Write the changelog for 1.2"], repo)).toBe(0);
		terminal.answers.push("q");

		expect(await runQueueCommand(["run"], repo)).toBe(0);

		const screen = printed();
		expect(screen).toContain(
			[
				"Task       Write the changelog for 1.2",
				`Done when  lint passes, and ${DEFAULT_DENY}`,
				"Limit      80 turns, no spend limit",
				"Branch     relay/write-the-changelog-for-1-2",
				"You get    a branch, not a PR: this repo has no GitHub remote",
				"",
				FREE_LINE,
			].join("\n"),
		);
		expect(screen).not.toContain("npm test");
		expect(screen).not.toMatch(/you can close/iu);
		expect(terminal.questions).toEqual([CONTRACT_QUESTION]);
		expect(screen).toContain(
			"t0001 stays in the queue, and nothing started. `relay queue run` shows it again when you are ready.",
		);
		const [task, ...others] = await tasks();
		expect(others).toEqual([]);
		expectNothingRan(task);
	});

	it("follows the first run's choice of a failing command's fix, which is its own done-when with no gate here", async () => {
		// Setup left both failing commands out of the file, so nothing is a gate on this machine.
		blueprint("runtime: node 22\n");
		await writeSetupRecord(queueDir, setupFound());
		terminal.answers.push("1", "q");

		expect(await runQueueCommand(["run"], repo)).toBe(0);

		const screen = printed();
		expect(screen).toContain("  1  Fix the failing test in test/cart.test.js");
		expect(screen).toContain("Task       Fix the failing test in test/cart.test.js");
		expect(screen).toContain(`Done when  \`npm test\` passes (what this task fixes), and ${DEFAULT_DENY}`);
		expect(screen).not.toContain("`npm run lint` pass");
		// The first run no longer stops at the choice; the contract comes next, then the run.
		expect(screen).not.toContain("Queued, not started");
		expect(terminal.questions.at(-1)).toBe(CONTRACT_QUESTION);
		expect(logged()).not.toContain("has no test, lint or build command");
		const [task] = await tasks();
		expect(task?.fixes).toEqual({ field: "test", command: "npm test" });
		expectNothingRan(task);
	});

	it("still refuses a first task that brings no gate of its own when no gate is verified here", async () => {
		blueprint("runtime: node 22\n");
		await writeSetupRecord(queueDir, setupFound());
		terminal.answers.push("Write the changelog for 1.2");

		expect(await runQueueCommand(["run"], repo)).toBe(1);

		expect(logged()).toContain(".relay/blueprint.yaml has no test, lint or build command");
		expect(terminal.questions).not.toContain(CONTRACT_QUESTION);
		expect(printed()).not.toContain("Done when");
		const [task] = await tasks();
		expect(task?.title).toBe("Write the changelog for 1.2");
		expectNothingRan(task);
	});

	it("edits the brief and budgets, holding them to the ceilings, and shows the contract again", async () => {
		// No model can be read here, so whose account the limit is on is not named (a key in the shell would name it).
		for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) vi.stubEnv(key, undefined);
		blueprint('test:\n  - "true"\n');
		// PROV-07's spend cap, as first run's question writes it.
		await writeSpendCeilings({ maxUsdPerTask: 25, maxUsdPerDay: 100 }, agentDir);
		expect(await runQueueCommand(["add", "Write the changelog for 1.2"], repo)).toBe(0);
		terminal.answers.push("e", "Start from the 1.1 entry.", "40", "30", "5", "q");

		expect(await runQueueCommand(["run"], repo)).toBe(0);

		const screen = printed();
		expect(screen).toContain("Limit      $25 this task on your provider account");
		expect(screen).toContain(
			"The spend budget of $30.00 is above your limit on this computer of $25.00 per task. Give $25.00 or less, or raise the limit with `relay policy --usd <amount>`, or the spending limit in /settings.",
		);
		expect(screen).toContain("Limit      $5 this task on your provider account");
		// Where the run lives is said once, not again after the edit.
		expect(screen.split("while this terminal is open").length).toBe(2);
		expect(terminal.questions).toEqual([
			CONTRACT_QUESTION,
			"Add to the brief (Enter adds nothing): ",
			"Turns per attempt (Enter keeps 80): ",
			"Spend per attempt in US dollars (Enter keeps none of its own): ",
			"Spend per attempt in US dollars (Enter keeps none of its own): ",
			CONTRACT_QUESTION,
		]);
		const [task] = await tasks();
		expect(task?.brief).toBe("Write the changelog for 1.2\n\nStart from the 1.1 entry.");
		expect(task?.title).toBe("Write the changelog for 1.2");
		expect(task?.budgets).toEqual({ turns: 40, usd: 5 });
		expectNothingRan(task);
	});

	it("says on a paid plan where the run lives, without Free's sentence", async () => {
		blueprint('test:\n  - "true"\n');
		cacheRelayPlan(agentDir, "pro");
		expect(await runQueueCommand(["add", "Write the changelog for 1.2"], repo)).toBe(0);
		terminal.answers.push("q");

		expect(await runQueueCommand(["run"], repo)).toBe(0);

		const screen = printed();
		expect(screen).toContain(
			"It runs in this terminal; `relay queue run --unattended` keeps one going after you close it.",
		);
		expect(screen).not.toContain("On Free");
		expectNothingRan((await tasks())[0]);
	});

	it("comes before a queue's first task only: one task waiting in a queue that has never started one", async () => {
		const store = await QueueStore.init(queueDir, { repo: await resolveRepoIdentity(repo), baseBranch: "main" });
		const first = await store.addTask({ title: "First", brief: "First" });
		expect(firstTaskOf(await store.read())?.id).toBe(first.task.id);

		// A second task waiting: the queue is a backlog now, worked in order without asking.
		const second = await store.addTask({ title: "Second", brief: "Second" });
		expect(firstTaskOf(await store.read())).toBeUndefined();
		// One taken off again leaves the first task first.
		await store.removeTask(second.task.id);
		expect(firstTaskOf(await store.read())?.id).toBe(first.task.id);

		// Once any task has started, however it ended, no task is the first any more.
		await store.update(first.task.id, (task) => {
			task.history.push({ attempt: 1, startedAt: 1, finishedAt: 2, outcome: "interrupted" });
		});
		expect(firstTaskOf(await store.read())).toBeUndefined();
	});
});

describe("what the contract says comes back (REPO-12)", () => {
	/** GitHub as the contract asks it: the token there is (none for `null`), and what it says about pushing. */
	const ports = (push: boolean | undefined | Error, token: string | null = "tok"): PushPorts => ({
		token: async () => (token ? { token } : undefined),
		canPush: async () => {
			if (push instanceof Error) throw push;
			return push;
		},
	});

	it("is a pull request only on GitHub with a token that can push, and a branch otherwise, saying why", async () => {
		expect(await contractResult({ draft: false }, ports(true))).toEqual({
			kind: "branch",
			why: "this repo has no GitHub remote",
		});
		expect(await contractResult({ github: "acme/api", draft: false }, ports(true, null))).toEqual({
			kind: "branch",
			why: "there's no GitHub token here (`gh auth login` adds one)",
		});
		expect(await contractResult({ github: "acme/api", draft: false }, ports(false))).toEqual({
			kind: "branch",
			why: "your GitHub token can't push to acme/api",
		});
		expect(await contractResult({ github: "acme/api", draft: true }, ports(true))).toEqual({
			kind: "pull_request",
			repo: "acme/api",
			draft: true,
		});
		expect(await contractResult({ github: "acme/api", draft: false }, ports(undefined))).toEqual({
			kind: "pull_request",
			repo: "acme/api",
			draft: false,
			unconfirmed: "GitHub did not say",
		});
		expect(await contractResult({ github: "acme/api", draft: false }, ports(new Error("offline")))).toEqual({
			kind: "pull_request",
			repo: "acme/api",
			draft: false,
			unconfirmed: "GitHub could not be asked (offline)",
		});
		// A token GitHub refuses, or one that cannot see the repository, will not push either.
		expect(
			await contractResult(
				{ github: "acme/api", draft: false },
				ports(new GitHubError("GitHub GET /repos/acme/api failed with 401", 401)),
			),
		).toEqual({
			kind: "branch",
			why: "GitHub refused your token",
		});
		expect(
			await contractResult(
				{ github: "acme/api", draft: false },
				ports(new GitHubError("GitHub GET /repos/acme/api failed with 404", 404)),
			),
		).toEqual({
			kind: "branch",
			why: "your GitHub token can't see acme/api",
		});
		// A server error is not an answer: the pull request is still promised, with the start of what went wrong.
		const page = `GitHub GET /repos/acme/api failed with 502: ${"<html>".repeat(40)}`;
		const serverError = await contractResult(
			{ github: "acme/api", draft: false },
			ports(new GitHubError(`${page}\nmore`, 502)),
		);
		expect(serverError).toMatchObject({
			kind: "pull_request",
			unconfirmed: `GitHub could not be asked (${page.slice(0, 120)})`,
		});
	});

	it("gives up on a GitHub that does not answer", async () => {
		const hanging: PushPorts = {
			token: async () => ({ token: "tok" }),
			canPush: (_token, _repo, signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
				}),
		};
		expect(await contractResult({ github: "acme/api", draft: false }, hanging, 20)).toMatchObject({
			kind: "pull_request",
			unconfirmed: "GitHub could not be asked (timed out)",
		});
	});
});

describe("the first result (REPO-12)", () => {
	const SINCE = 1_000;
	const pro: PlanState = {
		plan: {
			...FREE_PLAN,
			plan: "pro",
			limits: { queueRepositories: null, unattended: true, router: true, sandboxChecks: true, runners: false },
		},
		freshness: "cache",
	};
	const free: PlanState = { plan: FREE_PLAN, freshness: "signed-out" };
	const task = (overrides: Partial<Task>): Task => ({
		id: "t0001",
		slug: "fix-it",
		title: "Fix it",
		brief: "Fix it",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "verified",
		attempts: 1,
		maxAttempts: 2,
		branch: "relay/fix-it",
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	});

	it("names the outcome, the pull request, the report, what it spent and the budget that bound, then the hints", () => {
		const lines = firstResultLines({
			task: task({
				pullRequest: { number: 7, url: "https://github.com/acme/api/pull/7" },
				reportPath: ".relay/reports/2026-09-19-fix-it.md",
				history: [
					// An attempt from before this run is not this run's to count.
					{ attempt: 1, startedAt: 10, finishedAt: 20, outcome: "interrupted", costUsd: 9, turns: 9 },
					{
						attempt: 1,
						startedAt: SINCE,
						finishedAt: 2_000,
						outcome: "verified",
						costUsd: 1.25,
						turns: 80,
						budget: "turns",
					},
				],
			}),
			since: SINCE,
			stopReason: "drained",
			plan: free,
		});

		expect(lines).toEqual([
			"First result: t0001 Fix it was verified.",
			"  pull request  https://github.com/acme/api/pull/7",
			"  report        .relay/reports/2026-09-19-fix-it.md, on relay/fix-it",
			"  spent         $1.25 on your provider account over 80 turns; the turn budget bound: it used all 80 turns",
			'Queue more with: relay queue add "<what to do>"',
			"Running the queue while your laptop is closed is part of Pro. Run `relay upgrade` to start it, or `relay plan` to see the plan this machine is on.",
		]);
	});

	it("tells a machine that could not reach Relay so, rather than to upgrade, and a paid plan nothing", () => {
		const done = task({
			history: [{ attempt: 1, startedAt: SINCE, finishedAt: 2_000, outcome: "verified", turns: 12 }],
		});

		const offline = firstResultLines({
			task: done,
			since: SINCE,
			stopReason: "drained",
			plan: { plan: FREE_PLAN, freshness: "offline" },
		});
		const paid = firstResultLines({ task: done, since: SINCE, stopReason: "drained", plan: pro });

		expect(offline.at(-1)).toBe(UNREACHABLE_LINE);
		expect(offline.join("\n")).not.toContain("relay upgrade");
		expect(paid.at(-1)).toBe('Queue more with: relay queue add "<what to do>"');
		expect(paid).toContain(
			"  spent         $0.00 on your provider account over 12 turns; no budget ran out (the turns bind first, at 80)",
		);
		expect(paid).toContain("  branch        relay/fix-it");
	});

	it("on the Claude plan, says spend is an estimate at API list price that counts against the plan's limits", () => {
		const done = task({
			history: [{ attempt: 1, startedAt: SINCE, finishedAt: 2_000, outcome: "verified", costUsd: 1.25, turns: 12 }],
		});
		expect(
			firstResultLines({ task: done, since: SINCE, stopReason: "drained", plan: pro, claudePlan: true }),
		).toContain(
			"  spent         $1.25 (an estimate at API list price), counted against your Claude plan's usage limits over 12 turns; no budget ran out (the turns bind first, at 80)",
		);

		const contract: TaskContract = {
			taskId: "t0001",
			title: "Fix it",
			gates: ["npm test"],
			criteria: [],
			scope: { allow: ["**"], deny: [] },
			checkable: true,
			budgets: { turns: 80, hours: 12, usdPerTask: 25, usdPerDay: 100 },
			branch: "relay/fix-it",
			result: { kind: "branch", why: "origin is not on GitHub" },
			attached: false,
		};
		const budget = (shown: TaskContract) => contractRows(shown).find((row) => row.label === "Limit")?.value;
		expect(budget({ ...contract, claudePlan: true })).toBe(
			"$25 this task (an estimate at API list price), counted against your Claude plan's limits",
		);
		expect(budget(contract)).toBe("$25 this task on your provider account");
		expect(budget({ ...contract, budgets: { turns: 80, hours: 12 }, claudePlan: true })).toBe(
			"80 turns; it counts against your Claude plan's limits",
		);

		// Before the run loads its models: the task's own model, else the saved default's provider.
		const saved = (provider: string | undefined) => ({ getDefaultProvider: () => provider });
		expect(taskRunsOnClaudePlan(undefined, saved("claude-plan"))).toBe(true);
		expect(taskRunsOnClaudePlan(undefined, saved("openai"))).toBe(false);
		expect(taskRunsOnClaudePlan("openai/gpt-5.4", saved("claude-plan"))).toBe(false);
		expect(taskRunsOnClaudePlan("claude-plan/claude-sonnet-5-5", saved(undefined))).toBe(true);
	});

	it("says a branch only and why, a parked task's reason, the spend budget that bound, and a stopped run", () => {
		const branchOnly = firstResultLines({
			task: task({ history: [{ attempt: 1, startedAt: SINCE, finishedAt: 2_000, outcome: "verified" }] }),
			since: SINCE,
			stopReason: "drained",
			plan: pro,
			branchOnly: "origin is not a GitHub repository",
		});
		const parked = firstResultLines({
			task: task({
				status: "parked",
				attempts: 2,
				parkedReason: "Gate `npm test` exited 1 (attempt 2 of 2)",
				budgets: { turns: 80, usd: 5 },
				history: [
					{ attempt: 1, startedAt: SINCE, finishedAt: 2_000, outcome: "gate_failed", costUsd: 2 },
					{ attempt: 2, startedAt: 2_000, finishedAt: 3_000, outcome: "gate_failed", costUsd: 5, budget: "spend" },
				],
			}),
			since: SINCE,
			stopReason: "drained",
			plan: pro,
		});
		const stopped = firstResultLines({
			task: task({
				status: "queued",
				attempts: 0,
				history: [{ attempt: 1, startedAt: SINCE, finishedAt: 2_000, outcome: "interrupted", turns: 3 }],
			}),
			since: SINCE,
			stopReason: "stopped",
			plan: pro,
		});

		expect(branchOnly).toContain("  branch        relay/fix-it (a branch only: origin is not a GitHub repository)");
		expect(parked[0]).toBe("First result: t0001 Fix it was set aside: Gate `npm test` exited 1 (attempt 2 of 2).");
		expect(parked).toContain(
			"  spent         $7.00 on your provider account over 0 turns; the spend budget bound: it reached $5.00",
		);
		expect(stopped[0]).toBe(
			"First result: t0001 Fix it is back in the queue, since the run was stopped. `relay queue run` picks it up again.",
		);
		expect(stopped.some((line) => line.startsWith("  branch"))).toBe(false);

		// A Claude plan session open in another Relay process is said as such, not as a provider's usage limit.
		const locked = firstResultLines({
			task: task({
				status: "queued",
				attempts: 0,
				history: [{ attempt: 1, startedAt: SINCE, finishedAt: 2_000, outcome: "interrupted", turns: 0 }],
			}),
			since: SINCE,
			stopReason: "provider_limit",
			providerLimitWhat: CLAUDE_PLAN_SESSION_LOCKED_WHAT,
			plan: pro,
		});
		expect(locked[0]).toBe(
			"First result: t0001 Fix it is back in the queue, since this task's Claude plan session is open in another Relay process. `relay queue run` picks it up again.",
		);
	});
});

describe("the card before a run, in the craft spec's voice (25 Nov 2026)", () => {
	const live: TaskContract = {
		taskId: "t0001",
		title: "Make slug() in textutil.py drop punctuation, so test_slug in test_textutil.py passes",
		gates: ["python3 -m pytest"],
		gateKinds: ["test"],
		criteria: [],
		scope: { allow: ["**"], deny: [...DEFAULT_SCOPE_DENY] },
		checkable: true,
		budgets: { turns: 80, hours: 12, usdPerTask: 25, usdPerDay: 100, runCapUsd: 1, relayLimitUsd: 0.5 },
		branch: "relay/make-slug-in-textutil-py-drop",
		result: { kind: "branch", why: "this repo has no GitHub remote" },
		attached: false,
		provider: "relay",
	};

	it("says done when the tests pass, the limit in credits, the branch and what comes back, then the keys", () => {
		expect([...formatContract(live), CONTRACT_QUESTION]).toEqual([
			"Task       Make slug() in textutil.py drop punctuation, so test_slug in test_textutil.py passes",
			"Done when  the tests pass, and it never touches .git, .env files or keys",
			"Limit      $0.50 of credits this task",
			"Branch     relay/make-slug-in-textutil-py-drop",
			"You get    a branch, not a PR: this repo has no GitHub remote",
			"",
			"It runs in this terminal; `relay queue run --unattended` keeps one going after you close it.",
			"\nenter run · e edit · q not now  ",
		]);
		expect(formatContract(live, { lifetime: false })).toHaveLength(5);
	});

	it("names a lower run cap or day's ceiling, whose account a key's money is, and the kinds of check", () => {
		const limit = (shown: TaskContract) => contractRows(shown).find((row) => row.label === "Limit")?.value;
		const done = (shown: TaskContract) => contractRows(shown).find((row) => row.label === "Done when")?.value;
		expect(limit({ ...live, budgets: { ...live.budgets, runCapUsd: 0.25 } })).toBe(
			"$0.50 of credits this task · $0.25 this run",
		);
		expect(limit({ ...live, budgets: { ...live.budgets, relayLimitUsd: NO_TASK_LIMIT_USD } })).toBe(
			"no limit this task, paid from your credits · $1 this run",
		);
		const onKey = {
			...live,
			provider: "anthropic",
			budgets: { turns: 80, hours: 12, usdPerTask: 25, usdPerDay: 10 },
		};
		expect(limit(onKey)).toBe("$25 this task · $10 a day on your Anthropic account");
		expect(done({ ...live, gates: ["pytest", "ruff check", "make"], gateKinds: ["test", "lint", "build"] })).toBe(
			"the tests, lint and build pass, and it never touches .git, .env files or keys",
		);
		expect(
			done({ ...live, gates: ["ruff check"], gateKinds: ["lint"], scope: { allow: ["src/**"], deny: [] } }),
		).toBe("lint passes, and it changes only src/**");
	});
});
