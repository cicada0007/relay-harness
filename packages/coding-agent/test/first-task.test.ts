/**
 * First run ends on a first task, in the chat (D-81, amended 24 Oct 2026): what is offered where (three suggestions in
 * a repository, the set-up task in an empty folder, one line elsewhere), how a number picks one, and the whole task in
 * the chat: the plan, Enter, the queue's real supervisor working it with a scripted agent, and the receipt with the
 * check that proved it. No model, no GitHub: the suggester and the agent are stand-ins, the queue and git are real.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FirstTaskSuggestions,
	QueueStore,
	queueDirFor,
	resolveRepoIdentity,
	runSupervisor,
	type Task,
	type TaskSuggestion,
} from "@relay/supervisor";
import { type Component, Container, type Focusable, setKeybindings } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import {
	FirstTaskController,
	type FirstTaskHost,
	FirstTaskKeysHint,
	formatFirstTaskOffer,
	formatFirstTaskPlan,
	formatFirstTaskReceipt,
	readFirstTaskPick,
	readFirstTasks,
	starterWords,
} from "../src/modes/interactive/first-task.js";
import { firstTaskPlaceholder } from "../src/modes/interactive/onboarding-canvas.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

let root: string;

beforeAll(() => initTheme("dark"));
beforeEach(() => {
	setKeybindings(new KeybindingsManager());
	root = mkdtempSync(join(tmpdir(), "relay-first-task-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A repository on `main` with code in it, one commit, and git's name set. */
function repoWithCode(name = "acme-api"): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "Test");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "README.md"), "acme\n");
	writeFileSync(join(dir, "index.js"), "export const answer = 1;\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "base");
	return dir;
}

function suggestion(id: string, title: string, brief = title): TaskSuggestion {
	return { id, kind: "todo", title, why: "a TODO note", files: [], score: 25, task: { title, brief } };
}

const THREE: TaskSuggestion[] = [
	suggestion("tests:npm test", "Fix the failing test in test/login.test.ts"),
	suggestion("issue:12", "Issue #12: dates show in UTC on the invoices page"),
	suggestion("todo:src/billing/round.ts", "The TODO in src/billing/round.ts"),
];

const suggest = (suggestions: TaskSuggestion[]) => async (): Promise<FirstTaskSuggestions> => ({
	suggestions,
	excluded: [],
	notes: [],
});

describe("what first run offers", () => {
	it("offers three suggestions in a repository, in the founder's words", async () => {
		const repo = repoWithCode();
		const found = await readFirstTasks(repo, { supervisorHome: join(root, "home"), suggest: suggest(THREE) });
		expect(found.kind).toBe("suggestions");
		expect(formatFirstTaskOffer(found)).toEqual([
			"● Try a small task first   ~6 min · proven by your tests, like every task",
			"Relay read acme-api and found three good starters:",
			"1. Fix the failing test in test/login.test.ts   ~6 min",
			"   a TODO note",
			"2. Issue #12: dates show in UTC on the invoices page   ~6 min",
			"   a TODO note",
			"3. The TODO in src/billing/round.ts   ~6 min",
			"   a TODO note",
			'Or type your own. Picking one shows what "done" means and what it will use, before anything runs.',
			"› describe a task, or type 1–3 to pick one · @ to mention a file",
		]);
	});

	it("O09: after first run, the stepper's last stage, % estimates for each agent connected, and the usage hint", async () => {
		const repo = repoWithCode();
		const found = await readFirstTasks(repo, { supervisorHome: join(root, "home"), suggest: suggest(THREE) });
		const lines = formatFirstTaskOffer(found, {
			agents: ["claude", "codex"],
			setupMs: 130_000,
			planUsageShown: true,
		});
		expect(lines[0]).toBe("✓ Sign in   ✓ Connect agents   ✓ Pick a repo   ● First task   Setup done in 2m 10s");
		expect(lines[1]).toBe(
			"● Try a small task first   ~6 min · ~3% of your Claude 5-hour window · proven by your tests, like every task",
		);
		expect(lines).toContain("1. Fix the failing test in test/login.test.ts   ~6 min · claude ~3% · codex ~2% of 5h");
		expect(lines.at(-1)).toBe("new: your plan usage lives here from now on ↘");
		const codexOnly = formatFirstTaskOffer(found, { agents: ["codex"] });
		expect(codexOnly[0]).toContain("~2% of your ChatGPT 5-hour window");
	});

	it("says so in one line when there is nothing to suggest, or the suggester takes too long", async () => {
		const repo = repoWithCode();
		const none = await readFirstTasks(repo, { supervisorHome: join(root, "home"), suggest: suggest([]) });
		expect(none.kind).toBe("nothing");
		expect(formatFirstTaskOffer(none)[0]).toMatch(/Type what you want me to do\.$/u);
		const slow = await readFirstTasks(repo, {
			supervisorHome: join(root, "home"),
			suggest: () => new Promise(() => {}),
			timeoutMs: 20,
		});
		expect(slow).toEqual({
			kind: "nothing",
			line: "I couldn't find a first task in acme-api. Type what you want me to do.",
		});
	});

	it("offers D-84's set-up task in an empty folder, and in a repository with nothing to build or test", async () => {
		const empty = join(root, "idea");
		mkdirSync(empty);
		const fresh = await readFirstTasks(empty, { supervisorHome: join(root, "home") });
		expect(fresh).toMatchObject({ kind: "set-up", git: "none" });
		expect(formatFirstTaskOffer(fresh)).toEqual([
			"● Try a small task first   ~10 min · proven by your tests, like every task",
			"This folder is empty. I can start a project in it:",
			"1. Set up the project so I can test every change   ~10 min",
			'Or type what you want to build. Picking it shows what "done" means and what it will use, before anything runs.',
			"› describe a task, or type 1 to pick one · @ to mention a file",
		]);

		const readmeOnly = join(root, "new-repo");
		mkdirSync(readmeOnly);
		git(readmeOnly, "init", "-q", "-b", "main");
		git(readmeOnly, "config", "user.email", "test@example.com");
		git(readmeOnly, "config", "user.name", "Test");
		writeFileSync(join(readmeOnly, "README.md"), "an idea\n");
		git(readmeOnly, "add", ".");
		git(readmeOnly, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "start");
		expect(await readFirstTasks(readmeOnly, { supervisorHome: join(root, "home") })).toMatchObject({
			kind: "set-up",
			git: "ready",
		});
	});

	it("says what it can't do in a folder that is not saved with git and has files", async () => {
		const plain = join(root, "plain");
		mkdirSync(plain);
		writeFileSync(join(plain, "notes.txt"), "hi\n");
		const found = await readFirstTasks(plain, { supervisorHome: join(root, "home") });
		expect(found).toEqual({
			kind: "nothing",
			line: "This folder isn't saved with git, so I can't run a task in it yet. Type what you want, or start relay in a project folder.",
		});
	});

	it("takes a number as a pick and anything else as the person's own words", async () => {
		const repo = repoWithCode();
		const found = await readFirstTasks(repo, { supervisorHome: join(root, "home"), suggest: suggest(THREE) });
		expect(readFirstTaskPick("2", found)).toBe(2);
		expect(readFirstTaskPick(" 3 ", found)).toBe(3);
		expect(readFirstTaskPick("4", found)).toBeUndefined();
		expect(readFirstTaskPick("fix the login page", found)).toBeUndefined();
		expect(readFirstTaskPick("1", { kind: "nothing", line: "" })).toBeUndefined();
	});
});

describe("a starter's words (O09)", () => {
	it("names a file's one TODO where it is and quotes it; other starters keep the suggester's words", () => {
		const base = {
			id: "todo:src/api/export.ts",
			files: ["src/api/export.ts"],
			score: 20,
			task: { title: "t", brief: "b" },
		};
		expect(
			starterWords({
				...base,
				kind: "todo",
				title: "Resolve the TODO in src/api/export.ts",
				why: "1 TODO note in a 120-line file",
				note: { line: 88, marker: "TODO", text: "stream rows instead of buffering the whole file" },
			}),
		).toEqual({
			title: "Finish the TODO in src/api/export.ts:88",
			why: '"TODO: stream rows instead of buffering the whole file"',
		});
		const many = {
			...base,
			kind: "todo" as const,
			title: "Resolve the 2 TODO notes in src/a.ts",
			why: "2 TODO notes in a 9-line file",
		};
		expect(starterWords(many)).toEqual({ title: many.title, why: many.why });
	});
});

describe("the plan and the receipt", () => {
	it("says the task, the proof and the cap before anything runs", () => {
		expect(
			formatFirstTaskPlan({
				title: "Fix the failing test",
				checks: ["npm test", "npm run lint"],
				setUp: false,
				name: "acme/api",
				perTaskUsd: 25,
			}),
		).toEqual([
			["Here's the plan."],
			[
				"Task      Fix the failing test",
				"Proof     your own checks must pass: npm test, npm run lint",
				"At most   $25 a task · it works while this terminal is open",
			],
			["[Enter] start   [Esc] not now"],
		]);
		expect(
			formatFirstTaskPlan({ title: "T", checks: [], setUp: false, name: "acme/api", perTaskUsd: undefined })[1],
		).toEqual([
			"Task      T",
			"Proof     I find how api is tested first, then the change must pass those checks",
			"At most   up to 25% of a 5-hour window, then it pauses · it works while this terminal is open",
		]);
	});

	it("ends on what changed, the proof, the cost and what was not done", () => {
		const base = {
			id: "t0001",
			slug: "fix",
			title: "Fix the failing login test",
			brief: "",
			source: { kind: "text" },
			priority: "normal",
			seq: 1,
			attempts: 1,
			maxAttempts: 3,
			branch: "relay/fix-the-failing-login-test",
			budgets: { turns: 80 },
			createdAt: 0,
			updatedAt: 370_000,
			startedAt: 0,
			finishedAt: 370_000,
		} as unknown as Task;
		const verified: Task = {
			...base,
			status: "verified",
			pullRequest: { number: 41, url: "https://github.com/acme/api/pull/41" },
			history: [
				{
					attempt: 1,
					startedAt: 0,
					finishedAt: 370_000,
					outcome: "verified",
					costUsd: 0.84,
					diff: { files: 1, added: 6, deleted: 2 },
					gates: [
						{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 1000 },
						{ command: "npm run lint", exitCode: 0, timedOut: false, durationMs: 1000 },
					],
				},
			],
		} as Task;
		expect(formatFirstTaskReceipt(verified)).toEqual([
			"✓ Done: Fix the failing login test  in 6m 10s · $0.84",
			"  Changed   1 file +6 -2",
			"  Proof     ✓ npm test  ✓ npm run lint",
			"  Pull request  #41 https://github.com/acme/api/pull/41",
			"  Not done  nothing",
			"",
			"That's your first proven change. Next time, hand me something bigger.",
		]);
		// H1: on a plan the receipt says no dollars.
		expect(formatFirstTaskReceipt(verified, { onPlan: true })[0]).toBe(
			"✓ Done: Fix the failing login test  in 6m 10s",
		);
		const parked = {
			...base,
			status: "parked",
			parkedReason: "no attempt passed npm test",
			history: [],
		} as unknown as Task;
		expect(formatFirstTaskReceipt(parked)).toEqual([
			"■ Not done yet: Fix the failing login test  in 6m 10s",
			"  Why       no attempt passed npm test",
			"  Kept on   branch relay/fix-the-failing-login-test",
			"  relay queue retry t0001 tries again.",
		]);
	});
});

describe("the first task in the chat, worked by the queue's supervisor", () => {
	function host(repo: string, overrides: Partial<FirstTaskHost> = {}) {
		const container = new Container();
		let focused: (Component & Focusable) | undefined;
		const typed: string[] = [];
		const value: FirstTaskHost = {
			container,
			requestRender: () => {},
			focus: (component) => {
				focused = component;
			},
			focusEditor: () => {
				focused = undefined;
			},
			typeIntoEditor: (key) => typed.push(key),
			cwd: repo,
			supervisorHome: join(root, "home"),
			perTaskUsd: async () => 25,
			startRun: async () => ({ logFile: join(root, "run.log"), pid: 1 }),
			suggest: suggest(THREE),
			pollMs: 20,
			...overrides,
		};
		return {
			value,
			screen: () => stripAnsi(container.render(120).join("\n")),
			press: (key: string) => focused?.handleInput?.(key),
			focused: () => focused,
			typed,
		};
	}

	it("O09 (canvas stack wiring): tells the chat when the offer opens and when it is put aside", async () => {
		const repo = repoWithCode();
		const offers: Array<[boolean, number]> = [];
		const chat = host(repo, { onOffer: (open, count) => offers.push([open, count]) });
		const controller = new FirstTaskController(chat.value);
		await controller.offer();
		expect(offers).toEqual([[true, 3]]);
		// Anything typed that is not 1–3 puts the offer aside: the prompt says what it always says again.
		expect(controller.isPick("add a dark mode")).toBe(false);
		expect(offers).toEqual([
			[true, 3],
			[false, 0],
		]);
		expect(stripAnsi(new FirstTaskKeysHint().render(139)[0] ?? "")).toBe(
			`enter send · ctrl+j newline · ctrl+g editor · esc back · ctrl+c quit${" ".repeat(26)}new: your plan usage lives here from now on ↘`,
		);
		expect(firstTaskPlaceholder(3)).toBe("describe a task, or type 1–3 to pick one · @ to mention a file");
		// One starter: "type 1", never "1–1" (canvas round 2).
		expect(firstTaskPlaceholder(1)).toBe("describe a task, or type 1 to pick one · @ to mention a file");
	});

	it("offers, plans, runs and proves the first task in place", async () => {
		const repo = repoWithCode();
		const supervisorHome = join(root, "home");
		let run: Promise<unknown> | undefined;
		const chat = host(repo, {
			supervisorHome,
			// The queue's own run, in this process: the real supervisor, with an agent that writes the fix.
			startRun: async ({ repoPath, queueDir }) => {
				const store = new QueueStore(queueDir);
				run = runSupervisor({
					repo: repoPath,
					store,
					runner: {
						async run({ cwd }) {
							writeFileSync(join(cwd, "done.txt"), "ok\n");
							return { turns: 1 };
						},
					},
					commands: { initialize: [], maintenance: [], gates: ["grep -qx ok done.txt"] },
					worktreesDir: join(root, "worktrees"),
				});
				return { logFile: join(root, "run.log"), pid: process.pid };
			},
		});
		const controller = new FirstTaskController(chat.value);
		await controller.offer();
		expect(chat.screen()).toContain("Relay read acme-api and found three good starters:");
		expect(chat.screen()).toContain("❯ 1.");

		expect(controller.isPick("1")).toBe(true);
		await controller.pick("1");
		await vi.waitFor(() => expect(chat.screen()).toContain("Here's the plan."));
		expect(chat.screen()).toContain("Task      Fix the failing test in test/login.test.ts");
		expect(chat.screen()).toContain("At most   $25 a task");
		// Nothing has run yet: the task is in the queue, waiting.
		const identity = await resolveRepoIdentity(repo);
		const store = new QueueStore(queueDirFor(supervisorHome, identity));
		expect((await store.read()).tasks.map((task) => [task.title, task.status])).toEqual([
			["Fix the failing test in test/login.test.ts", "queued"],
		]);

		chat.press("\r");
		expect(chat.screen()).toContain("Started.");
		await vi.waitFor(() => expect(chat.screen()).toContain("✓ Done: Fix the failing test in test/login.test.ts"), {
			timeout: 30_000,
		});
		await run;
		const receipt = chat.screen();
		expect(receipt).toContain("Proof     ✓ grep -qx ok done.txt");
		expect(receipt).toContain("Branch    relay/");
		expect(receipt).toContain("Not done  nothing");
		expect(receipt).toContain("That's your first proven change.");
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		expect(git(repo, "show", `${task?.branch}:done.txt`)).toBe("ok");
		controller.dispose();
	}, 60_000);

	it("puts the offer aside when the person types their own words, and leaves the plan queued on Esc", async () => {
		const repo = repoWithCode();
		const started = vi.fn(async () => ({ logFile: "", pid: 1 }));
		const chat = host(repo, { startRun: started });
		const controller = new FirstTaskController(chat.value);
		await controller.offer();
		expect(controller.isPick("explain this repository")).toBe(false);
		// Put aside: a number afterwards is a prompt like any other.
		expect(controller.isPick("2")).toBe(false);

		const again = new FirstTaskController(chat.value);
		await again.offer();
		await again.pick("2");
		await vi.waitFor(() => expect(chat.focused()).toBeDefined());
		chat.press("\x1b");
		expect(chat.screen()).toContain("Not now.");
		expect(chat.screen()).toContain("It's in your queue, not started. relay queue run starts it");
		expect(started).not.toHaveBeenCalled();
		again.dispose();
		controller.dispose();
	});

	it("starts an empty folder with git and D-84's set-up task, with D-84 on for its run", async () => {
		const folder = join(root, "yoga-site");
		mkdirSync(folder);
		const runs: Array<{ env?: NodeJS.ProcessEnv }> = [];
		const chat = host(folder, {
			startRun: async (input) => {
				runs.push(input);
				return { logFile: "", pid: 1 };
			},
			env: { PATH: process.env.PATH ?? "" },
		});
		const controller = new FirstTaskController(chat.value);
		await controller.offer();
		expect(chat.screen()).toContain("This folder is empty. I can start a project in it:");
		await controller.pick("1");
		await vi.waitFor(() => expect(chat.screen()).toContain("Here's the plan."));
		expect(chat.screen()).toContain("Relay's setup must find a test that passes");
		expect(git(folder, "log", "--format=%s")).toBe("Start the project");
		chat.press("\r");
		await vi.waitFor(() => expect(runs).toHaveLength(1));
		expect(runs[0]?.env?.RELAY_FRESH_SETUP).toBe("1");
		const identity = await resolveRepoIdentity(folder);
		const queue = JSON.parse(readFileSync(join(queueDirFor(join(root, "home"), identity), "queue.json"), "utf8"));
		expect(queue.tasks[0]).toMatchObject({ title: "Set up the project so I can test every change", setsUp: true });
		controller.dispose();
	});
});
