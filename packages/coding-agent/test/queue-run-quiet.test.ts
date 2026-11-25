/**
 * What `relay queue run` says at a terminal (TUI craft spec §1, §2 and §6, 25 Nov 2026): one calm line per phase, a
 * missing tool said as missing (§2 rule 8), the done and stopped words of the board, one summary line and one next step.
 * Off a terminal the log is as it was, timestamps and all, since scripts read it.
 *
 * The runs here are real, against a scratch repository with no GitHub origin and a scratch agent folder, so nothing
 * reaches the network; no model is signed in, so setup asks none. The terminal is faked on stdin, stdout and stderr.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { SetupStep } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { CONTRACT_QUESTION } from "../src/cli/first-task-screen.js";
import { runQueueCommand } from "../src/cli/queue-command.js";
import {
	nothingRanLine,
	QuietRunProgress,
	runSummaryLines,
	setupResultLine,
	setupStartLine,
	taskEndLines,
	workingLine,
} from "../src/cli/queue-run-quiet.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { NOW, task } from "./golden/canvas/design-data.js";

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

const TOOL = "relay-missing-runner-xyz";
const EMPTY: Record<"initialize" | "test" | "lint" | "build", string[]> = {
	initialize: [],
	test: [],
	lint: [],
	build: [],
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function step(extra: Partial<SetupStep> & Pick<SetupStep, "command">): SetupStep {
	return { field: "test", outcome: "passed", exitCode: 0, durationMs: 1200, ...extra };
}

function blueprint(fields: Partial<typeof EMPTY>) {
	return { ...EMPTY, ...fields } as never;
}

describe("the quiet run's words", () => {
	it("says setup in one line a phase, and a missing tool as missing, never as failing tests", () => {
		expect(setupStartLine("shop-ux", "main")).toBe("● Checking shop-ux's tests on main…");
		expect(
			setupResultLine(
				{
					blueprint: blueprint({ test: ["npm test"] }),
					steps: [step({ command: "npm test", tests: { tests: 5, failed: 0, skipped: 1 } })],
					notYetVerified: [],
				},
				"main",
			),
		).toBe("✓ Tests run on main · 4 pass");
		expect(
			setupResultLine({ blueprint: blueprint({ test: ["npm test"] }), steps: [], notYetVerified: [] }, "main"),
		).toBe("✓ Tests run on main");
		expect(
			setupResultLine(
				{
					blueprint: blueprint({ test: ["npm test"] }),
					steps: [
						step({
							command: "npm test",
							outcome: "failed",
							exitCode: 1,
							tests: { tests: 6, failed: 2, skipped: 0 },
						}),
					],
					notYetVerified: [],
					failingOnBase: ["npm test"],
				},
				"main",
			),
		).toBe("✓ Tests run on main · 2 of 6 fail there already");
		const missing = {
			blueprint: blueprint({}),
			steps: [step({ command: "python3 -m pytest", outcome: "failed", exitCode: 1 })],
			notYetVerified: [
				{
					field: "test" as const,
					command: "python3 -m pytest",
					reason: "pytest isn't installed here (pip install pytest installs it)",
					missing: { tool: "pytest", next: "pip install pytest" },
				},
			],
		};
		expect(setupResultLine(missing, "main")).toBe(
			"✗ pytest isn't installed here, so the tests can't run yet · → pip install pytest",
		);
		expect(nothingRanLine(missing)).toBe(
			"Nothing ran: Relay checks every task with your tests. Install pytest, then run relay queue run again.",
		);
		const broken = {
			blueprint: blueprint({}),
			steps: [step({ command: "npm test", outcome: "failed", exitCode: 2 })],
			notYetVerified: [],
		};
		expect(setupResultLine(broken, "main")).toBe("✗ The tests couldn't run on main · `npm test` exit 2");
		expect(nothingRanLine(broken)).toBe(
			"Nothing ran: Relay checks every task with your tests. Put a test command that works under test: in .relay/blueprint.yaml, then run relay queue run again.",
		);
		for (const line of [setupResultLine(missing, "main"), nothingRanLine(missing)]) {
			expect(line).not.toMatch(/blueprint|proof|kimi|\[20\d\d-|\/Users\/|red\b|fail/iu);
		}
	});

	it("says a task's start and end in the board's words, with its command where the person types it", () => {
		const doneView = task({
			id: "t0001",
			name: "make-slug",
			title: "Make slug() drop punctuation",
			state: "proven",
			times: { createdAt: NOW - 600_000, startedAt: NOW - 125_000, updatedAt: NOW, finishedAt: NOW },
		});
		expect(workingLine("Make slug() drop punctuation")).toBe("● Working: Make slug() drop punctuation");
		expect(workingLine("Make slug() drop punctuation", true)).toBe("● Trying again: Make slug() drop punctuation");
		expect(taskEndLines(doneView, NOW)).toEqual([
			"✓ Make slug() drop punctuation · done · tests pass · ready for your review · 2m 05s",
		]);
		const stopped = task({
			id: "t0002",
			name: "make-slug",
			title: "Make slug() drop punctuation",
			state: "stopped",
			stop: {
				cause: "2 tests still fail after the changes (test_punctuation, test_spaces)",
				branch: "relay/make-slug",
			},
		});
		expect(taskEndLines(stopped, NOW)).toEqual([
			"✗ Make slug() drop punctuation · not done: 2 tests still fail after the changes (test_punctuation, test_spaces).",
			"  The changes are saved on relay/make-slug; main is untouched. → relay retry make-slug",
		]);
		const asked = task({
			id: "t0003",
			name: "export-tz",
			title: "Export timezones",
			state: "needs-answer",
			question: { text: "UTC or the viewer's timezone?", choices: [] },
		});
		expect(taskEndLines(asked, NOW)).toEqual([
			'? Export timezones · needs you: "UTC or the viewer\'s timezone?"',
			"  → relay answer export-tz <answer>",
		]);
		expect(taskEndLines(task({ id: "t4", name: "x", title: "x", state: "running" }), NOW)).toBeUndefined();
	});

	it("ends with one summary line and one next step, and how to see everything", () => {
		const done = task({ id: "t0001", name: "make-slug", title: "Make slug()", state: "proven" });
		const asked = task({ id: "t0002", name: "export-tz", title: "Export", state: "needs-answer" });
		const stopped = task({ id: "t0003", name: "csv", title: "CSV", state: "stopped" });
		expect(runSummaryLines({ views: [done], summary: { stopReason: "drained" } })).toEqual([
			"1 done · 0 need you · relay status shows them",
			"relay log make-slug shows everything",
		]);
		expect(runSummaryLines({ views: [done, asked, stopped] })).toEqual([
			"1 done · 1 stopped · 1 needs you · relay status shows them",
			"relay log <task> shows everything",
		]);
		expect(runSummaryLines({ views: [asked], summary: { stopReason: "spend_cap" }, spendCapUsd: 1 })).toEqual([
			"Paused at its $1.00 limit · 0 done · 1 needs you · relay status shows them",
			"relay log export-tz shows everything",
		]);
		expect(runSummaryLines({ views: [], summary: { stopReason: "drained" } })).toEqual([
			"Nothing was waiting to run · relay status shows the queue",
		]);
	});

	it("prints each task's lines as the run's events come", async () => {
		const said: string[] = [];
		const views = new Map<string, TaskView>();
		const progress = new QuietRunProgress({
			say: (line) => said.push(line),
			view: async (id) => views.get(id),
			now: () => NOW,
		});
		const record = {
			id: "t0001",
			title: "Make slug() drop punctuation",
			slug: "make-slug",
			status: "running",
		} as never;
		await progress.taskEvent(record, { type: "attempt.started" });
		await progress.taskEvent(record, { type: "attempt.progress" });
		await progress.taskEvent(record, { type: "task.retry" });
		await progress.taskEvent(record, { type: "attempt.started" });
		views.set(
			"t0001",
			task({ id: "t0001", name: "make-slug", title: "Make slug() drop punctuation", state: "proven" }),
		);
		await progress.taskEvent(record, { type: "task.verified" });
		expect(said).toEqual([
			"● Working: Make slug() drop punctuation",
			"● Trying again: Make slug() drop punctuation",
			"✓ Make slug() drop punctuation · done · tests pass · ready for your review",
		]);
		expect(progress.workedIds).toEqual(["t0001"]);
	});
});

describe("relay queue run at a terminal, with a test runner that isn't installed (spec §2 rule 8)", () => {
	let root: string;
	let repo: string;
	let bin: string;
	let previous: { agentDir?: string; path?: string; ci?: string; term?: string };
	let logSpy: MockInstance<typeof console.log>;
	let errorSpy: MockInstance<typeof console.error>;
	const streams = [process.stdin, process.stdout, process.stderr] as const;
	const descriptors = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));

	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const logged = () => errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const atTerminal = (yes: boolean) => {
		for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: yes, configurable: true });
	};

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-quiet-run-")));
		repo = join(root, "shop-ux");
		bin = join(root, "bin");
		mkdirSync(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		writeFileSync(join(repo, "Makefile"), `test:\n\tsh -c '${TOOL} -q'\n`);
		git(repo, "add", "-A");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		previous = {
			agentDir: process.env[ENV_AGENT_DIR],
			path: process.env.PATH,
			ci: process.env.CI,
			term: process.env.TERM,
		};
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
		delete process.env.CI;
		process.env.TERM = "xterm-256color";
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		terminal.answers.length = 0;
		terminal.questions.length = 0;
	});

	afterEach(() => {
		logSpy.mockRestore();
		errorSpy.mockRestore();
		streams.forEach((stream, index) => {
			const descriptor = descriptors[index];
			if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
			else Reflect.deleteProperty(stream, "isTTY");
		});
		const restore = (name: string, value: string | undefined) => {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		};
		restore(ENV_AGENT_DIR, previous.agentDir);
		restore("PATH", previous.path);
		restore("CI", previous.ci);
		restore("TERM", previous.term);
		rmSync(root, { recursive: true, force: true });
	});

	it("says the tool is missing and that nothing ran, with no log, then tries the tests first once it is installed", async () => {
		expect(await runQueueCommand(["add", "Make slug() drop punctuation"], repo)).toBe(0);
		logSpy.mockClear();
		atTerminal(true);

		expect(await runQueueCommand(["run", "--spend-cap", "1"], repo)).toBe(1);

		expect(printed().split("\n")).toEqual([
			"● Checking shop-ux's tests on main…",
			`✗ ${TOOL} isn't installed here, so the tests can't run yet`,
		]);
		expect(logged()).toBe(
			`Nothing ran: Relay checks every task with your tests. Install ${TOOL}, then run relay queue run again.`,
		);
		const everything = `${printed()}\n${logged()}`;
		expect(everything).not.toMatch(/\[20\d\d-\d\d-\d\dT/u);
		expect(everything).not.toContain(root);
		expect(everything).not.toMatch(/blueprint|run report|left out|in place of/u);

		// Installed now: the run tries the command that waited for it first, and it is the check from then on.
		writeFileSync(join(bin, TOOL), "#!/bin/sh\necho '3 passed'\n");
		chmodSync(join(bin, TOOL), 0o755);
		logSpy.mockClear();
		errorSpy.mockClear();
		terminal.answers.push("q");

		expect(await runQueueCommand(["run"], repo)).toBe(0);

		const screen = printed();
		expect(screen.split("\n").slice(0, 2)).toEqual(["● Checking shop-ux's tests on main…", "✓ Tests run on main"]);
		expect(terminal.questions).toEqual([CONTRACT_QUESTION]);
		expect(logged()).not.toMatch(/\[20\d\d-\d\d-\d\dT/u);
	});

	it("keeps the timestamped log off a terminal, as scripts read it", async () => {
		expect(await runQueueCommand(["add", "Make slug() drop punctuation"], repo)).toBe(0);
		logSpy.mockClear();
		atTerminal(false);

		expect(await runQueueCommand(["run"], repo)).toBe(1);

		const log = logged();
		expect(log).toMatch(/^\[20\d\d-\d\d-\d\dT[\d:.]+Z\] /mu);
		expect(log).toContain(
			`test \`make test\` waits for ${TOOL}, which isn't installed here: no other command is asked for, and the next \`relay queue run\` tries it first`,
		);
		expect(log).toContain(
			`.relay/blueprint.yaml has no test, lint or build command verified on this machine yet, so no task could be verified. Not yet verified: test \`make test\` (${TOOL} isn't installed here). Install ${TOOL} and run \`relay queue run\` again, which tries it first.`,
		);
		expect(log).toMatch(/\] run report /u);
		expect(printed()).toContain("Queue for local/shop-ux-");
		expect(printed()).not.toContain("● Checking");
	});
});
