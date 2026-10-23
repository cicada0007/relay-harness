/**
 * D-84: a new project's first step sets it up so it can check itself.
 *
 * - The switch: RELAY_FRESH_SETUP, and unset, the Relay window's; off by default.
 * - The plan: on a project with nothing in it, Relay's set-up task comes first and the planned tasks build on it; a
 *   queue that has one already gets no second one; the planner is told; the agent is told its own check.
 * - The window: setup says the first step makes the checks, the plan shows the set-up step first and Start works, the
 *   tasks after it are checked with what it found, and when it fails twice Home has one plain line and Try again.
 *
 * Nothing asks a model: the plan job is a stand-in, and the queue's sessions are scripted.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	newRunId,
	type QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runDirFor,
	runSupervisor,
	type Task,
	type TaskRunner,
	writeRunReport,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addPlannedTasks } from "../src/cli/queue-command.js";
import { buildPlanRequest } from "../src/core/queue/decider.js";
import {
	FRESH_SETUP_ENV,
	freshSetupEnabled,
	planSetUp,
	runSetUp,
	SET_UP_PLAN_NOTE,
} from "../src/core/queue/fresh-setup.js";
import { buildAttemptPrompt } from "../src/core/queue/task-runner.js";
import { ABOUT_YOU_SOURCES, changeAboutYou, readAboutYou, writeAboutYou } from "../src/core/self/about-you.js";
import type { WindowPlanView, WindowSetupView } from "../src/panel/api-types.js";
import { CliJobs, type RelayCommandRunner } from "../src/panel/cli-jobs.js";
import { openRepositoryQueue } from "../src/panel/repos.js";
import { get } from "./panel-test-server.js";
import { openWindow, press, type StubInput } from "./window-headless.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

const SET_UP = "Set up the project so I can test every change";

let root: string;
let open: WindowPanel | undefined;
const previous = { agentDir: process.env.RELAY_CODING_AGENT_DIR, fresh: process.env[FRESH_SETUP_ENV] };

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fresh-setup-")));
	process.env.RELAY_CODING_AGENT_DIR = join(root, "agent");
	process.env[FRESH_SETUP_ENV] = "1";
});

afterEach(async () => {
	await open?.panel.close();
	open = undefined;
	for (const [key, value] of [
		["RELAY_CODING_AGENT_DIR", previous.agentDir],
		[FRESH_SETUP_ENV, previous.fresh],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

describe("the switch", () => {
	it("is RELAY_FRESH_SETUP, and unset follows the window's switch, which is off by default", () => {
		expect(freshSetupEnabled({})).toBe(false);
		expect(freshSetupEnabled({ RELAY_WINDOW: "1" })).toBe(true);
		expect(freshSetupEnabled({ RELAY_FRESH_SETUP: "1" })).toBe(true);
		expect(freshSetupEnabled({ RELAY_FRESH_SETUP: "0", RELAY_WINDOW: "1" })).toBe(false);
	});
});

describe("a new project's plan", () => {
	it("starts with Relay's set-up task, which the planned tasks build on, and only on a project with nothing in it", async () => {
		const repo = gitRepo(join(root, "yoga"), { "AGENTS.md": "# memory\n" });
		const home = join(root, "supervisor");
		const { store, dir } = await openRepositoryQueue(home, repo);

		expect(await planSetUp({ repo, queue: await store.read(), env: {} })).toBeUndefined();
		const setUp = await planSetUp({ repo, queue: await store.read(), env: { [FRESH_SETUP_ENV]: "1" } });
		expect(setUp).toEqual({ kind: "create" });

		const added = await addPlannedTasks({
			store,
			dir,
			request: "A booking page for my yoga classes.",
			decider: "test/planner",
			costUsd: 0,
			calls: 1,
			tasks: [plannedTask("a", "A page that shows your classes"), plannedTask("b", "Students book a spot", "a")],
			...(setUp ? { setUp } : {}),
		});
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => [task.id, task.title, task.dependsOn, task.setsUp])).toEqual([
			["t0001", SET_UP, undefined, true],
			["t0002", "A page that shows your classes", "t0001", undefined],
			["t0003", "Students book a spot", "t0002", undefined],
		]);
		expect(added.setUpId).toBe("t0001");
		expect(tasks[0]?.planId).toBe(added.planId);
		expect(tasks[0]?.brief).toContain('"test": "node --test"');
		expect(tasks[0]?.profile).toMatchObject({ size: "S", risk: "low" });

		// A second plan builds on the set-up task the queue has, rather than adding another.
		expect(await planSetUp({ repo, queue: await store.read(), env: { [FRESH_SETUP_ENV]: "1" } })).toEqual({
			kind: "builds",
			taskId: "t0001",
		});

		// A project with code in it gets no set-up task.
		const app = gitRepo(join(root, "app"), { "index.html": "<h1>hi</h1>\n" });
		const other = await openRepositoryQueue(home, app);
		expect(await planSetUp({ repo: app, queue: await other.store.read(), env: { [FRESH_SETUP_ENV]: "1" } })).toBe(
			undefined,
		);
		// The run is told whether the set-up task may run without a check.
		expect(await runSetUp({ repo, baseBranch: "main", gates: [], env: { [FRESH_SETUP_ENV]: "1" } })).toEqual({
			fresh: true,
		});
		expect(await runSetUp({ repo: app, baseBranch: "main", gates: [], env: { [FRESH_SETUP_ENV]: "1" } })).toEqual({
			fresh: false,
		});
		expect(await runSetUp({ repo, baseBranch: "main", gates: [], env: {} })).toBeUndefined();
	});

	it("tells the planner, and tells the set-up task's agent its own check", () => {
		const request = buildPlanRequest("A quiz for my class.", {
			files: ["AGENTS.md"],
			fileCount: 1,
			note: SET_UP_PLAN_NOTE,
		});
		expect(request).toContain("do not plan a task that sets the project up");
		expect(buildPlanRequest("A quiz.", { files: [], fileCount: 0 })).not.toContain("sets the project up");

		const task = {
			id: "t0001",
			slug: "set-up",
			title: SET_UP,
			brief: "Set it up.",
			source: { kind: "text" },
			priority: "normal",
			seq: 1,
			status: "running",
			attempts: 0,
			maxAttempts: 2,
			branch: "relay/set-up",
			budgets: { turns: 80 },
			history: [],
			createdAt: 1,
			updatedAt: 1,
			setsUp: true,
		} as Task;
		const prompt = buildAttemptPrompt(
			{ task, cwd: "/w", attempt: 1, gates: [], signal: new AbortController().signal },
			false,
		);
		expect(prompt).toContain("runs Relay's setup on that commit");
		expect(prompt).not.toContain("exits 0 in a clean checkout of that commit:\n\n");
		const plain = buildAttemptPrompt(
			{
				task: { ...task, setsUp: undefined },
				cwd: "/w",
				attempt: 1,
				gates: ["npm test"],
				signal: new AbortController().signal,
			},
			false,
		);
		expect(plain).toContain("- `npm test`");
		expect(plain).not.toContain("runs Relay's setup");
	});
});

describe("the window, for a new project", () => {
	/** Starts fresh with an idea, sets it up, and plans it with a stand-in planner, as `relay queue plan` adds a plan. */
	async function freshProject(
		started: string[],
	): Promise<{ path: string; key: string; store: QueueStore; dir: string }> {
		const home = join(root, "supervisor");
		const planner: RelayCommandRunner = async (args, cwd) => {
			if (args[0] !== "queue" || args[1] !== "plan") return 1;
			const { store, dir } = await openRepositoryQueue(home, cwd);
			const setUp = await planSetUp({ repo: cwd, queue: await store.read() });
			await addPlannedTasks({
				store,
				dir,
				request: "A booking page for my yoga classes.",
				decider: "test/planner",
				costUsd: 0,
				calls: 1,
				tasks: [plannedTask("a", "A page that shows your classes")],
				...(setUp ? { setUp } : {}),
			});
			return 0;
		};
		open = await startWindowPanel(root, {
			home,
			overrides: {
				window: { enabled: true, cwd: root, projectsDir: join(root, "Relay") },
				cliJobs: new CliJobs(planner),
				startRun: async (input) => {
					started.push(input.repoPath);
					return { pid: 4242, logFile: join(root, "run.log") };
				},
			},
		});
		await answer(open, { goal: "build", idea: "A booking page for my yoga classes.", have: "fresh" });
		await post(open, "/api/window/setup", {});
		const view = await settled(open);
		expect(view.phase).toBe("done");
		const path = view.path ?? "";
		// The queue's own commits in the project need a git name; this test machine's HOME has none.
		execFileSync("git", ["config", "user.name", "Test"], { cwd: path });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: path });
		execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: path });
		// The plan, as the window's plan job makes it with `relay queue plan`.
		expect(await planner(["queue", "plan"], path, () => {})).toBe(0);
		const { store, dir } = await openRepositoryQueue(home, path);
		return { path, key: view.queueKey ?? "", store, dir };
	}

	it("shows the set-up step first and starts it, and the step after it is checked with what it found", async () => {
		const started: string[] = [];
		const { path, key, store, dir } = await freshProject(started);
		const setup = await getJson<WindowSetupView>(open as WindowPanel, "/api/window/setup");
		expect(setup.lines.find((line) => line.id === "checks")).toMatchObject({
			state: "planned",
			detail:
				"the first step of the plan: Relay sets the project up so it can test every change, then checks each one",
		});

		const page = await openWindow({ port: open?.port ?? 0, cookie: open?.cookie ?? "", route: "plan" });
		try {
			await page.until((text) => text.includes("Here's my plan for the first version."), 10_000);
			const text = page.text();
			expect(text.indexOf(SET_UP)).toBeGreaterThan(-1);
			expect(text.indexOf(SET_UP)).toBeLessThan(text.indexOf("A page that shows your classes"));
			expect(text).toContain("Step 1 sets the project up so I can test every change");
			expect(text).toContain("After that, I check every step with the project's own tests before it counts.");
			expect(text).not.toContain("has none yet");
			const plan = await getJson<WindowPlanView>(
				open as WindowPanel,
				`/api/window/plan?key=${encodeURIComponent(key)}`,
			);
			expect(plan.cannotRun).toBeUndefined();
			expect(plan.tasks.map((task) => [task.title, task.setsUp === true])).toEqual([
				[SET_UP, true],
				["A page that shows your classes", false],
			]);
			expect(plan.setUp).toEqual({ id: "t0001", status: "queued" });

			// Anything typed under the plan builds on the set-up task too.
			const ask = page.root.findAll((element) => element.id === "ask")[0] as StubInput | undefined;
			expect(ask).toBeDefined();
			if (ask) {
				ask.value = "Show the teacher's photo";
				press(ask, "Enter");
			}
			await page.until((value) => value.includes("Added to the plan: Show the teacher's photo"));
			expect((await store.read()).tasks.find((task) => task.title === "Show the teacher's photo")?.dependsOn).toBe(
				"t0001",
			);

			// Start works: on Free, a second click starts the run.
			const start = page.button("Start");
			expect(start.disabled === true).toBe(false);
			start.click();
			await page.until((value) => value.includes("On Free, Relay works on this while it's open in your terminal."));
			page.button("Start it").click();
			await page.until(() => started.length === 1);
			expect(started).toEqual([path]);
		} finally {
			page.close();
		}

		// The run: the set-up task makes the project testable, and the step after it is held to that test.
		const runner = new ScriptedRunner(({ cwd, task }) => {
			if (task.setsUp) {
				writeFileSync(join(cwd, "Makefile"), "test:\n\ttest -f index.html\n");
				writeFileSync(join(cwd, "index.html"), "<h1>Yoga</h1>\n");
			} else {
				writeFileSync(join(cwd, `${task.slug}.txt`), "done\n");
			}
			return {};
		});
		const summary = await runQueue(store, dir, path, runner);
		expect(summary).toMatchObject({ verified: 3, parked: 0 });
		expect(runner.requests.map((request) => [request.task.id, request.gates])).toEqual([
			["t0001", []],
			["t0002", ["make test"]],
			["t0003", ["make test"]],
		]);
		const after = await getJson<WindowPlanView>(
			open as WindowPanel,
			`/api/window/plan?key=${encodeURIComponent(key)}`,
		);
		expect(after.checks).toEqual(["make test"]);
		expect(after.cannotRun).toBeUndefined();
	});

	it("when the set-up step fails twice, Home says so in one plain line with Try again", async () => {
		const started: string[] = [];
		const { path, store, dir } = await freshProject(started);
		// Its session writes nothing Relay's setup can test with, twice.
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, `notes-${attempt}.md`), "no tests\n");
			return {};
		});
		const summary = await runQueue(store, dir, path, runner);
		expect(summary).toMatchObject({ verified: 0, parked: 1 });
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => task.status)).toEqual(["parked", "queued"]);

		const page = await openWindow({ port: open?.port ?? 0, cookie: open?.cookie ?? "" });
		try {
			await page.until((text) => text.includes("I couldn't set the project up so I can test every change."), 10_000);
			const text = page.text();
			// One sentence, one action, never the raw failure.
			expect(text).not.toContain("After this attempt");
			expect(text).not.toContain("Decide what to do with");
			expect(text.split("I couldn't set the project up").length).toBe(2);
			const startButtons = page.root.findAll(
				(element) => element.tagName === "BUTTON" && element.textContent.trim() === "Start",
			);
			expect(startButtons).toEqual([]);

			page.button("Try again").click();
			await page.until((value) => value.includes("On Free, Relay works on this while it's open in your terminal."));
			expect(started).toEqual([]);
			page.button("Try it again").click();
			await page.until(() => started.length === 1);
			expect(started).toEqual([path]);
			expect((await store.read()).tasks[0]?.status).toBe("queued");
		} finally {
			page.close();
		}
	});
});

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

/** The queue's run as `relay queue run` makes it for a new project, then its report, which Home reads. */
async function runQueue(store: QueueStore, dir: string, repo: string, runner: TaskRunner) {
	const runId = newRunId(Date.now());
	const events = new RunEventLog(runDirFor(dir, runId), runId);
	const startedAt = Date.now();
	const setUp = await runSetUp({ repo, baseBranch: (await store.read()).baseBranch, gates: [] });
	const summary = await runSupervisor({
		repo,
		store,
		runner,
		commands: { initialize: [], maintenance: [], gates: [] },
		worktreesDir: join(dir, "worktrees"),
		events,
		...(setUp ? { setUp } : {}),
	});
	await events.append({ type: "run.finished", ...summary });
	await writeRunReport({ dir, runId, repo, repoName: "local/project", store, eventsFile: events.file, startedAt });
	return summary;
}

function plannedTask(key: string, title: string, dependsOn?: string) {
	return {
		key,
		title,
		brief: title,
		files: [],
		...(dependsOn ? { dependsOn } : {}),
		doneCriteria: [`${title} works`],
		profile: {
			size: "S" as const,
			risk: "low" as const,
			kind: "code" as const,
			crossFile: false,
			singleLanguage: true,
			testsExist: false,
		},
		suggestedTier: "fast" as const,
	};
}

async function answer(panel: WindowPanel, change: Record<string, string>): Promise<void> {
	let record = await readAboutYou(panel.agentDir);
	record = changeAboutYou(record, change, { source: ABOUT_YOU_SOURCES.firstRun, now: Date.now() - 1000 });
	await writeAboutYou(panel.agentDir, record);
}

async function settled(panel: WindowPanel): Promise<WindowSetupView> {
	const started = Date.now();
	for (;;) {
		const view = await getJson<WindowSetupView>(panel, "/api/window/setup");
		if (view.phase !== "working") return view;
		if (Date.now() - started > 20_000) throw new Error(`Setup did not finish: ${JSON.stringify(view)}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function gitRepo(path: string, files: Record<string, string>): string {
	execFileSync("git", ["init", "-q", "-b", "main", path], { stdio: "pipe" });
	const run = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
	run("config", "user.name", "Test");
	run("config", "user.email", "test@example.com");
	for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
	run("add", ...Object.keys(files));
	run("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return realpathSync(path);
}

async function getJson<T>(panel: WindowPanel, path: string): Promise<T> {
	const reply = await get(panel.port, panel.cookie, path);
	if (reply.status !== 200) throw new Error(`GET ${path} answered ${reply.status}: ${reply.text}`);
	return JSON.parse(reply.text) as T;
}

async function post(panel: WindowPanel, path: string, body: unknown): Promise<unknown> {
	const response = await fetch(`http://127.0.0.1:${panel.port}${path}`, {
		method: "POST",
		headers: { cookie: panel.cookie, origin: `http://127.0.0.1:${panel.port}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const text = await response.text();
	if (response.status !== 200) throw new Error(`POST ${path} answered ${response.status}: ${text}`);
	return JSON.parse(text);
}
