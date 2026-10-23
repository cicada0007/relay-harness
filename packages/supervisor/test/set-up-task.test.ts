/**
 * D-84: a new project's first step, the set-up task.
 *
 * - Only the set-up task runs without the project's own checks, and only on a fresh project.
 * - Its own check: Relay's setup, run again on its commit, finds a test command that passes there.
 * - What setup found is the check of every task built on it.
 * - Failed twice, it is parked with one plain sentence, and the tasks built on it wait for it.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunEventLog } from "../src/events.js";
import {
	isEmptyProject,
	SET_UP_PARKED_REASON,
	type SetUpOptions,
	setUpChecksFor,
	setUpOutcome,
	withSetUpChecks,
} from "../src/set-up-task.js";
import type { SetupStep } from "../src/setup.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, Task, TaskRunner } from "../src/types.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

const NO_GATES: QueueCommands = { initialize: [], maintenance: [], gates: [] };
const FRESH: SetUpOptions = { fresh: true };

/** A project Relay's setup can read: a Makefile whose `test` target passes while `app.txt` is there. */
function setUpTheProject(cwd: string): void {
	writeFileSync(join(cwd, "Makefile"), "test:\n\ttest -f app.txt\n");
	writeFileSync(join(cwd, "app.txt"), "the first piece\n");
}

describe("a new project's set-up task (D-84)", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;
	let lines: string[];

	beforeEach(async () => {
		root = scratch("supervisor-set-up-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		// Nothing to build or test: a README, as a new repository has.
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
		lines = [];
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** `null` is a run with the switch off. */
	const run = (runner: TaskRunner, setUp: SetUpOptions | null = FRESH, commands = NO_GATES) =>
		runSupervisor({
			repo,
			store,
			runner,
			commands,
			worktreesDir,
			events: new RunEventLog(join(root, "run"), "r1"),
			log: (line) => lines.push(line),
			...(setUp ? { setUp } : {}),
		});

	const addPlan = async () => {
		const setUp = await store.addTask({ title: "Set up the project", brief: "Set it up.", setsUp: true });
		const page = await store.addTask({ title: "Add the page", brief: "Add page.txt.", dependsOn: setUp.task.id });
		const plain = await store.addTask({ title: "Starts from the base", brief: "Add other.txt." });
		return { setUp: setUp.task, page: page.task, plain: plain.task };
	};

	const events = () =>
		readFileSync(join(root, "run", "events.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);

	it("knows a project with nothing to build or test yet", async () => {
		expect(await isEmptyProject(repo, "main")).toBe(true);
		writeFileSync(join(repo, "AGENTS.md"), "# memory\n");
		writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
		git(repo, "add", "AGENTS.md", ".gitignore");
		git(repo, "commit", "-q", "-m", "memory");
		expect(await isEmptyProject(repo, "main")).toBe(true);
		// Code in the base, or a base git cannot read, is not a new project.
		expect(await isEmptyProject(repo, "no-such-branch")).toBe(false);
		writeFileSync(join(repo, "index.html"), "<h1>hi</h1>\n");
		git(repo, "add", "index.html");
		git(repo, "commit", "-q", "-m", "page");
		expect(await isEmptyProject(repo, "main")).toBe(false);
	});

	it("runs with no check only for the set-up task of a fresh project, then checks the tasks built on it with what setup found", async () => {
		const { setUp, page, plain } = await addPlan();
		const runner = new ScriptedRunner(({ cwd, task }) => {
			if (task.id === setUp.id) setUpTheProject(cwd);
			if (task.id === page.id) writeFileSync(join(cwd, "page.txt"), "the page\n");
			return {};
		});

		const summary = await run(runner);

		expect(summary).toMatchObject({ verified: 2, parked: 0, stopReason: "drained" });
		expect(lines[0]).toBe(
			`the project has nothing to check yet, so ${setUp.id} sets it up first: it is verified once Relay's setup finds a test command that passes on its commit, and the tasks built on it are checked with what setup finds there; 1 other task waits in the queue for a check`,
		);
		// The set-up task has no gate of its own to meet; the task after it is held to what setup found.
		expect(runner.requests.map((request) => [request.task.id, request.gates])).toEqual([
			[setUp.id, []],
			[page.id, ["make test"]],
		]);
		const tasks = (await store.read()).tasks;
		const saved = tasks.find((task) => task.id === setUp.id);
		expect(saved?.status).toBe("verified");
		// Its own check: Relay's setup ran again, on its commit, and kept what passed there.
		expect(saved?.setUpChecks).toEqual({
			commit: saved?.commit,
			initialize: [],
			maintenance: [],
			test: ["make test"],
			lint: [],
			build: [],
			junit: {},
		});
		expect(saved?.history[0]?.gates?.map((gate) => [gate.command, gate.exitCode, gate.test])).toEqual([
			["make test", 0, true],
		]);
		expect(lines).toContain(`${setUp.id} set the project up: the tasks built on it are checked with \`make test\``);
		expect(events().find((event) => event.type === "setup.found")).toMatchObject({
			taskId: setUp.id,
			test: ["make test"],
		});
		// The task built on it ran its check on its own commit, which has the project.
		const built = tasks.find((task) => task.id === page.id);
		expect(built?.status).toBe("verified");
		expect(built?.history[0]?.gates?.map((gate) => [gate.command, gate.exitCode])).toEqual([["make test", 0]]);
		expect(git(repo, "show", `${page.branch}:Makefile`)).toContain("test -f app.txt");
		// A task that starts from the empty base has no check, so it waits, as before.
		expect(tasks.find((task) => task.id === plain.id)).toMatchObject({ status: "queued", attempts: 0, history: [] });
		// Nothing was merged into the base.
		expect(git(repo, "ls-tree", "--name-only", "main")).toBe("README.md");
	});

	it("holds the task built on the set-up task to the tests setup found", async () => {
		const { setUp, page } = await addPlan();
		const runner = new ScriptedRunner(({ cwd, task }) => {
			if (task.id === setUp.id) setUpTheProject(cwd);
			if (task.id === page.id) {
				writeFileSync(join(cwd, "page.txt"), "the page\n");
				// Breaks what the set-up task's test checks.
				rmSync(join(cwd, "app.txt"), { force: true });
			}
			return {};
		});

		const summary = await run(runner);

		expect(summary).toMatchObject({ verified: 1, parked: 1, retried: 1 });
		const built = (await store.read()).tasks.find((task) => task.id === page.id);
		expect(built?.history.map((entry) => [entry.outcome, entry.failingCommand])).toEqual([
			["gate_failed", "make test"],
			["gate_failed", "make test"],
		]);
	});

	it("refuses the set-up task with no check when the project is not fresh, or the switch is off", async () => {
		await addPlan();
		const runner = new ScriptedRunner(() => ({}));

		await expect(run(runner, { fresh: false })).rejects.toThrow(
			"no test, lint or build command, so no task could be verified",
		);
		await expect(run(runner, null)).rejects.toThrow("no test, lint or build command, so no task could be verified");

		expect(runner.requests).toEqual([]);
		expect((await store.read()).tasks.map((task) => task.status)).toEqual(["queued", "queued", "queued"]);
	});

	it("is not verified while no test command passes on its commit, and is told what to add", async () => {
		await store.addTask({ title: "Set up the project", brief: "Set it up.", setsUp: true });
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			if (attempt === 1) {
				writeFileSync(join(cwd, "notes.md"), "no tests yet\n");
			} else {
				setUpTheProject(cwd);
			}
			return {};
		});

		const summary = await run(runner);

		expect(summary).toMatchObject({ verified: 1, retried: 1 });
		const retry = runner.requests[1]?.retry;
		expect(retry?.failure.split("\n", 1)[0]).toBe(
			"After this attempt the project has no test command that runs and passes, so Relay cannot check the work that comes after it.",
		);
		expect(retry?.failure).toContain("Relay's setup ran on commit");
		expect(retry?.failure).toContain('Add a "test" script to package.json');
	});

	it("is parked with one plain sentence after two tries, and the tasks built on it wait for it", async () => {
		const { setUp, page } = await addPlan();
		const runner = new ScriptedRunner(({ cwd }) => {
			// A test command that fails: setup finds it, and nothing passes.
			writeFileSync(join(cwd, "Makefile"), "test:\n\tfalse\n");
			return {};
		});

		const summary = await run(runner);

		expect(summary).toMatchObject({ verified: 0, parked: 1, retried: 1 });
		expect(runner.requests.map((request) => request.task.id)).toEqual([setUp.id, setUp.id]);
		const tasks = (await store.read()).tasks;
		const saved = tasks.find((task) => task.id === setUp.id);
		expect(saved?.status).toBe("parked");
		expect(saved?.parkedReason).toBe(`${SET_UP_PARKED_REASON} (second try)`);
		expect(saved?.history.map((entry) => [entry.outcome, entry.failingCommand])).toEqual([
			["gate_failed", "make test"],
			["gate_failed", "make test"],
		]);
		// Not parked behind it, and not moved onto the empty base: it waits for the set-up task.
		expect(tasks.find((task) => task.id === page.id)).toMatchObject({ status: "queued", dependsOn: setUp.id });
		expect(tasks.find((task) => task.id === page.id)?.passedOver).toBeUndefined();

		// The next run says so in plain words, and runs nothing.
		await expect(run(runner)).rejects.toThrow(
			`${SET_UP_PARKED_REASON}, so nothing after it can be checked yet. Send ${setUp.id} back with \`relay queue retry ${setUp.id}\` and run the queue again.`,
		);

		// Sent back by a person, it runs again, and the plan goes on from it.
		await store.retryTask(setUp.id);
		const fixed = new ScriptedRunner(({ cwd, task }) => {
			if (task.id === setUp.id) setUpTheProject(cwd);
			else writeFileSync(join(cwd, "page.txt"), "the page\n");
			return {};
		});
		const again = await run(fixed);
		expect(again).toMatchObject({ verified: 2 });
		expect(fixed.requests.map((request) => [request.task.id, request.gates])).toEqual([
			[setUp.id, []],
			[page.id, ["make test"]],
		]);
	});
});

describe("what the set-up task's check comes to (D-84)", () => {
	const step = (tests?: { tests: number; failed: number; skipped: number }): SetupStep => ({
		field: "test",
		command: "npm run test",
		outcome: "passed",
		exitCode: 0,
		durationMs: 300,
		...(tests ? { tests } : {}),
	});
	const kept = {
		initialize: ["npm install"],
		maintenance: [],
		test: ["npm run test"],
		lint: [],
		build: [],
		junit: {},
	};

	it("needs at least one test to pass when the command counted them", () => {
		const none = setUpOutcome({
			head: "abc",
			steps: [step({ tests: 0, failed: 0, skipped: 0 })],
			kept,
			detected: "Node",
		});
		expect(none.checks).toBeUndefined();
		expect(none.failure).toContain("The test command passed, but no test in it passed: it ran none.");

		const one = setUpOutcome({
			head: "abc",
			steps: [step({ tests: 1, failed: 0, skipped: 0 })],
			kept,
			detected: "Node",
		});
		expect(one.failure).toBeUndefined();
		expect(one.checks).toMatchObject({ commit: "abc", initialize: ["npm install"], test: ["npm run test"] });

		// A command that does not count its tests is taken at its word: it passed.
		expect(setUpOutcome({ head: "abc", steps: [step()], kept, detected: "Node" }).checks).toBeDefined();
	});

	it("adds what setup found to the queue's checks, each once", () => {
		const merged = withSetUpChecks(
			{ initialize: ["npm ci"], maintenance: [], gates: ["npm run lint"], tests: [] },
			{
				commit: "abc",
				initialize: ["npm ci", "npm install"],
				maintenance: [],
				test: ["npm run test"],
				lint: ["npm run lint"],
				build: [],
				junit: { "npm run test": ".relay/junit/test.xml" },
			},
		);
		expect(merged).toMatchObject({
			initialize: ["npm ci", "npm install"],
			gates: ["npm run lint", "npm run test"],
			tests: ["npm run test"],
			junit: { "npm run test": ".relay/junit/test.xml" },
		});
		const queue = {
			tasks: [
				{ id: "t1", setsUp: true, status: "verified", setUpChecks: { commit: "x", test: [] } },
				{ id: "t2", dependsOn: "t1" },
			] as unknown as Task[],
		};
		// A record that cannot be read gives no checks, so nothing is run on its word.
		expect(setUpChecksFor(queue, { id: "t2", dependsOn: "t1" })).toBeUndefined();
	});
});
