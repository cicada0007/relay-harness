/**
 * E6 of the harness redesign: honest stop v2 (D-98, D-99 and D-100's amendments of 30 Oct 2026). With fakes only: real
 * git repositories in a temporary folder, stand-in workers and stand-in check machines; no model, sandbox or network.
 *
 * - which tests failed, read from a runner's output, and when every one is allowed (`failing-tests.ts`);
 * - the queue's gates go past a run that failed only allowed tests (`runInOrder`);
 * - the blueprint's `system_packages` and `allowed_failures`, read and added to with comments kept;
 * - the snapshot's recipe and fingerprint with them, and its red-main baseline;
 * - the structured stop's cause, whose side, next command and branches (`stop.ts`);
 * - every arm's branch kept on a stop (`keepArmBranches`);
 * - a queue run: main is red (no arm starts, parked at once), the agents' attempts fail (every branch kept), and a
 *   check that cannot run for a missing package; the stop on the task, on its log, and in its view;
 * - `relay snapshot --add` and `--allow-failing`.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addBlueprintEntries,
	failingTestNames,
	type GateRun,
	gatePassed,
	onlyAllowedFailures,
	parseBlueprint,
	type QueueCommands,
	QueueStore,
	RunEventLog,
	readTaskLog,
	runInOrder,
	runSupervisor,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSnapshotEdit } from "../src/cli/snapshot-edit.js";
import { keepArmBranches } from "../src/core/meta/arms/kept.js";
import { setMetaPart } from "../src/core/meta/parts.js";
import { queueRunnerFor } from "../src/core/meta/queue-runner.js";
import { missingPackageOf, providerError, redMainStop, stopOfPick, taskWord } from "../src/core/meta/stop.js";
import type { FinishedAttempt, PickResult } from "../src/core/meta/types.js";
import type { CleanMachines, MachineTry } from "../src/core/meta/understand/machines.js";
import { blueprintSetupId, type Recipe, recipeFromBlueprint } from "../src/core/meta/understand/recipe.js";
import { makeSnapshot, runnableOf } from "../src/core/meta/understand/snapshot.js";
import { taskViewFromRecords } from "../src/core/tasks/from-records.js";
import { taskEventsOfLog } from "../src/core/tasks/log.js";
import { reduceTaskEvents } from "../src/core/tasks/reduce.js";
import type { TaskView } from "../src/core/tasks/view.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(repo: string, files: Record<string, string> = { "README.md": "base\n" }): void {
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(repo, path, ".."), { recursive: true });
		writeFileSync(join(repo, path), content);
	}
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "base");
}

const VITEST_RED = [
	" RUN  v3.2.4 /repo",
	"",
	" ❯ tests/auth.spec.ts (3 tests | 3 failed) 14ms",
	"   × refreshes an expired session 5ms",
	"   × rejects a revoked token 2ms",
	"   × signs out on every device 1ms",
	" ✓ tests/export.spec.ts (118 tests) 40ms",
	"",
	"⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯",
	"",
	" FAIL  tests/auth.spec.ts > refreshes an expired session",
	"TypeError: cookies() is not a function",
	" FAIL  tests/auth.spec.ts > rejects a revoked token",
	"TypeError: cookies() is not a function",
	" FAIL  tests/auth.spec.ts > signs out on every device",
	"TypeError: cookies() is not a function",
	"",
	" Test Files  1 failed | 1 passed (2)",
	"      Tests  3 failed | 118 passed (121)",
].join("\n");

const MAIN_FAILING = [
	"tests/auth.spec.ts > refreshes an expired session",
	"tests/auth.spec.ts > rejects a revoked token",
	"tests/auth.spec.ts > signs out on every device",
];

function run(output: string, exitCode: number | null = 1): GateRun {
	return { command: "pnpm test", exitCode, timedOut: false, durationMs: 1, output };
}

describe("which tests failed, from a test command's output", () => {
	it("reads vitest's failures once each, by their longest name", () => {
		expect(failingTestNames(VITEST_RED)).toEqual(MAIN_FAILING);
	});

	it("reads jest, pytest, go, cargo and TAP", () => {
		expect(
			failingTestNames(
				["  ● auth › refreshes an expired session", "    ✕ refreshes an expired session (3 ms)"].join("\n"),
			),
		).toEqual(["auth › refreshes an expired session"]);
		expect(failingTestNames("FAILED tests/test_auth.py::test_refresh - AssertionError: no")).toEqual([
			"tests/test_auth.py::test_refresh",
		]);
		expect(failingTestNames("--- FAIL: TestRefresh (0.00s)\nFAIL\tgithub.com/x/auth\t0.01s")).toEqual([
			"TestRefresh",
		]);
		expect(failingTestNames("test auth::tests::refresh ... FAILED\ntest auth::tests::ok ... ok")).toEqual([
			"auth::tests::refresh",
		]);
		expect(failingTestNames("ok 1 - passes\nnot ok 2 - refreshes an expired session\n# fail 1")).toEqual([
			"refreshes an expired session",
		]);
	});

	it("names nothing in output it cannot read, so nothing in it is ever allowed", () => {
		expect(failingTestNames("Error: something broke\nexit status 1")).toBeUndefined();
		expect(onlyAllowedFailures(run("Error: something broke"), ["anything"])).toBeUndefined();
	});

	it("allows a run only when every failed test is allowed, by its name or part of it", () => {
		expect(onlyAllowedFailures(run(VITEST_RED), ["tests/auth.spec.ts"])).toEqual(MAIN_FAILING);
		expect(onlyAllowedFailures(run(VITEST_RED), ["refreshes an expired session", "rejects a revoked token"])).toBe(
			undefined,
		);
		expect(onlyAllowedFailures(run(VITEST_RED), [])).toBeUndefined();
		expect(onlyAllowedFailures(run(VITEST_RED, 0), ["tests/auth.spec.ts"])).toBeUndefined();
		expect(onlyAllowedFailures({ ...run(VITEST_RED), timedOut: true }, ["tests/auth.spec.ts"])).toBeUndefined();
	});

	it("the queue's gates go past a run that failed only allowed tests, and stop at one that did not", async () => {
		const outputs: Record<string, GateRun> = {
			"pnpm test": run(VITEST_RED),
			"pnpm lint": { ...run("", 0), command: "pnpm lint" },
			"pnpm build": { ...run("error TS2322", 2), command: "pnpm build" },
		};
		const allowed = await runInOrder(["pnpm test", "pnpm lint"], async (command) => outputs[command] as GateRun, [
			"tests/auth.spec.ts",
		]);
		expect(allowed.passed).toBe(true);
		expect(allowed.runs.map((each) => each.command)).toEqual(["pnpm test", "pnpm lint"]);
		expect(allowed.runs[0]?.allowed).toEqual(MAIN_FAILING);
		expect(gatePassed(allowed.runs[0] as GateRun)).toBe(true);
		const stopped = await runInOrder(
			["pnpm test", "pnpm build", "pnpm lint"],
			async (command) => outputs[command] as GateRun,
			["tests/auth.spec.ts"],
		);
		expect(stopped.passed).toBe(false);
		expect(stopped.runs.map((each) => each.command)).toEqual(["pnpm test", "pnpm build"]);
		const plain = await runInOrder(["pnpm test", "pnpm lint"], async (command) => outputs[command] as GateRun);
		expect(plain).toMatchObject({ passed: false, runs: [{ command: "pnpm test" }] });
	});
});

describe("the blueprint's system packages and allowed failures", () => {
	const TEXT = [
		"# How relay prepares this repository.",
		"initialize: pnpm install",
		"test:",
		"  - pnpm test # the suite",
		"",
	].join("\n");

	it("reads them, and adds to them with every comment kept", () => {
		expect(parseBlueprint(TEXT).systemPackages).toBeUndefined();
		const added = addBlueprintEntries(TEXT, "system_packages", ["webkit", "webkit", "libvips"]);
		const allowed = addBlueprintEntries(added, "allowed_failures", ["tests/auth.spec.ts > rejects a revoked token"]);
		expect(allowed).toContain("# How relay prepares this repository.");
		expect(allowed).toContain("# the suite");
		const parsed = parseBlueprint(allowed);
		expect(parsed.systemPackages).toEqual(["webkit", "libvips"]);
		expect(parsed.allowedFailures).toEqual(["tests/auth.spec.ts > rejects a revoked token"]);
		expect(parsed.test).toEqual(["pnpm test"]);
		// Adding what is there changes nothing, not even the quoting.
		expect(addBlueprintEntries(allowed, "system_packages", ["webkit"])).toBe(allowed);
	});

	it("the recipe installs a Playwright browser after the setup and an apt-get package first", () => {
		const blueprint = parseBlueprint(
			addBlueprintEntries(addBlueprintEntries(TEXT, "system_packages", ["webkit", "libvips"]), "allowed_failures", [
				"tests/auth.spec.ts",
			]),
		);
		const recipe = recipeFromBlueprint(blueprint, ".relay/blueprint.yaml", "blueprint");
		expect(recipe.systemPackages).toEqual(["libvips"]);
		expect(recipe.setup).toEqual(["pnpm install", "npx playwright install --with-deps webkit"]);
		expect(recipe.allowedFailures).toEqual(["tests/auth.spec.ts"]);
	});

	it("a blueprint without them is fingerprinted as before; adding one makes the snapshot again", async () => {
		const root = mkdtempSync(join(tmpdir(), "stop-print-"));
		try {
			const repo = join(root, "repo");
			initRepo(repo, { ".relay/blueprint.yaml": TEXT });
			const before = await blueprintSetupId(repo);
			writeFileSync(join(repo, ".relay/blueprint.yaml"), addBlueprintEntries(TEXT, "system_packages", ["webkit"]));
			const after = await blueprintSetupId(repo);
			expect(after).not.toBe(before);
			writeFileSync(join(repo, ".relay/blueprint.yaml"), `${TEXT}scope:\n  allow: ["**"]\n`);
			expect(await blueprintSetupId(repo)).toBe(before);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("the snapshot's red-main baseline", () => {
	function machines(output: string): CleanMachines {
		return {
			sandboxes: "own",
			tryRecipe: async ({ recipe }: { recipe: Recipe }): Promise<MachineTry> => ({
				state: "tried",
				checks: recipe.checks.map((command) =>
					command === "pnpm test"
						? { command, exitCode: 1, timedOut: false, durationMs: 1, output }
						: { command, exitCode: 0, timedOut: false, durationMs: 1, output: "" },
				),
				snapshotId: "snap_9f2c",
				costUsd: 0,
			}),
		} as unknown as CleanMachines;
	}
	const recipe = {
		systemPackages: [],
		setup: ["pnpm install"],
		checks: ["pnpm test", "pnpm lint"],
		from: "blueprint" as const,
		read: ".relay/blueprint.yaml",
		secrets: [],
	};
	const input = { commit: "7c09d2a41e1c", recipe, files: {}, contextDir: "/nowhere" };

	it("keeps the tests that fail on main, and hands them to the arms' profile", async () => {
		const made = await makeSnapshot(input, { machines: machines(VITEST_RED), budgetLeftUsd: 0 });
		if (!("record" in made)) throw new Error("no record");
		expect(made.record.baseline).toEqual([{ command: "pnpm test", commit: "7c09d2a41e1c", failing: MAIN_FAILING }]);
		expect(made.record.leftOut.map((each) => each.command)).toEqual(["pnpm test"]);
		expect(runnableOf(made.record).baseline).toEqual(made.record.baseline);
	});

	it("a check that fails only allowed tests passes, and the record says which", async () => {
		const made = await makeSnapshot(
			{ ...input, recipe: { ...recipe, allowedFailures: ["tests/auth.spec.ts"] } },
			{ machines: machines(VITEST_RED), budgetLeftUsd: 0 },
		);
		if (!("record" in made)) throw new Error("no record");
		expect(made.record.checks).toEqual(["pnpm test", "pnpm lint"]);
		expect(made.record.baseline).toBeUndefined();
		expect(made.record.allowedFailures).toEqual([{ command: "pnpm test", tests: MAIN_FAILING }]);
	});
});

function attempt(id: string, extra: Partial<FinishedAttempt> = {}): FinishedAttempt {
	return {
		arm: {
			id,
			harness: id === "a1" ? "codex" : "claude-code",
			model: "default",
			strategy: "direct",
			budgetUsd: 1,
			where: "local",
		},
		worktree: "/nowhere",
		baseCommit: "base",
		diff: "diff --git a/x b/x\n+1\n",
		steps: [],
		costUsd: 0,
		durationMs: 1,
		ending: "finished",
		...extra,
	};
}

function pickOf(checks: PickResult["checks"]): PickResult {
	return { picked: null, checks, repaired: false, reason: "none passed", costUsd: 0 };
}

const BRANCHES = [
	{ arm: "codex", armId: "a1", branch: "relay/t0001-codex" },
	{ arm: "claude", armId: "a2", branch: "relay/t0001-claude" },
];

describe("the structured stop: cause, whose side, next, branches", () => {
	it("names the task by its issue's number, else its slug", () => {
		expect(taskWord({ slug: "login-loops", source: { kind: "issue", number: 214 } })).toBe("214");
		expect(taskWord({ slug: "login-loops", source: { kind: "text" } })).toBe("login-loops");
	});

	it("main is red before any agent ran: the repository's, with the tests and the command that allows them", () => {
		const baseline = [{ command: "pnpm test", commit: "7c09d2a41e1c", failing: MAIN_FAILING }];
		expect(redMainStop({ word: "export-retry", baseline, allowed: undefined })).toEqual({
			cause: "3 tests fail on main before any change (`pnpm test` at 7c09d2a), so no change could be shown to work",
			whose: "repo",
			kind: "red-main",
			next: "relay snapshot --allow-failing && relay retry export-retry",
			mainRed: { command: "pnpm test", commit: "7c09d2a41e1c", failing: MAIN_FAILING },
		});
		expect(redMainStop({ word: "x", baseline, allowed: ["tests/auth.spec.ts"] })).toBeUndefined();
		expect(redMainStop({ word: "x", baseline: undefined, allowed: undefined })).toBeUndefined();
		// One allowed, two still red.
		expect(redMainStop({ word: "x", baseline, allowed: ["refreshes an expired session"] })?.mainRed?.failing).toEqual(
			MAIN_FAILING.slice(1),
		);
	});

	it("does not stop a task held to making main's failing check pass (D-121)", () => {
		const baseline = [{ command: "pnpm test", commit: "7c09d2a41e1c", failing: MAIN_FAILING }];
		expect(redMainStop({ word: "x", baseline, allowed: undefined, failingOnBase: ["pnpm test"] })).toBeUndefined();
		// Another check red on main still stops it.
		expect(redMainStop({ word: "x", baseline, allowed: undefined, failingOnBase: ["npm run test:e2e"] })?.kind).toBe(
			"red-main",
		);
	});

	it("finds the package a check's output says the snapshot lacks", () => {
		expect(
			missingPackageOf(
				"browserType.launch: Executable doesn't exist at /home/user/.cache/ms-playwright/webkit-2104/pw_run.sh\nnpx playwright install",
			),
		).toBe("webkit");
		expect(missingPackageOf("sh: jq: command not found")).toBe("jq");
		expect(missingPackageOf("/bin/sh: 1: imagemagick: not found")).toBe("imagemagick");
		expect(missingPackageOf("zsh: command not found: ffmpeg")).toBe("ffmpeg");
		expect(missingPackageOf("AssertionError: expected 41 to be 42")).toBeUndefined();
		expect(providerError("Anthropic overloaded (529)")).toBe(true);
		expect(providerError("test failed")).toBe(false);
	});

	it("Relay's snapshot lacks a package: Relay's side, and the command adds it and retries", () => {
		const reproduce = {
			name: "Reproduce R1",
			kind: "reproduce" as const,
			passed: false,
			detail: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/webkit-2104/pw_run.sh",
		};
		const stop = stopOfPick({
			word: "214",
			attempts: [attempt("a1"), attempt("a2")],
			pick: pickOf({ a1: [reproduce], a2: [reproduce] }),
			sentence: "Relay made 2 attempts …",
			branches: BRANCHES,
			closest: "a1",
		});
		expect(stop).toEqual({
			cause: "webkit isn't installed in the task's setup, so the bug couldn't be reproduced yet",
			whose: "relay",
			kind: "needs-package",
			missing: "webkit",
			next: "relay snapshot --add webkit && relay retry 214",
			branch: "relay/t0001-codex",
			branches: [
				{ arm: "codex", branch: "relay/t0001-codex" },
				{ arm: "claude", branch: "relay/t0001-claude" },
			],
		});
	});

	it("an attempt whose only failed tests are main's is not blamed on its agent", () => {
		const failed = {
			name: "`pnpm test`",
			kind: "project" as const,
			passed: false,
			detail: "exit 1",
			failing: MAIN_FAILING.slice(0, 2),
		};
		const baseline = [{ command: "pnpm test", commit: "7c09d2a41e1c", failing: MAIN_FAILING }];
		const stop = stopOfPick({
			word: "export-retry",
			attempts: [attempt("a1")],
			pick: pickOf({ a1: [failed] }),
			sentence: "Relay made one attempt …",
			branches: BRANCHES.slice(0, 1),
			closest: "a1",
			baseline,
		});
		expect(stop).toMatchObject({
			whose: "repo",
			kind: "red-main",
			next: "relay snapshot --allow-failing && relay retry export-retry",
		});
		// One failed test of its own, and it is the agents'.
		const own = { ...failed, failing: [...MAIN_FAILING.slice(0, 1), "tests/export.spec.ts > retries on a timeout"] };
		expect(
			stopOfPick({
				word: "export-retry",
				attempts: [attempt("a1")],
				pick: pickOf({ a1: [own] }),
				sentence: "Relay made one attempt …",
				branches: BRANCHES.slice(0, 1),
				baseline,
			}),
		).toMatchObject({ whose: "agents", kind: "proof-failed", cause: "Relay made one attempt …" });
	});

	it("every attempt failed at its provider: the provider's", () => {
		const stop = stopOfPick({
			word: "t1",
			attempts: [
				attempt("a1", { ending: "failed", diff: "", error: "Anthropic overloaded (529) after 10 attempts" }),
				attempt("a2", { ending: "failed", diff: "", error: "OpenAI: 503 service unavailable" }),
			],
			pick: pickOf({ a1: [], a2: [] }),
			sentence: "Relay made 2 attempts …",
			branches: [],
		});
		expect(stop).toEqual({
			// Rewrite 8: the provider's trouble in the chat's friendly words, never its raw text ("overloaded (529)").
			cause: "Anthropic is busy right now, so the work stopped before it could be checked",
			whose: "provider",
			kind: "provider",
			next: "relay retry t1",
		});
	});

	it("the agents' attempts failed: the agents', with the plain sentence and every branch", () => {
		const failed = { name: "`npm test`", kind: "project" as const, passed: false, detail: "exit 1: expected 41" };
		expect(
			stopOfPick({
				word: "answer",
				attempts: [attempt("a1"), attempt("a2")],
				pick: pickOf({ a1: [failed], a2: [failed] }),
				sentence: "Relay made 2 attempts at once …",
				branches: BRANCHES,
				closest: "a2",
			}),
		).toEqual({
			cause: "Relay made 2 attempts at once …",
			whose: "agents",
			kind: "proof-failed",
			next: "relay retry answer",
			branch: "relay/t0001-claude",
			branches: [
				{ arm: "codex", branch: "relay/t0001-codex" },
				{ arm: "claude", branch: "relay/t0001-claude" },
			],
		});
		expect(
			stopOfPick({
				word: "answer",
				attempts: [attempt("a1", { diff: "" })],
				pick: pickOf({}),
				sentence: "none",
				branches: [],
			}),
		).toMatchObject({ whose: "agents", kind: "no-work" });
	});
});

describe("every arm's branch is kept on a stop", () => {
	let root: string;
	let repo: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "stop-branches-"));
		repo = join(root, "repo");
		initRepo(repo);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

	it("each attempt with work on relay/<task>-<agent>, from the task's base; an arm id when a harness ran twice", async () => {
		const base = git(repo, "rev-parse", "HEAD");
		const copies: string[] = [];
		for (const [index, content] of ["40", "41", "42"].entries()) {
			const dir = join(root, `copy${index}`);
			git(repo, "worktree", "add", "-q", "--detach", dir, base);
			writeFileSync(join(dir, "answer.txt"), `${content}\n`);
			copies.push(dir);
		}
		const finished = (id: string, harness: FinishedAttempt["arm"]["harness"], worktree: string, extra = {}) =>
			({
				...attempt(id),
				arm: { ...attempt(id).arm, harness },
				worktree,
				baseCommit: base,
				...extra,
			}) as FinishedAttempt;
		const kept = await keepArmBranches({
			repo,
			task: { id: "t0007", repoDir: repo, projectKey: "local/repo", request: "x", baseCommit: base, budgetUsd: 1 },
			attempts: [
				finished("a1", "codex", copies[0] as string),
				finished("a2", "claude-code", copies[1] as string),
				finished("a3", "claude-code", copies[2] as string),
				// Stopped before it finished: never kept.
				finished("a4", "relay", repo, { ending: "cancelled" }),
			],
		});
		expect(kept).toEqual([
			{ arm: "codex", armId: "a1", branch: "relay/t0007-codex" },
			{ arm: "claude", armId: "a2", branch: "relay/t0007-claude-a2" },
			{ arm: "claude", armId: "a3", branch: "relay/t0007-claude-a3" },
		]);
		expect(git(repo, "show", "relay/t0007-codex:answer.txt")).toBe("40");
		expect(git(repo, "show", "relay/t0007-claude-a3:answer.txt")).toBe("42");
		expect(git(repo, "rev-parse", "relay/t0007-claude-a2^")).toBe(base);
		expect(git(repo, "remote")).toBe("");
	});
});

describe("a queue run that stops honestly (E6)", () => {
	let root: string;
	let repo: string;
	let stateDir: string;
	let worktreesDir: string;
	let store: QueueStore;
	let events: RunEventLog;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "meta-stop-"));
		repo = join(root, "repo");
		stateDir = join(root, "state");
		worktreesDir = join(stateDir, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(stateDir, "runs", "r1"), "r1", Date.now, { queueDir: stateDir });
	});

	afterEach(() => {
		setMetaPart("understand", undefined);
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	async function work(commands: QueueCommands, workers: Record<string, TaskRunner>, baseline?: boolean) {
		if (baseline) {
			setMetaPart("understand", () => async () => ({
				kind: "bug",
				difficulty: "medium",
				runnable: {
					ok: true,
					checks: commands.gates,
					baseline: [{ command: "pnpm test", commit: "7c09d2a41e1c", failing: MAIN_FAILING }],
				},
				reason: "a test",
			}));
		}
		const lines: string[] = [];
		const worked = queueRunnerFor({
			enabled: true,
			runner: workers.a1 as TaskRunner,
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: (arm) => workers[arm.id],
				worktreesDir,
				e2b: false,
				attempts: 2,
				log: (line) => lines.push(line),
			}),
		});
		await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		const [task] = (await store.read()).tasks;
		if (!task) throw new Error("no task");
		const log = await readTaskLog(stateDir, task.id);
		return { task, lines, log };
	}

	function viewOf(
		task: Awaited<ReturnType<typeof work>>["task"],
		log: Awaited<ReturnType<typeof work>>["log"],
	): TaskView {
		return taskViewFromRecords({ task, repo: { name: "repo" }, log });
	}

	it("main is red: no arm starts, the task is parked at once on the repository's side", async () => {
		let ran = 0;
		const worker: TaskRunner = {
			run: async () => {
				ran++;
				return {};
			},
		};
		const commands: QueueCommands = { initialize: [], maintenance: [], gates: ["true"] };
		await store.addTask({
			title: "Retry exports",
			brief: "Retry export jobs on storage timeouts",
			budgets: { turns: 3, usd: 2 },
		});
		const { task, lines, log } = await work(commands, { a1: worker, a2: worker }, true);
		expect(ran).toBe(0);
		expect(task.status).toBe("parked");
		expect(task.attempts).toBe(1);
		expect(task.stop).toMatchObject({
			whose: "repo",
			kind: "red-main",
			next: `relay snapshot --allow-failing && relay retry ${task.slug}`,
			mainRed: { command: "pnpm test", failing: MAIN_FAILING },
		});
		expect(
			lines.some((line) => line.startsWith(`${task.id} stops before any agent starts: 3 tests fail on main`)),
		).toBe(true);
		// The task's log carries it, and the view reads it from the task and from the log alike.
		const stopped = log.find((entry) => entry.kind === "state" && entry.state === "stopped");
		expect(stopped).toMatchObject({ stop: { whose: "repo", kind: "red-main" } });
		const view = viewOf(task, log);
		expect(view.state).toBe("stopped");
		expect(view.stop).toMatchObject({ whose: "repo", kind: "red-main", mainRed: { failing: MAIN_FAILING } });
		const replayed = reduceTaskEvents({ ...view, state: "running", arms: [] }, taskEventsOfLog(log));
		expect(replayed.stop).toEqual(view.stop);
		// A person's retry starts afresh.
		const retried = await store.retryTask(task.id);
		expect(retried.stop).toBeUndefined();
	});

	it("allowed in the blueprint, main's failures stop nothing", async () => {
		const worker: TaskRunner = {
			run: async (request) => {
				writeFileSync(join(request.cwd, "answer.txt"), "42\n");
				return {};
			},
		};
		// The project's test command fails main's three tests on every commit, as a red main does.
		writeFileSync(join(repo, "red.txt"), `${VITEST_RED}\n`);
		git(repo, "add", "red.txt");
		git(repo, "commit", "-q", "-m", "red");
		const commands: QueueCommands = {
			initialize: [],
			maintenance: [],
			gates: ["cat red.txt; exit 1", 'test "$(cat answer.txt)" = 42'],
			allowedFailures: ["tests/auth.spec.ts"],
		};
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const { task, log } = await work(commands, { a1: worker, a2: worker }, true);
		expect(task.status).toBe("verified");
		expect(task.stop).toBeUndefined();
		// Relay's own checks ran both gates, the red one passing for its allowed failures only.
		const clean = log
			.filter((entry) => entry.kind === "run" && entry.clean)
			.map((entry) => entry.kind === "run" && entry.command);
		expect(clean).toContain('test "$(cat answer.txt)" = 42');
		// Without the allowance the same red gate stops every attempt.
		const red = await runInOrder(["cat red.txt; exit 1"], async (command) => ({ ...run(VITEST_RED), command }));
		expect(red.passed).toBe(false);
	});

	it("the agents' attempts fail: every arm's branch is kept, and the stop names them", async () => {
		const workers: Record<string, TaskRunner> = {
			a1: {
				run: async (request) => {
					writeFileSync(join(request.cwd, "answer.txt"), "40\n");
					return {};
				},
			},
			a2: {
				run: async (request) => {
					writeFileSync(join(request.cwd, "answer.txt"), "41\n");
					return {};
				},
			},
		};
		const commands: QueueCommands = { initialize: [], maintenance: [], gates: ['test "$(cat answer.txt)" = 42'] };
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const { task, log } = await work(commands, workers);
		expect(task.status).toBe("parked");
		expect(task.stop).toMatchObject({
			whose: "agents",
			kind: "proof-failed",
			next: `relay retry ${task.slug}`,
			branches: [
				{ arm: "relay", branch: "relay/t0001-relay-a1" },
				{ arm: "relay", branch: "relay/t0001-relay-a2" },
			],
		});
		// Rewrite 8: the cause says what failed, in plain words; where the work is kept is the card's own sentence.
		expect(task.stop?.cause).toBe('`test "$(cat answer.txt)" = 42` still fails after the changes');
		expect(task.stop?.cause).not.toMatch(/attempt|handed over/u);
		expect(git(repo, "show", "relay/t0001-relay-a1:answer.txt")).toBe("40");
		expect(git(repo, "show", "relay/t0001-relay-a2:answer.txt")).toBe("41");
		// The closest one's best-attempt branch stays, as before.
		expect(git(repo, "branch", "--list", "relay/t0001/best-attempt")).not.toBe("");
		expect(viewOf(task, log).stop?.branches).toHaveLength(2);
	});

	it("a check that cannot run for a missing package: Relay's side, and the command that adds it", async () => {
		const worker: TaskRunner = {
			run: async (request) => {
				writeFileSync(join(request.cwd, "answer.txt"), "42\n");
				return {};
			},
		};
		const commands: QueueCommands = {
			initialize: [],
			maintenance: [],
			gates: ["relay-test-no-such-tool --version"],
		};
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const { task } = await work(commands, { a1: worker, a2: worker });
		expect(task.status).toBe("parked");
		expect(task.stop).toMatchObject({
			whose: "relay",
			kind: "needs-package",
			missing: "relay-test-no-such-tool",
			next: `relay snapshot --add relay-test-no-such-tool && relay retry ${task.slug}`,
		});
	});
});

describe("relay snapshot --add and --allow-failing", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	const out: string[] = [];
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "snapshot-edit-"));
		repo = join(root, "repo");
		queueDir = join(root, "queue");
		out.length = 0;
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const print = (line: string) => out.push(line);

	it("adds a package to the blueprint, and allows main's failing tests from the snapshot", async () => {
		initRepo(repo, { ".relay/blueprint.yaml": "# mine\ntest: pnpm test\n" });
		expect(await runSnapshotEdit(["--add", "webkit"], repo, { print, queueDir })).toBe(0);
		expect(out).toEqual([
			"Added webkit to the snapshot in .relay/blueprint.yaml.",
			"The next task makes the snapshot again with it, or run relay snapshot --rebuild now.",
			"Commit the blueprint to keep it for everyone.",
		]);
		mkdirSync(queueDir, { recursive: true });
		writeFileSync(
			join(queueDir, "runnable.json"),
			JSON.stringify({
				version: 1,
				ok: false,
				commit: "7c09d2a41e1c",
				checks: [],
				files: {},
				baseline: [{ command: "pnpm test", commit: "7c09d2a41e1c", failing: MAIN_FAILING }],
			}),
		);
		out.length = 0;
		expect(await runSnapshotEdit(["--allow-failing"], repo, { print, queueDir })).toBe(0);
		expect(out[0]).toBe(
			"Allowed 3 failing tests in .relay/blueprint.yaml; every proof that relies on them lists them:",
		);
		const text = readFileSync(join(repo, ".relay/blueprint.yaml"), "utf8");
		expect(text.startsWith("# mine")).toBe(true);
		expect(parseBlueprint(text)).toMatchObject({ systemPackages: ["webkit"], allowedFailures: MAIN_FAILING });
		out.length = 0;
		expect(
			await runSnapshotEdit(["--allow-failing", "rejects a revoked token", "--json"], repo, { print, queueDir }),
		).toBe(0);
		expect(JSON.parse(out.join("\n"))).toMatchObject({ changed: true, allowed: ["rejects a revoked token"] });
		out.length = 0;
		expect(await runSnapshotEdit(["--add", "webkit"], repo, { print, queueDir })).toBe(0);
		expect(out).toEqual([".relay/blueprint.yaml already has it; nothing changed."]);
	});

	it("refuses a name apt-get would not take, a repository with no blueprint, and nothing to allow", async () => {
		initRepo(repo, { "README.md": "x\n" });
		await expect(runSnapshotEdit(["--add", "webkit"], repo, { print, queueDir })).rejects.toThrow(
			"This repository has no blueprint yet (.relay/blueprint.yaml). The first relay queue run sets one up; then run this again.",
		);
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), "test: pnpm test\n");
		await expect(runSnapshotEdit(["--add", "rm -rf /"], repo, { print, queueDir })).rejects.toThrow(
			'"rm -rf /" is not a package the snapshot can install',
		);
		await expect(runSnapshotEdit(["--allow-failing"], repo, { print, queueDir })).rejects.toThrow(
			"The snapshot found no failing tests on main to allow.",
		);
	});
});
