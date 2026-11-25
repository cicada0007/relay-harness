/**
 * D-121: A REPOSITORY WHOSE TESTS FAIL ON MAIN IS STILL WORKABLE.
 *
 * The scenario found testing 0.6.134 as a new user (20 Nov 2026): calc.py's `add` returns `a - b`, and test_calc.py
 * asserts `add(2, 3) == 5` with unittest. Setup found `python3 -m unittest`, saw it fail on main, and left it out of
 * the blueprint, so the first task, "fix the add function so the test passes", was refused: no check. Adding the
 * command back by hand was refused too: it was tried on main first, and failed.
 *
 * Now a test command that runs and fails its tests on main is kept, as every task's check while nothing else passes
 * there: a task that turns it green is proven, one that leaves it red is not, and says the tests were failing already.
 * A command that cannot run at all is still refused.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	gateCommands,
	parseBlueprint,
	type QueueCommands,
	QueueStore,
	type RepoIdentity,
	type RunRequest,
	type RunResult,
	readSetupRecord,
	runSupervisor,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noGatesMessage } from "../src/cli/queue-command.js";
import { type PreparedBlueprint, prepareBlueprint } from "../src/core/queue/control.js";

const UNITTEST = "python3 -m unittest";

function hasPython(): boolean {
	try {
		execFileSync("python3", ["--version"], { stdio: "pipe" });
		return true;
	} catch {
		return false;
	}
}

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** The new user's repository: one commit on main, whose one test fails. */
function redRepo(root: string): string {
	const repo = join(root, "calc");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "calc.py"), "def add(a, b):\n    return a - b\n");
	writeFileSync(
		join(repo, "test_calc.py"),
		[
			"import unittest",
			"from calc import add",
			"",
			"",
			"class TestCalc(unittest.TestCase):",
			"    def test_add(self):",
			"        self.assertEqual(add(2, 3), 5)",
			"",
		].join("\n"),
	);
	writeFileSync(join(repo, ".gitignore"), "__pycache__/\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "base");
	return repo;
}

describe.skipIf(!hasPython())("a repository whose tests fail on main (D-121)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let identity: RepoIdentity;
	let lines: string[];

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "queue-red-main-")));
		repo = redRepo(root);
		queueDir = join(root, "queue");
		identity = { owner: "local", name: "calc", path: repo };
		lines = [];
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const prepare = () => prepareBlueprint({ identity, queueDir, baseBranch: "main", log: (line) => lines.push(line) });

	const blueprintText = () => readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");

	it("keeps the test command in the blueprint, recorded as failing on main, as the check of every task", async () => {
		const prepared = await prepare();

		expect(parseBlueprint(blueprintText()).test).toEqual([UNITTEST]);
		expect(blueprintText()).toContain("# Failing already: test `python3 -m unittest` exited 1 in a clean checkout");
		expect(blueprintText()).not.toContain("# Left out of test");
		expect(prepared.blueprint.test).toEqual([UNITTEST]);
		expect(gateCommands(prepared.blueprint)).toEqual([UNITTEST]);
		expect(prepared.failingOnBase).toEqual([UNITTEST]);
		expect(prepared.omitted).toEqual([]);
		expect(lines.some((line) => line.startsWith(`test \`${UNITTEST}\` runs, and its tests fail already`))).toBe(true);
		expect(lines.some((line) => line.startsWith("left out of test"))).toBe(false);
		const record = await readSetupRecord(queueDir);
		expect(record?.unverified).toEqual([
			expect.objectContaining({
				field: "test",
				command: UNITTEST,
				failsOnBase: expect.objectContaining({ commit: git(repo, "rev-parse", "main") }),
			}),
		]);

		// The next run does not try it on the same main again: it would only fail again. It is still the check.
		lines.length = 0;
		const again = await prepare();
		expect(again.steps).toEqual([]);
		expect(gateCommands(again.blueprint)).toEqual([UNITTEST]);
		expect(again.failingOnBase).toEqual([UNITTEST]);
		expect(again.notYetVerified).toEqual([]);
	});

	it("takes the command back when a person adds it to a blueprint an earlier relay left it out of", async () => {
		// What 0.6.134 wrote: `test: []`, a note that it was left out, and its failure in setup.json.
		await prepare();
		const record = await readSetupRecord(queueDir);
		writeFileSync(
			join(queueDir, "setup.json"),
			JSON.stringify({
				...record,
				unverified: record?.unverified.map(({ failsOnBase: _mark, ...entry }) => entry),
			}),
		);
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			[
				"# Left out of test: `python3 -m unittest` exited 1 in a clean checkout of main (FAILED (failures=1)).",
				"version: 1",
				"test:",
				`  - ${UNITTEST}`,
				"lint: []",
				"build: []",
				"",
			].join("\n"),
		);
		lines.length = 0;

		const prepared = await prepare();

		expect(prepared.steps.map((step) => [step.command, step.outcome])).toEqual([[UNITTEST, "failed"]]);
		expect(gateCommands(prepared.blueprint)).toEqual([UNITTEST]);
		expect(prepared.notYetVerified).toEqual([]);
		expect(blueprintText()).toContain(
			"# Failing already: test `python3 -m unittest` ran in a clean checkout of main",
		);
		expect(blueprintText()).not.toContain("# Left out of test");
		expect(lines.some((line) => line.startsWith(`test \`${UNITTEST}\` runs, and its tests fail already`))).toBe(true);
	});

	it("tries a command an earlier relay left out for a missing tool first, as a newly saved one is (25 Nov 2026)", async () => {
		// What an earlier relay wrote when the runner was not installed: the command left out, and the person told to
		// edit the file. The runner is there now.
		await prepare();
		const record = await readSetupRecord(queueDir);
		writeFileSync(
			join(queueDir, "setup.json"),
			JSON.stringify({
				...record,
				unverified: record?.unverified.map(({ failsOnBase: _mark, ...entry }) => ({ ...entry, reason: "exit 1" })),
			}),
		);
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			[
				"# Left out of test: `python3 -m unittest` exited 1 in a clean checkout of main (/usr/bin/python3: No module named unittest).",
				"# Left out of test: `python3 -m relay_no_such_runner` exited 1 in a clean checkout of main (/usr/bin/python3: No module named relay_no_such_runner).",
				"version: 1",
				"test: []",
				"lint: []",
				"build: []",
				"",
			].join("\n"),
		);
		lines.length = 0;

		const prepared = await prepare();

		// Both are tried at the start of the run, without the file being edited.
		expect(prepared.steps.map((step) => step.command)).toEqual([UNITTEST, "python3 -m relay_no_such_runner"]);
		// The one whose runner is here now runs (its tests fail on main, so it is the check, D-121).
		expect(gateCommands(prepared.blueprint)).toEqual([UNITTEST]);
		expect(blueprintText()).not.toContain("# Left out of test: `python3 -m unittest`");
		// The one whose runner is still missing waits for it, and the next run tries it first again.
		expect(prepared.notYetVerified).toEqual([
			expect.objectContaining({
				field: "test",
				command: "python3 -m relay_no_such_runner",
				missing: expect.objectContaining({ tool: "relay_no_such_runner" }),
			}),
		]);
		expect(lines).toContain(
			"test `python3 -m relay_no_such_runner` waits for relay_no_such_runner, which isn't installed here: the next `relay queue run` tries it first",
		);
		expect(lines.some((line) => line.startsWith("left out of test"))).toBe(false);
		// The file no longer tells the person to edit it for that one: it says it waits for its tool.
		expect(blueprintText()).toContain(
			"# Not yet verified: test `python3 -m relay_no_such_runner`: relay_no_such_runner isn't installed here (pip install relay_no_such_runner installs it). The next relay queue run tries it first",
		);
		expect(blueprintText()).not.toContain("# Left out of test");
	});

	it("still refuses a test command that cannot run at all, and says how it failed", async () => {
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), "version: 1\ntest:\n  - relay-no-such-test-runner\n");
		// A record, so the hand-written command is tried before it can be a check, as an edit since setup is.
		mkdirSync(queueDir, { recursive: true });
		writeFileSync(
			join(queueDir, "setup.json"),
			JSON.stringify({
				updatedAt: "2026-11-20T00:00:00.000Z",
				verified: [],
				notYetVerified: [],
				unverified: [],
				steps: [],
			}),
		);

		const prepared = await prepare();

		expect(prepared.steps.map((step) => [step.command, step.exitCode])).toEqual([["relay-no-such-test-runner", 127]]);
		expect(gateCommands(prepared.blueprint)).toEqual([]);
		expect(prepared.failingOnBase).toEqual([]);
		// Spec §2 rule 8 (25 Nov 2026): a command the shell cannot find is a tool that is not here, said as missing, and
		// it waits for it: the next run tries it first.
		expect(noGatesMessage(prepared)).toBe(
			".relay/blueprint.yaml has no test, lint or build command verified on this machine yet, so no task could be verified. Not yet verified: test `relay-no-such-test-runner` (relay-no-such-test-runner isn't installed here). Install relay-no-such-test-runner and run `relay queue run` again, which tries it first.",
		);
	});

	describe("the proof", () => {
		let prepared: PreparedBlueprint;
		let store: QueueStore;

		beforeEach(async () => {
			prepared = await prepare();
			store = await QueueStore.init(queueDir, { repo: identity, baseBranch: "main" });
		});

		const run = (runner: TaskRunner) => {
			const commands: QueueCommands = {
				initialize: prepared.blueprint.initialize,
				maintenance: prepared.blueprint.maintenance,
				gates: gateCommands(prepared.blueprint),
				tests: prepared.blueprint.test,
				...(prepared.failingOnBase && prepared.failingOnBase.length > 0
					? { failingOnBase: { base: "main", commands: prepared.failingOnBase } }
					: {}),
			};
			return runSupervisor({
				repo,
				store,
				runner,
				commands,
				worktreesDir: join(root, "worktrees"),
				log: (line) => lines.push(line),
			});
		};

		it("proves the task that fixes the failing test: it passes after the change", async () => {
			const { task } = await store.addTask({
				title: "Fix the add function in calc.py so the test passes",
				brief: "fix the add function in calc.py so the test passes",
			});
			const runner = new ScriptedRunner(({ cwd }) => {
				writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a + b\n");
				return {};
			});

			const summary = await run(runner);

			expect(summary).toMatchObject({ verified: 1, parked: 0 });
			// The agent was held to the command.
			expect(runner.requests[0]?.gates).toEqual([UNITTEST]);
			const [saved] = (await store.read()).tasks;
			expect(saved?.history.at(-1)?.gates?.map((gate) => [gate.command, gate.exitCode])).toEqual([[UNITTEST, 0]]);
			const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
			expect(report).toContain(
				"`python3 -m unittest` (test) was already failing on main before any task, when setup tried it: exit 1. No other test, lint or build command passes on this machine, so it was the check of every task: a task is verified only when it passes after its change, and one that leaves it failing is not.",
			);
		});

		it("does not prove a task that leaves the test failing, and says it was failing on main already", async () => {
			const { task } = await store.addTask({ title: "Add a README", brief: "Add a README" });
			const runner = new ScriptedRunner(({ cwd }) => {
				writeFileSync(join(cwd, "README.md"), "# calc\n");
				return {};
			});

			const summary = await run(runner);

			expect(summary).toMatchObject({ verified: 0, parked: 1 });
			const [saved] = (await store.read()).tasks;
			expect(saved?.status).toBe("parked");
			expect(saved?.history.map((entry) => [entry.outcome, entry.failingCommand])).toEqual([
				["gate_failed", UNITTEST],
				["gate_failed", UNITTEST],
			]);
			expect(saved?.parkedReason).toMatch(
				/^Check `python3 -m unittest` exited 1 in a clean checkout of commit [0-9a-f]+: its tests were already failing on main before this task, and they still fail after its change\. \(second try\)$/u,
			);
			// The retry is told the same, so the agent knows the tests are its to make pass.
			expect(runner.requests[1]?.retry?.failure).toContain(
				"its tests were already failing on main before this task",
			);
			expect(task.id).toBe(saved?.id);
		});
	});
});
