/**
 * D-83: Relay sets itself up, the first plan, and Home direction A in the Relay window.
 *
 * - Commands as people typed them: each JUnit wrapper Relay's detection puts around a test command is taken off, and
 *   nothing else is.
 * - The memory: the person's answers in the project's instructions file, in a block of Relay's own that is replaced,
 *   never duplicated, and never touches what the person wrote.
 * - Setup: a fresh project is a folder saved with git whose first version holds the memory; a repository already here
 *   gets the memory uncommitted; a plain folder is refused with what to do; the spending limit is the first run's; the
 *   checks are the panel's own setup job.
 * - The plan: the queue's own plan job on the person's words (a stand-in runs it, so no model is asked), its tasks with
 *   a time only where this computer has finished enough tasks of that size, and a project with no check cannot start.
 * - The self record's window parts (waiting, done, settings) only while the window is on.
 * - The screens by keyboard and mouse: setup, the plan, Start (two clicks on Free), and Home's four groups, each line
 *   opening to say where it came from.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProject, proposeBlueprint, type QueueStore, type TaskSize } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addPlannedTasks } from "../src/cli/queue-command.js";
import { readOrgPolicy } from "../src/core/queue/policy.js";
import { ABOUT_YOU_SOURCES, changeAboutYou, readAboutYou, writeAboutYou } from "../src/core/self/about-you.js";
import { MEMORY_END, MEMORY_START, writeMemory } from "../src/core/self/memory-file.js";
import { typedCommand, typedCommandsIn, withoutRelayWrappers } from "../src/core/self/typed-command.js";
import type { SelfRecord, WindowPlanView, WindowSetupView } from "../src/panel/api-types.js";
import { CliJobs, type RelayCommandRunner } from "../src/panel/cli-jobs.js";
import { openRepositoryQueue } from "../src/panel/repos.js";
import { get } from "./panel-test-server.js";
import { openWindow, press } from "./window-headless.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

let root: string;
let open: WindowPanel | undefined;
const previousAgentDir = process.env.RELAY_CODING_AGENT_DIR;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-window-home-")));
	process.env.RELAY_CODING_AGENT_DIR = join(root, "agent");
});

afterEach(async () => {
	await open?.panel.close();
	open = undefined;
	if (previousAgentDir === undefined) delete process.env.RELAY_CODING_AGENT_DIR;
	else process.env.RELAY_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
});

describe("a command the way people typed it", () => {
	it("takes off each JUnit wrapper Relay's detection adds, and nothing else", async () => {
		const wrapped = async (files: Record<string, string>) => {
			const dir = mkdtempSync(join(root, "detect-"));
			for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
			return proposeBlueprint(await detectProject(dir)).test[0] ?? "";
		};
		const nodeTest = await wrapped({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
		expect(nodeTest).toMatch(/^mkdir -p \.relay\/junit && NODE_OPTIONS=".*" npm run test$/u);
		expect(typedCommand(nodeTest)).toBe("npm run test");

		const vitest = await wrapped({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
		expect(vitest).toContain("--outputFile.junit=");
		expect(typedCommand(vitest)).toBe("npm run test");

		const pnpm = await wrapped({
			"package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
			"pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
		});
		expect(typedCommand(pnpm)).toBe("pnpm run test");

		const pytest = await wrapped({ "pyproject.toml": "[tool.pytest.ini_options]\naddopts = '-q'\n" });
		expect(pytest).toContain("--junitxml=");
		expect(typedCommand(pytest)).toBe(pytest.replace(/ --junitxml=\S+$/u, ""));

		for (const plain of [
			"npm test",
			"make check",
			"mkdir -p build && make",
			'NODE_OPTIONS="--max-old-space-size=4096" npm test',
		]) {
			expect(typedCommand(plain)).toBe(plain);
		}
		expect(typedCommandsIn(`Tests run with \`${nodeTest}\`, then \`npm run lint\``)).toBe(
			"Tests run with `npm run test`, then `npm run lint`",
		);
		// Setup's own lines carry the command bare, among other words.
		expect(withoutRelayWrappers(`✓ test ${nodeTest} 1 passed, 0 failed 0.3 s`)).toBe(
			"✓ test npm run test 1 passed, 0 failed 0.3 s",
		);
		expect(withoutRelayWrappers(`test ${pytest} passed`)).toBe(`test ${typedCommand(pytest)} passed`);
	});
});

describe("the memory", () => {
	it("writes the answers into the instructions file in a block of its own, replaced and never doubled", async () => {
		const repo = join(root, "app");
		mkdirSync(repo);
		let record = changeAboutYou(
			{ version: 1 },
			{ goal: "learn", idea: "A quiz for my class." },
			{ source: "x", now: 1 },
		);
		const created = await writeMemory(repo, record, Date.UTC(2026, 9, 23));
		expect(created).toMatchObject({ name: "AGENTS.md", created: true });
		const first = readFileSync(join(repo, "AGENTS.md"), "utf8");
		expect(first).toMatch(/^# A quiz for your class\n/u);
		expect(first).toContain("- In the person's own words: A quiz for my class.");
		expect(first).toContain("- What they want to do: Learn to build (show me how, one step at a time)");

		writeFileSync(
			join(repo, "AGENTS.md"),
			`Mine, before.\n\n${first.slice(first.indexOf(MEMORY_START))}\nMine, after.\n`,
		);
		record = changeAboutYou(record, { idea: "A quiz app for my school." }, { source: "x", now: 2 });
		await writeMemory(repo, record, 2);
		const second = readFileSync(join(repo, "AGENTS.md"), "utf8");
		expect(second.split(MEMORY_START)).toHaveLength(2);
		expect(second).toContain("Mine, before.");
		expect(second).toContain("Mine, after.");
		expect(second).toContain("A quiz app for my school.");
		expect(second).not.toContain("A quiz for my class.");
		expect(second.indexOf(MEMORY_END)).toBeGreaterThan(second.indexOf(MEMORY_START));

		const claude = join(root, "claude-only");
		mkdirSync(claude);
		writeFileSync(join(claude, "CLAUDE.md"), "# Rules\n");
		expect((await writeMemory(claude, record, 3)).name).toBe("CLAUDE.md");
		expect(existsSync(join(claude, "AGENTS.md"))).toBe(false);
	});
});

describe("Relay sets itself up", () => {
	it("makes a fresh project a folder saved with git, with the memory in its first version and the first run's limit", async () => {
		const projects = join(root, "Relay");
		open = await startWindowPanel(root, {
			overrides: { window: { enabled: true, cwd: root, projectsDir: projects } },
		});
		await answer(open, {
			goal: "build",
			idea: "A booking page for my yoga classes. Students pick a time.",
			have: "fresh",
		});

		const before = await getJson<WindowSetupView>(open, "/api/window/setup");
		expect(before.phase).toBe("ready");
		expect(before.lines.map((line) => line.title)).toEqual([
			"A home for it",
			"Every version saved",
			"A memory",
			"Checks",
			"A spending limit",
		]);
		expect(JSON.stringify(before)).not.toMatch(/skills|apps/iu);
		expect(before.lines.find((line) => line.id === "limit")?.detail).toBe(
			"at most $25 a task, $100 a day, and you see what each step cost",
		);

		await post(open, "/api/window/setup", {});
		const view = await settled(open);
		expect(view.phase).toBe("done");
		const path = join(projects, "a-booking-page-for-your-yoga-classes");
		expect(view.path).toBe(path);
		expect(git(path, "log", "--format=%s")).toBe("Start A booking page for your yoga classes");
		expect(git(path, "show", "--name-only", "--format=", "HEAD")).toBe("AGENTS.md");
		expect(readFileSync(join(path, "AGENTS.md"), "utf8")).toContain("A booking page for my yoga classes.");
		expect(
			view.lines.map((line) => `${line.id} ${line.state}`),
			JSON.stringify(view.lines),
		).toEqual(["home done", "versions done", "memory done", "checks failed", "limit done"]);
		// Nothing to test in an empty project: said, not hidden.
		expect(view.lines.find((line) => line.id === "checks")?.detail).toMatch(/^none yet/u);
		expect(await readOrgPolicy(open.agentDir)).toMatchObject({ maxUsdPerTask: 25, maxUsdPerDay: 100 });
		expect((await readAboutYou(open.agentDir)).project).toMatchObject({ path, source: ABOUT_YOU_SOURCES.setup });
		expect(view.queueKey).toBeDefined();

		// No check to hold a change to, so the plan cannot start by itself.
		const plan = await getJson<WindowPlanView>(
			open,
			`/api/window/plan?key=${encodeURIComponent(view.queueKey ?? "")}`,
		);
		expect(plan.cannotRun).toMatch(/has none yet/u);
		expect(plan.attached).toBe(true);
	});

	it("leaves a repository already here uncommitted, checks it with its own tests, and refuses a plain folder", async () => {
		const repo = gitRepo(join(root, "notes"), {
			"package.json": JSON.stringify({ name: "notes", scripts: { test: "node --test" } }),
			"notes.test.mjs": "import test from 'node:test';\ntest('works', () => {});\n",
		});
		open = await startWindowPanel(root, { cwd: repo });
		await answer(open, { goal: "improve", idea: "Add search to my notes app.", have: "folder", folder: repo });
		await post(open, "/api/window/setup", {});
		const view = await settled(open);
		expect(view.phase).toBe("done");
		expect(git(repo, "status", "--porcelain")).toContain("AGENTS.md");
		expect(git(repo, "log", "--format=%s")).toBe("base");
		const checks = view.lines.find((line) => line.id === "checks");
		expect(checks?.detail).toBe("every change is checked with npm run test before it counts");
		expect(view.lines.find((line) => line.id === "memory")?.detail).toContain("doesn't save it as a version");

		// A later `relay` goes on from the project the first run set up.
		await open.panel.close();
		open = await startWindowPanel(root, { cwd: repo });
		const later = await getJson<WindowSetupView>(open, "/api/window/setup");
		expect(later).toMatchObject({ phase: "done", path: repo, queueKey: view.queueKey });

		await open.panel.close();
		const plain = join(root, "plain");
		mkdirSync(plain);
		open = await startWindowPanel(join(root, "second"), { cwd: plain });
		await answer(open, { goal: "improve", idea: "Tidy my folder.", have: "folder", folder: plain });
		await post(open, "/api/window/setup", {});
		const refused = await settled(open);
		expect(refused.phase).toBe("failed");
		expect(refused.message).toMatch(/isn't saved with git yet.*Start fresh instead/u);
	});

	it("copies a GitHub repository with the panel's own clone job", async () => {
		const asked: string[][] = [];
		const runner: RelayCommandRunner = async (args) => {
			asked.push([...args]);
			gitRepo(join(root, "agent", "repos", "maya", "yoga"), { "README.md": "# yoga\n" });
			return 0;
		};
		open = await startWindowPanel(root, { overrides: { cliJobs: new CliJobs(runner) } });
		await answer(open, { goal: "improve", idea: "Make my yoga site faster.", have: "github", github: "maya/yoga" });
		await post(open, "/api/window/setup", {});
		const view = await settled(open);
		expect(view.phase).toBe("done");
		expect(asked).toEqual([["init", "--repo=maya/yoga", "--yes"]]);
		expect(view.path).toBe(join(root, "agent", "repos", "maya", "yoga"));
	});
});

describe("the first plan", () => {
	it("is the queue's plan job on the person's words, with times only this computer can back", async () => {
		const repo = gitRepo(join(root, "notes"), {
			"package.json": JSON.stringify({ name: "notes", scripts: { test: "node --test" } }),
			"notes.test.mjs": "import test from 'node:test';\ntest('works', () => {});\n",
		});
		const home = join(root, "supervisor");
		const planned: string[] = [];
		const runner: RelayCommandRunner = async (args, cwd) => {
			if (args[0] !== "queue" || args[1] !== "plan") return 1;
			planned.push(await readFile(args[3] ?? "", "utf8"));
			const { store, dir } = await openRepositoryQueue(home, cwd);
			await addPlannedTasks({
				store,
				dir,
				request: "words",
				decider: "test/planner",
				costUsd: 0,
				calls: 1,
				tasks: [
					plannedTask("a", "A page that shows your classes", "S"),
					plannedTask("b", "Students book a spot", "M"),
				],
			});
			return 0;
		};
		open = await startWindowPanel(root, { home, cwd: repo, overrides: { cliJobs: new CliJobs(runner) } });
		const { store } = await openRepositoryQueue(home, repo);
		// Three small tasks this computer finished, so a small step has a time; no medium ones, so that one has words.
		await finishedTasks(store, "S", [10, 15, 20]);
		await answer(open, { goal: "build", idea: "A booking page for my yoga classes.", have: "folder", folder: repo });
		await post(open, "/api/window/setup", {});
		const setup = await settled(open);
		const key = setup.queueKey ?? "";

		const page = await openWindow({ port: open.port, cookie: open.cookie, route: "plan" });
		try {
			await page.until((text) => text.includes("Here's my plan for the first version."), 10_000);
			expect(planned).toEqual(["A booking page for my yoga classes.\n"]);
			expect(page.text()).toContain("A page that shows your classes");
			expect(page.text()).toContain("about 15 min");
			expect(page.text()).toContain("a medium step");
			expect(page.text()).toContain("I'll check every step with npm run test before it counts.");
			const plan = await getJson<WindowPlanView>(open, `/api/window/plan?key=${encodeURIComponent(key)}`);
			expect(plan.tasks.map((task) => task.timeSource)[0]).toBe(
				"the middle of the 3 tasks this size Relay finished on this computer",
			);
			expect(plan.cannotRun).toBeUndefined();

			// Change the plan takes its tasks back out and goes back to the idea.
			page.button("Change the plan").click();
			await page.until(() => page.route() === "idea?from=plan");
			const left = (await store.read()).tasks.filter(
				(task) => task.planId !== undefined && task.status !== "removed",
			);
			expect(left).toEqual([]);
		} finally {
			page.close();
		}
	});
});

describe("the first plan for someone who codes every day", () => {
	it("offers the repository's first-task suggestions, and starts one on a second click on Free", async () => {
		const repo = gitRepo(join(root, "notes"), {
			"package.json": JSON.stringify({ name: "notes", scripts: { test: "node --test" } }),
			"notes.test.mjs": "import test from 'node:test';\ntest('works', () => {});\n",
			"find.mjs": "// TODO: find notes by tag as well\nexport const find = () => [];\n",
		});
		const started: string[] = [];
		open = await startWindowPanel(root, {
			cwd: repo,
			overrides: {
				startRun: async (input) => {
					started.push(input.repoPath);
					return { pid: 4242, logFile: join(root, "run.log") };
				},
			},
		});
		await answer(open, { goal: "daily", idea: "Help me keep my notes app tidy.", have: "folder", folder: repo });
		await post(open, "/api/window/setup", {});
		await settled(open);
		const page = await openWindow({ port: open.port, cookie: open.cookie, route: "plan" });
		try {
			await page.until((text) => text.includes("Here's what I'd do first in notes."), 10_000);
			expect(page.text()).toContain("Resolve the TODO in find.mjs");
			expect(page.text()).toContain("Tests run with npm run test");
			expect(page.text()).not.toContain(".relay/junit");
			page.button(/^Do it/u).click();
			await page.until((text) => text.includes("On Free, Relay works on this while it's open in your terminal."));
			expect(started).toEqual([]);
			page.button("Start it").click();
			await page.until(() => started.length === 1);
			expect(started).toEqual([repo]);
		} finally {
			page.close();
		}
	});
});

describe("the self record's window parts", () => {
	it("are only there while the window is on", async () => {
		const repo = gitRepo(join(root, "notes"), { "README.md": "# notes\n" });
		const home = join(root, "supervisor");
		const { store } = await openRepositoryQueue(home, repo);
		await store.addTask({ title: "Waiting task", brief: "b" });
		await finishedTasks(store, "S", [5]);
		open = await startWindowPanel(root, { home, enabled: false });
		const off = await getJson<SelfRecord>(open, `/api/self?path=${encodeURIComponent(repo)}`);
		expect(off.waiting).toBeUndefined();
		expect(off.done).toBeUndefined();
		expect(off.settings).toBeUndefined();
		await open.panel.close();

		open = await startWindowPanel(root, { home });
		const on = await getJson<SelfRecord>(open, `/api/self?path=${encodeURIComponent(repo)}`);
		expect(on.waiting?.map((line) => line.task.title)).toEqual(["Waiting task"]);
		expect(on.waiting?.[0]?.source).toContain("queue.json");
		expect(on.done?.map((line) => line.task.title)).toEqual(["Finished S 1"]);
		expect(on.unread).toContainEqual(
			expect.objectContaining({ parts: ["settings"], why: "No default model is set yet." }),
		);
	});
});

describe("Home, the checklist", () => {
	it("shows the four groups from the self record, each line opening to where it came from", async () => {
		const repo = gitRepo(join(root, "notes"), {
			"package.json": JSON.stringify({ name: "notes", scripts: { test: "node --test" } }),
			"notes.test.mjs": "import test from 'node:test';\ntest('works', () => {});\n",
		});
		const home = join(root, "supervisor");
		const started: string[] = [];
		open = await startWindowPanel(root, {
			home,
			cwd: repo,
			overrides: {
				startRun: async (input) => {
					started.push(input.repoPath);
					return { pid: 4242, logFile: join(root, "run.log") };
				},
			},
		});
		await answer(open, {
			goal: "improve",
			idea: "Add search to my notes app.",
			have: "folder",
			folder: repo,
			name: "My notes",
		});
		await post(open, "/api/window/setup", {});
		await settled(open);
		const { store } = await openRepositoryQueue(home, repo);
		await store.addTask({ title: "Add notes search", brief: "Search notes by word." });
		await finishedTasks(store, "S", [12]);

		const page = await openWindow({ port: open.port, cookie: open.cookie });
		try {
			await page.until((text) => text.includes("My notes") && text.includes("Next"), 10_000);
			for (const group of ["Now", "Needs you", "Done", "Next"]) expect(page.text()).toContain(group);
			expect(page.text()).toContain("Nothing is being worked on right now.");
			expect(page.text()).toContain("Add notes search");
			expect(page.text()).toContain("Finished S 1");
			// The test command as people type it, never Relay's wrapper.
			expect(page.text()).toContain("npm run test");
			expect(page.text()).not.toContain(".relay/junit");
			expect(page.text()).toContain("at most $25 a task");

			// A line opens to where it came from, from the keyboard.
			const line = page.root.findAll((element) => element.getAttribute("data-line") === "done:task-finished-s-1")[0];
			const waiting = page.root.findAll((element) =>
				(element.getAttribute("data-line") ?? "").startsWith("next:"),
			)[0];
			expect(waiting).toBeDefined();
			if (waiting) press(waiting, "Enter");
			await page.idle();
			expect(page.text()).toContain("queue.json");
			expect(line === undefined || line.getAttribute("aria-expanded") === "false").toBe(true);

			// Start on Free says what it means first, then starts on the second click.
			const start = page.button("Start");
			start.click();
			expect(page.text()).toContain("On Free, Relay works on this while it's open in your terminal.");
			expect(started).toEqual([]);
			page.button("Start it").click();
			await page.idle();
			await page.until(() => started.length === 1);
			expect(started).toEqual([repo]);
		} finally {
			page.close();
		}
	});
});

function plannedTask(key: string, title: string, size: TaskSize) {
	return {
		key,
		title,
		brief: title,
		files: [],
		doneCriteria: [`${title} works`],
		profile: {
			size,
			risk: "low" as const,
			kind: "code" as const,
			crossFile: false,
			singleLanguage: true,
			testsExist: true,
		},
		suggestedTier: "fast" as const,
	};
}

/** Verified tasks of one size that took these many minutes, as this computer's history. */
async function finishedTasks(store: QueueStore, size: TaskSize, minutes: number[]): Promise<void> {
	let index = 0;
	for (const took of minutes) {
		index++;
		const { task } = await store.addTask({
			title: `Finished ${size} ${index}`,
			brief: "done",
			profile: { size, risk: "low", kind: "code", crossFile: false, singleLanguage: true, testsExist: true },
		});
		const now = Date.now();
		await store.update(task.id, (each) => {
			each.status = "verified";
			each.finishedAt = now;
			each.history = [{ attempt: 1, startedAt: now - took * 60_000, finishedAt: now, outcome: "verified" }];
		});
	}
}

async function answer(panel: WindowPanel, change: Record<string, string>): Promise<void> {
	const agentDir = panel.agentDir;
	let record = await readAboutYou(agentDir);
	record = changeAboutYou(record, change, { source: ABOUT_YOU_SOURCES.firstRun, now: Date.now() - 1000 });
	await writeAboutYou(agentDir, record);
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
	mkdirSync(path, { recursive: true });
	const run = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
	run("init", "-q", "-b", "main");
	run("config", "user.name", "Test");
	run("config", "user.email", "test@example.com");
	for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
	run("add", ...Object.keys(files));
	run("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return realpathSync(path);
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, stdio: "pipe" }).toString("utf8").trim();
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
