/**
 * The first-run fixes a timing audit asked for (30 Oct 2026): the first task's run on the chat's model and the cause
 * when it stops early, Python before the first task, Claude Pro/Max asking before it downloads or opens the browser,
 * the person's rules from the working tree, the plan's budget unit, onboarding lines that wrap instead of being cut,
 * the repo count, a setup's files out of the task's commit, the repo's own command in the receipt, the quiet ripgrep
 * line, "Don't share", the proof first run found, and welcome copy that matches RELAY_META. No model, no network.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownCommand, QueueStore, runSupervisor, type Task } from "@relay/supervisor";
import { type Component, Container, type Focusable, setKeybindings, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { claudePlanConfirmLines, signInToClaudePlan } from "../src/core/claude-plan/auth.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { planTaskRuleShortWords, weeklyReserveWords } from "../src/core/plan-usage/words.js";
import { startUnattendedRun } from "../src/core/queue/control.js";
import { buildAttemptPrompt, personRulesText } from "../src/core/queue/task-runner.js";
import { howATaskRuns } from "../src/modes/interactive/components/onboarding-agents-panel.js";
import { formatRepoCount } from "../src/modes/interactive/components/onboarding-repo-panel.js";
import { wrapHanging, wrapKeys, wrapRow } from "../src/modes/interactive/components/onboarding-wrap.js";
import { taskCounts } from "../src/modes/interactive/components/status-line.js";
import {
	FirstTaskController,
	type FirstTaskHost,
	formatFirstTaskPlan,
	formatFirstTaskReceipt,
	formatPythonWait,
	formatRunStopped,
	runStopCause,
} from "../src/modes/interactive/first-task.js";
import { dontShare, TELEMETRY_CHOICES } from "../src/modes/interactive/onboarding-prefs.js";
import { formatGreenLine } from "../src/modes/interactive/onboarding-repo.js";
import { shortWelcomeLine, welcomeLines } from "../src/modes/interactive/onboarding-stepper.js";
import { PythonWarmup } from "../src/modes/interactive/python-ready.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { formatMissingRipgrepMessage } from "../src/utils/tools-manager.js";

let root: string;

beforeAll(() => initTheme("dark"));
beforeEach(() => {
	setKeybindings(new KeybindingsManager());
	root = mkdtempSync(join(tmpdir(), "relay-fr-fixes-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function repoWithTodo(): string {
	const dir = join(root, "tinyrepo");
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "Test");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "round.js"), "// TODO: round half-cents up\nexport const round = Math.round;\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "base");
	return dir;
}

const TODO_SUGGESTION = {
	kind: "todo" as const,
	title: "Resolve the TODO in round.js",
	why: "1 TODO note",
	task: { title: "Resolve the TODO in round.js", brief: "Resolve the TODO in round.js" },
};

function host(repo: string, overrides: Partial<FirstTaskHost> = {}) {
	const container = new Container();
	let focused: (Component & Focusable) | undefined;
	const value: FirstTaskHost = {
		container,
		requestRender: () => {},
		focus: (component) => {
			focused = component;
		},
		focusEditor: () => {
			focused = undefined;
		},
		typeIntoEditor: () => {},
		cwd: repo,
		supervisorHome: join(root, "home"),
		perTaskUsd: async () => undefined,
		startRun: async () => ({ logFile: join(root, "run.log") }),
		suggest: async () => ({ suggestions: [TODO_SUGGESTION], excluded: [] }) as never,
		pollMs: 20,
		...overrides,
	};
	return {
		value,
		screen: () => stripAnsi(container.render(137).join("\n")),
		press: (key: string) => focused?.handleInput?.(key),
	};
}

async function toPlan(chat: ReturnType<typeof host>): Promise<FirstTaskController> {
	const controller = new FirstTaskController(chat.value);
	await controller.offer();
	expect(controller.isPick("1")).toBe(true);
	await controller.pick("1");
	await vi.waitFor(() => expect(chat.screen()).toContain("Here's the plan."));
	return controller;
}

describe("1 · the first task runs on the chat's model, and an early stop says why in the chat", () => {
	it("hands the run the chat's model, and shows the cause from the run's own log", async () => {
		const repo = repoWithTodo();
		let clock = 0;
		const started = vi.fn(async (input: { queueDir: string; model?: string }) => {
			// The run ends at once, as one with no model does, and its log says why.
			mkdirSync(join(input.queueDir, "runs"), { recursive: true });
			writeFileSync(
				join(input.queueDir, "runs", "unattended.log"),
				"Error: No model with credentials. Start relay and connect one with /connect.\n    at resolveDefaultModel (models.ts:49:9)\n",
			);
			return { logFile: join(input.queueDir, "runs", "unattended.log") };
		});
		const chat = host(repo, {
			startRun: started,
			chatModel: () => "stand-in/model",
			// Twenty seconds pass between looks, so the run counts as gone at the first one.
			now: () => {
				clock += 20_000;
				return clock;
			},
		});
		const controller = await toPlan(chat);
		chat.press("\r");
		await vi.waitFor(() => expect(chat.screen()).toContain("The run stopped before it took your task:"));
		expect(started.mock.calls[0]?.[0].model).toBe("stand-in/model");
		const screen = chat.screen().replace(/\s+/gu, " ");
		expect(screen).toContain(
			"The run stopped before it took your task: No model with credentials. Start relay and connect one with /connect. Your task is still queued;",
		);
		expect(screen).not.toContain("at resolveDefaultModel");
		controller.dispose();
	});

	it("reads the last line that says what went wrong, without timestamps or a stack", () => {
		expect(
			runStopCause(
				"[2026-10-30T06:03:38Z] tasks work on branches named relay/<task>\nUnattended use of the Claude plan is off: set claude.allowUnattended.\nQueue for local/x: 1 queued · not running\n",
			),
		).toBe("Unattended use of the Claude plan is off: set claude.allowUnattended.");
		expect(runStopCause("")).toBeUndefined();
		expect(formatRunStopped(undefined)).toBe(
			"The run stopped before it took your task. relay queue run starts it again; relay queue list shows where it is.",
		);
	});

	it("passes --model only to a run attached to the chat", async () => {
		const queueDir = join(root, "queue");
		const out = join(root, "argv.json");
		const entry = join(root, "entry.mjs");
		writeFileSync(
			entry,
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`,
		);
		const repo = repoWithTodo();
		await startUnattendedRun({
			repoPath: repo,
			queueDir,
			attachedTo: process.pid,
			model: "stand-in/model",
			entrypoint: entry,
			execArgv: [],
		});
		await vi.waitFor(() => expect(JSON.parse(readFileSync(out, "utf8"))).toContain("--model"));
		expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([
			"queue",
			"run",
			"--attached-to",
			String(process.pid),
			"--model",
			"stand-in/model",
		]);
	});
});

describe("2 · Python is ready before the first task's worker needs it", () => {
	it("waits with the step it is on, then starts the run", async () => {
		const repo = repoWithTodo();
		let finish: () => void = () => {};
		const started = vi.fn(async () => ({ logFile: join(root, "run.log") }));
		const warmup = new PythonWarmup(
			({ onProgress }) =>
				new Promise<void>((resolve) => {
					onProgress("› installing 12 packages (pandas, numpy, …)");
					finish = resolve;
				}),
		);
		const chat = host(repo, { startRun: started, preparePython: (onProgress) => warmup.wait(onProgress) });
		const controller = await toPlan(chat);
		chat.press("\r");
		await vi.waitFor(() =>
			expect(chat.screen()).toContain(
				"● Getting Python ready for your task (one-time, about 230 MB) · installing 12 packages (pandas, numpy, …) · ",
			),
		);
		expect(started).not.toHaveBeenCalled();
		finish();
		await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
		expect(chat.screen()).toContain("✓ Python ready for your task");
		controller.dispose();
	});

	it("says why, and starts nothing, when Python cannot be made ready", async () => {
		const repo = repoWithTodo();
		const started = vi.fn(async () => ({ logFile: join(root, "run.log") }));
		const chat = host(repo, {
			startRun: started,
			preparePython: async () => {
				throw new Error("uv could not download Python 3.11.");
			},
		});
		const controller = await toPlan(chat);
		chat.press("\r");
		await vi.waitFor(() =>
			expect(chat.screen().replace(/\s+/gu, " ")).toContain(
				"Your task needs Python, and it couldn't be set up: uv could not download Python 3.11. It's in your queue, not started;",
			),
		);
		expect(started).not.toHaveBeenCalled();
		controller.dispose();
	});

	it("prepares once, and a later wait hears the step already reached", async () => {
		const prepare = vi.fn(async ({ onProgress }: { onProgress: (message: string) => void }) => {
			onProgress("› downloading Python 3.11");
		});
		const warmup = new PythonWarmup(prepare);
		void warmup.start();
		const heard: string[] = [];
		await warmup.wait((step) => heard.push(step));
		await warmup.wait(() => {});
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(heard).toEqual(["› downloading Python 3.11"]);
		expect(formatPythonWait("› creating the environment", 65_000)).toBe(
			"● Getting Python ready for your task (one-time, about 230 MB) · creating the environment · 1m 05s",
		);
	});
});

describe("3 · Claude Pro/Max asks before it downloads Claude's runtime or opens the browser", () => {
	it("says the size and the time, and downloads nothing on no", async () => {
		expect(claudePlanConfirmLines({ platform: "darwin-arm64" })).toEqual([
			"Claude Pro/Max runs through Claude's own runtime, which isn't on this computer yet.",
			"One-time download: about 165 MB (about 370 MB on disk), usually under a minute.",
			"Then, if Claude isn't signed in here, Claude's sign-in page opens in your browser.",
		]);
		const agentDir = join(root, "agent");
		const installed = vi.fn();
		const confirm = vi.fn(async () => false);
		await expect(
			signInToClaudePlan({
				authStorage: AuthStorage.inMemory(),
				agentDir,
				env: {},
				confirm,
				ensureRuntime: (async (options: { consent: (request: { platform: string }) => Promise<boolean> }) => {
					if (await options.consent({ platform: "darwin-arm64" })) installed();
					else throw Object.assign(new Error("declined"), { code: "consent_refused" });
				}) as never,
			}),
		).rejects.toThrow();
		expect(confirm).toHaveBeenCalledWith({ platform: "darwin-arm64" });
		expect(installed).not.toHaveBeenCalled();
	});
});

describe("4 · the person's rules reach the worker from the working tree", () => {
	it("tells the worker the never rules, and nothing when there are none", () => {
		expect(personRulesText(["push to main", "add packages"])).toBe(
			"The person's rules for this repository (.relay/config.toml) say never: push to main; add packages. Do not do what they rule out. If the task cannot be done without it, write BLOCKED.md naming the rule, and stop.",
		);
		const request = {
			task: { brief: "Fix it", budgets: { turns: 10 }, maxAttempts: 2 } as unknown as Task,
			attempt: 1,
			cwd: root,
			gates: [],
		} as never;
		expect(buildAttemptPrompt(request, false, undefined, { rules: ["push to main"] })).toContain(
			"say never: push to main.",
		);
		expect(buildAttemptPrompt(request, false)).not.toContain(".relay/config.toml");
	});
});

describe("5 · a plan's budget is a share of it; dollars only with an API key", () => {
	it("says the 5-hour share and the week kept, in the plan and the status line", () => {
		const plan = formatFirstTaskPlan({
			title: "Resolve the TODO in round.js",
			checks: ["npm run test"],
			checksGreen: true,
			setUp: false,
			name: "tinyrepo",
			perTaskUsd: 25,
			onPlan: true,
		});
		expect(plan[1]).toEqual([
			"Task      Resolve the TODO in round.js",
			"Checks    your own checks must pass: npm run test (green on main just now)",
			"Limit     a task pauses at 25% of a 5-hour window · Relay keeps 20% of each week for you · it works while this terminal is open",
		]);
		// Tui-craft-spec §6: the rule and the reserve in the shared words, never "wk kept"; the status line no longer says them.
		expect(planTaskRuleShortWords()).toBe("pauses at 25% of 5h");
		expect(weeklyReserveWords()).toBe("keeps 20% of each week for you");
	});
});

describe("6 · first-run lines wrap; none is cut with ...", () => {
	it("wraps a long row under its text and a keys line between its parts", () => {
		const row = `  claude   ✓ installed 2.1.290      ✓ signed in · Claude Max     → ready, and a detail long enough to wrap`;
		const lines = wrapHanging(row, 60, 9);
		expect(lines.length).toBeGreaterThan(1);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		expect(lines.slice(1).every((line) => line.startsWith(" ".repeat(9)))).toBe(true);
		expect(lines.join(" ")).not.toContain("...");
		const keys = wrapKeys(
			"enter save · b bell · d desktop · m motion · esc back · ctrl+c quit (nothing half-done is kept)",
			70,
		);
		expect(keys).toEqual([
			"enter save · b bell · d desktop · m motion · esc back",
			"ctrl+c quit (nothing half-done is kept)",
		]);
	});

	it("keeps a choice's detail beside its label, going on under it", () => {
		const label = "  2. Don't share".padEnd(36);
		expect(
			wrapRow(label, "nothing is sent, not even your account's session costs · Relay works the same", 76, 36),
		).toEqual([
			`${label}nothing is sent, not even your account's`,
			`${" ".repeat(36)}session costs · Relay works the same`,
		]);
		expect(wrapRow("  1. Share   ", "helps us fix things", 76, 13)).toEqual(["  1. Share   helps us fix things"]);
	});

	it("draws how a task runs only where it fits, and the words otherwise", () => {
		for (const meta of [true, false]) {
			const how = howATaskRuns(meta);
			for (const row of how.diagram) expect(visibleWidth(row)).toBeLessThanOrEqual(92);
			expect(how.narrow.join(" ")).toContain("proven ✓ or proof failed ✗");
		}
	});
});

describe("7 · the repo count and the test count read right", () => {
	it("counts this folder, and says 1 test", () => {
		expect(formatRepoCount([{ here: true }])).toBe(
			"1 git repo: this folder · none other under ~/code and the usual folders",
		);
		expect(formatRepoCount([{ here: true }, {}, {}])).toBe(
			"3 git repos: this folder, then ~/code and the usual folders, most recent first",
		);
		expect(formatRepoCount([{}])).toBe("1 git repo under ~/code and the usual folders, most recent first");
		expect(formatRepoCount([])).toBe("no git repos here or under ~/code");
		const result = {
			base: "main",
			commit: "abc1234",
			green: true,
			ms: 700,
			rows: [{ command: "npm run test", kind: "test", state: "passed", passed: 1, failed: 0 }],
		} as never;
		expect(formatGreenLine(result)).toBe("main is green · 1 test passed in 0.7s · used no AI");
	});
});

describe("8 · the receipt: the repo's own command, setup's files left out, and no 'need you' for a success", () => {
	it("shows the command the repository names, not setup's JUnit wrapping", () => {
		const wrapped =
			'mkdir -p .relay/junit && NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=.relay/junit/test.xml" npm run test';
		expect(ownCommand(wrapped)).toBe("npm run test");
		expect(
			ownCommand("npm run test -- --reporter=default --reporter=junit --outputFile.junit=.relay/junit/test.xml"),
		).toBe("npm run test");
		expect(ownCommand("uv run pytest --junitxml=.relay/junit/test.xml")).toBe("uv run pytest");
		expect(ownCommand("npm run lint")).toBe("npm run lint");
		const task = {
			title: "Resolve the TODO in round.js",
			status: "verified",
			branch: "relay/resolve-the-todo-in-round-js",
			createdAt: 0,
			updatedAt: 16_000,
			history: [
				{ startedAt: 0, gates: [{ command: wrapped, exitCode: 0 }], diff: { files: 1, added: 2, deleted: 2 } },
			],
		} as unknown as Task;
		expect(formatFirstTaskReceipt(task)).toContain("  Checks    ✓ npm run test");
	});

	it("leaves a file the task's setup wrote out of the task's commit", async () => {
		const repo = repoWithTodo();
		const store = await QueueStore.init(join(root, "queue"), {
			repo: { path: repo, name: "tinyrepo" } as never,
			baseBranch: "main",
		});
		await store.addTask({ title: "Fix", brief: "Fix" });
		await runSupervisor({
			repo,
			store,
			runner: {
				async run({ cwd }) {
					writeFileSync(join(cwd, "round.js"), "export const round = (c) => Math.floor(c + 0.5);\n");
					return { turns: 1 };
				},
			},
			commands: { initialize: ["printf '{}' > package-lock.json"], maintenance: [], gates: ["true"] },
			worktreesDir: join(root, "worktrees"),
		});
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		const changed = git(repo, "diff", "--name-only", `main...${task?.branch}`).split("\n");
		expect(changed).toContain("round.js");
		expect(changed).not.toContain("package-lock.json");
		expect(task?.history.at(-1)?.diff?.files).toBe(1);
	}, 60_000);

	it("counts a proven task on its own, and (match the canvas, T04/T23) among those that need you", () => {
		const view = (state: string) => ({ state }) as never;
		expect(taskCounts([view("proven")])).toEqual({
			needYou: 1,
			working: 0,
			waiting: 0,
			queued: 0,
			proven: 1,
			verifying: 0,
		});
	});
});

describe("10 · Don't share stops the account's session costs too", () => {
	it("turns off the counts and the /api/usage reports, and says so", () => {
		const settings = { setTelemetryEnabled: vi.fn(), setRelayUsageReporting: vi.fn() };
		dontShare(settings);
		expect(settings.setTelemetryEnabled).toHaveBeenCalledWith(false);
		expect(settings.setRelayUsageReporting).toHaveBeenCalledWith(false);
		expect(TELEMETRY_CHOICES[1].detail).toContain("not even your account's session costs");
	});
});

describe("11 · ripgrep missing is one quiet line", () => {
	it("is one line with the install command and no download error", () => {
		const line = formatMissingRipgrepMessage({
			status: "unavailable",
			reason: "download_failed",
			detail: "fetch failed",
			platform: "darwin",
			architecture: "arm64",
		} as never);
		expect(line).toBe(
			"ripgrep (rg) isn't installed, so file searches may be slower · install it any time: brew install ripgrep",
		);
	});
});

describe("12 · the plan names the proof first run found, instead of looking again", () => {
	it("shows onboarding's commands and that main was green with them", async () => {
		const repo = repoWithTodo();
		const chat = host(repo, { context: { proof: { commands: ["npm run test"], green: true } } });
		const controller = await toPlan(chat);
		expect(chat.screen()).toContain("Checks    your own checks must pass: npm run test (green on main just now)");
		expect(chat.screen()).not.toContain("I find how");
		controller.dispose();
	});
});

describe("13 · the welcome says what the setting in force does", () => {
	it("names claude and codex only with RELAY_META on, in one text whether or not Relay's models have answered", () => {
		// D-116: a task starts one attempt, so the welcome no longer says "in parallel".
		expect(welcomeLines(true)[1]).toContain("claude or codex");
		expect(welcomeLines(true)[1]).not.toContain("parallel");
		expect(welcomeLines(false)[1]).not.toContain("parallel");
		expect(welcomeLines(false)[1]).toBe(
			"It works in its own copy of your repo, checks the work with your tests, and opens a PR.",
		);
		expect(shortWelcomeLine(false)).not.toContain("codex");
		// 25 Nov 2026 (the TUI craft spec): plain words, and no promise that the person can walk away.
		for (const meta of [true, false]) {
			const all = [...welcomeLines(meta), shortWelcomeLine(meta)].join("\n");
			expect(all).not.toContain("proves the result");
			expect(all).not.toContain("walk away");
		}
		expect(howATaskRuns(false).lead).not.toContain("race");
	});
});
