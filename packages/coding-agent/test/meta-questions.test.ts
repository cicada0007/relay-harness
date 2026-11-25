/**
 * E7 (D-108): parked questions. An arm asks the person (its QUESTION.md, a permission Claude Code was refused, an
 * approval Codex asked for); the question is parked on the task while the other arms keep going; the person's answer
 * (`relay answer`, `<queue>/answers.jsonl`) gives the arm one more round; another attempt proven first closes it.
 * Claude Code and Codex are the fake CLIs (`fixtures/fake-harnesses.ts`); Relay's own agent is a scripted runner.
 * Nothing here reaches a model.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
	formatTaskLogLine,
	type QueueCommands,
	QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	readTaskLog,
	runSupervisor,
	type Task,
	TaskLogWriter,
	type TaskQuestion,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliArmDriver } from "../src/core/meta/arms/cli-arm.js";
import { CLAUDE_CODE, ClaudeStream, CODEX, CodexStream } from "../src/core/meta/arms/harnesses.js";
import { QuestionDesk, type QuestionNotify } from "../src/core/meta/arms/question-desk.js";
import {
	ClaudeQuestionReader,
	codexApprovalQuestion,
	parseQuestionFile,
	QUESTION_FILE,
	questionChoices,
	questionContract,
	readNeverRules,
	ruleOfCommand,
} from "../src/core/meta/arms/questions.js";
import { armTask, RelayArmDriver } from "../src/core/meta/arms/relay-arm.js";
import { type ArmEvent, type ArmWatch, armPrompt, createRunArms } from "../src/core/meta/arms/run-arms.js";
import { armBaseCommit } from "../src/core/meta/arms/worktrees.js";
import { setMetaPart } from "../src/core/meta/parts.js";
import { queueRunnerFor } from "../src/core/meta/queue-runner.js";
import type { ArmSpec, FinishedAttempt, MetaTask, RoutePlan, TaskProfile } from "../src/core/meta/types.js";
import { storeAnswer } from "../src/core/tasks/answers.js";
import { taskViewFromRecords } from "../src/core/tasks/from-records.js";
import { taskEventsOfLog } from "../src/core/tasks/log.js";
import { applyTaskEvent, reduceTaskEvents } from "../src/core/tasks/reduce.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const PROFILE: TaskProfile = {
	kind: "other",
	difficulty: "medium",
	runnable: { ok: true, checks: ["test -f claude.txt"] },
	reason: "a test",
};

function arm(id: string, harness: ArmSpec["harness"], extra: Partial<ArmSpec> = {}): ArmSpec {
	return { id, harness, model: "default", strategy: "direct", budgetUsd: 1, where: "local", ...extra };
}

function plan(arms: ArmSpec[]): RoutePlan {
	return { arms, budgetUsd: arms.reduce((sum, each) => sum + each.budgetUsd, 0), reason: "a test" };
}

async function until(check: () => boolean, ms = 20_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("questions: what a question is and how one is found", () => {
	it("reads QUESTION.md as the contract asks for it: the question, its answers, the recommended one, the command, why and the rule", () => {
		const question = parseQuestionFile(
			[
				"Question: Can I run pnpm add -D ioredis-mock?",
				"1. No, use the Redis that's already in the sandbox (recommended)",
				"2. Allow ioredis-mock for this task only",
				"Run: `pnpm add -D ioredis-mock`",
				"Why: to mock Redis in the limit tests",
				"Rule: add packages",
			].join("\n"),
		);
		expect(question).toEqual({
			text: "Can I run pnpm add -D ioredis-mock?",
			source: "asked",
			choices: [
				{ label: "No, use the Redis that's already in the sandbox", action: "answer" },
				{ label: "Allow ioredis-mock for this task only", action: "answer" },
			],
			recommended: 0,
			command: "pnpm add -D ioredis-mock",
			why: "to mock Redis in the limit tests",
			blockedBy: "never: add packages",
		});
		// A file with only a line of words is a question too; one with nothing is none.
		expect(parseQuestionFile("# Should the export use UTC?\n")?.text).toBe("Should the export use UTC?");
		expect(parseQuestionFile("\n\n")).toBeUndefined();
	});

	it("tells an arm how to ask, with the person's rules, and reads those rules from .relay/config.toml", () => {
		const root = mkdtempSync(join(tmpdir(), "rules-"));
		try {
			// No file (the person said "not now" to saving it): the default rules still hold.
			expect(readNeverRules(root)).toEqual(["push to main", "read ~ or .env", "add packages", "reach the internet"]);
			mkdirSync(join(root, ".relay"));
			writeFileSync(
				join(root, ".relay", "config.toml"),
				'[rules]\nallowed = ["edit code and tests"]\nnever = ["push to main", "add packages"]\n\n[proof]\ncommands = ["npm test"]\n',
			);
			const never = readNeverRules(root);
			expect(never).toEqual(["push to main", "add packages"]);
			const contract = questionContract(never);
			expect(contract).toContain(`Write ${QUESTION_FILE} at the root of your copy`);
			expect(contract).toContain("say never: push to main; add packages");
			expect(contract).not.toContain("No one will answer");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("names the rule a command runs into, and only the person's rules", () => {
		const never = ["push to main", "add packages", "reach the internet"];
		expect(ruleOfCommand("pnpm add -D ioredis-mock", never)).toBe("never: add packages");
		expect(ruleOfCommand("bash -lc 'npm install left-pad'", never)).toBe("never: add packages");
		expect(ruleOfCommand("git push origin main", never)).toBe("never: push to main");
		expect(ruleOfCommand("curl https://example.com", never)).toBe("never: reach the internet");
		expect(ruleOfCommand("npm test", never)).toBeUndefined();
		expect(ruleOfCommand("pnpm add x", ["push to main"])).toBeUndefined();
	});

	it("finds a permission Claude Code refused, in its tool result or in its result's permission_denials", () => {
		const reader = new ClaudeQuestionReader(["add packages"]);
		reader.add({
			type: "assistant",
			message: {
				content: [
					{
						type: "tool_use",
						id: "toolu_1",
						name: "Bash",
						input: { command: "pnpm add -D ioredis-mock", description: "mock Redis" },
					},
				],
			},
		});
		expect(reader.question).toBeUndefined();
		reader.add({
			type: "user",
			message: {
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_1",
						is_error: true,
						content: "Permission to use Bash with command pnpm add -D ioredis-mock has been denied.",
					},
				],
			},
		});
		expect(reader.question).toEqual({
			text: "Can I run pnpm add -D ioredis-mock?",
			source: "permission",
			choices: [],
			command: "pnpm add -D ioredis-mock",
			why: "mock Redis",
			blockedBy: "never: add packages",
		});
		// A failing command is not a refusal.
		const failing = new ClaudeStream();
		failing.add(
			JSON.stringify({
				type: "user",
				message: { content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: "Exit code 1" }] },
			}),
		);
		expect(failing.question).toBeUndefined();
		const atEnd = new ClaudeStream();
		atEnd.add(
			JSON.stringify({
				type: "result",
				subtype: "success",
				permission_denials: [
					{ tool_name: "Write", tool_use_id: "t", tool_input: { file_path: "/etc/hosts", content: "x" } },
				],
			}),
		);
		expect(atEnd.question?.text).toBe("Can I change /etc/hosts?");
		const asked = new ClaudeStream();
		asked.add(
			JSON.stringify({
				type: "user",
				message: {
					content: [
						{
							type: "tool_result",
							tool_use_id: "t9",
							is_error: true,
							content:
								"Claude requested permissions to use mcp__github__create_issue, but you haven't granted it yet.",
						},
					],
				},
			}),
		);
		expect(asked.question?.text).toBe("Can I use a tool?");
	});

	it("finds an approval Codex asked for, in each shape its protocol has", () => {
		const shapes: Record<string, unknown>[] = [
			{
				id: "1",
				msg: {
					type: "exec_approval_request",
					command: ["bash", "-lc", "pnpm add -D ioredis-mock"],
					reason: "mock Redis",
				},
			},
			{ type: "exec_approval_request", command: ["pnpm", "add", "-D", "ioredis-mock"], reason: "mock Redis" },
			{
				id: 3,
				method: "item/commandExecution/requestApproval",
				params: { command: "pnpm add -D ioredis-mock", reason: "mock Redis" },
			},
			{ id: 4, method: "execCommandApproval", params: { command: ["pnpm", "add", "-D", "ioredis-mock"] } },
		];
		for (const shape of shapes) {
			const question = codexApprovalQuestion(shape, ["add packages"]);
			expect(question?.text).toBe("Can I run pnpm add -D ioredis-mock?");
			expect(question?.source).toBe("approval");
			expect(question?.blockedBy).toBe("never: add packages");
		}
		expect(
			codexApprovalQuestion({
				msg: { type: "apply_patch_approval_request", changes: { "/etc/hosts": {} } },
			})?.text,
		).toBe("Can I change /etc/hosts?");
		expect(codexApprovalQuestion({ type: "item.completed", item: { type: "agent_message" } })).toBeUndefined();
		const stream = new CodexStream(undefined);
		stream.add(JSON.stringify(shapes[0]));
		expect(stream.question?.command).toBe("pnpm add -D ioredis-mock");
	});

	it("offers C06's choices for a refusal, and the agent's own with a stop for the rest", () => {
		const refused = {
			text: "Can I run pnpm add -D ioredis-mock?",
			source: "permission" as const,
			choices: [],
			command: "pnpm add -D ioredis-mock",
		};
		expect(questionChoices(refused, "claude", ["codex"])).toEqual([
			{ label: "No, find another way without it", action: "answer" },
			{ label: "Allow pnpm add -D ioredis-mock for this task only", action: "allow" },
			{ label: "No, and tell it what to do instead…", action: "answer" },
			{ label: "Stop claude and let codex finish alone", action: "stop" },
		]);
		const own = parseQuestionFile(
			"Question: Can I run pnpm add -D x?\n1. No, use what is there (recommended)\n2. Allow x for this task only\nRun: pnpm add -D x\n",
		);
		if (!own) throw new Error("a question");
		expect(questionChoices(own, "relay", []).map((choice) => [choice.label, choice.action])).toEqual([
			["No, use what is there", "answer"],
			["Allow x for this task only", "allow"],
			["Stop relay", "stop"],
		]);
	});
});

describe("the question desk", () => {
	let root: string;
	let queueDir: string;
	let events: ArmEvent[];
	let kept: Array<TaskQuestion | undefined>;
	let told: string[];
	let notify: QuestionNotify;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "desk-")));
		queueDir = join(root, "queue");
		events = [];
		kept = [];
		told = [];
		notify = {
			notify: (transition) => told.push(`${transition.kind} ${transition.task} ${transition.agent}`),
			observe: (task, state) => told.push(`observe ${task} ${state}`),
		};
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function desk(extra: Partial<ConstructorParameters<typeof QuestionDesk>[0]> = {}): QuestionDesk {
		return new QuestionDesk({
			queueDir,
			taskId: "t0001",
			taskName: "upload-limits",
			emit: (event) => events.push(event),
			setQuestion: async (question) => {
				kept.push(question);
			},
			notify,
			never: ["add packages"],
			pollMs: 10,
			...extra,
		});
	}

	const question = {
		text: "Can I run pnpm add -D ioredis-mock?",
		source: "permission" as const,
		choices: [],
		command: "pnpm add -D ioredis-mock",
	};

	it("parks a question on the task, tells the person once, and hands back the choice they pick by its number", async () => {
		const parking = desk().park({
			armId: "a2",
			agent: "claude",
			others: ["codex"],
			question,
			signal: new AbortController().signal,
		});
		await until(() => kept.length === 1);
		expect(kept[0]).toMatchObject({
			text: "Can I run pnpm add -D ioredis-mock?",
			arm: "claude",
			choices: [
				"No, find another way without it",
				"Allow pnpm add -D ioredis-mock for this task only",
				"No, and tell it what to do instead…",
				"Stop claude and let codex finish alone",
			],
			recommended: 0,
			command: "pnpm add -D ioredis-mock",
			blockedBy: "never: add packages",
		});
		expect(events[0]).toMatchObject({ type: "task.question", taskId: "t0001", arm: "a2", actor: "claude" });
		expect(told).toEqual(["needs-answer upload-limits claude"]);
		// An answer from before it was asked, to another question, is not its answer.
		storeAnswer(queueDir, { taskId: "t0001", at: 1, answer: "no", question: "Something else?" });
		storeAnswer(queueDir, {
			taskId: "t0001",
			at: Date.now() + 1,
			answer: "Allow pnpm add -D ioredis-mock for this task only",
			choice: 1,
			question: question.text,
			arm: "claude",
		});
		const parked = await parking;
		expect(parked).toMatchObject({
			answered: { text: "Allow pnpm add -D ioredis-mock for this task only", choice: 1, action: "allow" },
		});
		expect(kept[1]).toBeUndefined();
		expect(events[1]).toMatchObject({ type: "task.answered", arm: "a2", choice: 1 });
		expect(told).toEqual(["needs-answer upload-limits claude", "observe upload-limits running"]);
	});

	it("reads a typed number or a choice's words, and free words as an answer", async () => {
		const answers: Array<{ answer: string; at: number; taskId: string }> = [];
		const theDesk = desk({ answers: () => answers });
		const first = theDesk.park({
			armId: "a1",
			agent: "claude",
			others: [],
			question,
			signal: new AbortController().signal,
		});
		await until(() => kept.length === 1);
		answers.push({ taskId: "t0001", at: Date.now() + 1, answer: "4" });
		expect(await first).toMatchObject({ answered: { text: "Stop claude", action: "stop", choice: 3 } });
		const second = theDesk.park({
			armId: "a1",
			agent: "claude",
			others: [],
			question,
			signal: new AbortController().signal,
		});
		await until(() => kept.length === 3);
		answers.push({ taskId: "t0001", at: Date.now() + 1, answer: "Use the Redis in the sandbox" });
		expect(await second).toMatchObject({ answered: { text: "Use the Redis in the sandbox", action: "answer" } });
	});

	it("closes itself when the arm must stop, or when nobody answers in time, and shows one question at a time", async () => {
		const stop = new AbortController();
		const theDesk = desk({ waitMs: 200 });
		const first = theDesk.park({
			armId: "a1",
			agent: "claude",
			others: ["codex"],
			question,
			signal: stop.signal,
			closeReason: () => "another attempt, a2, was proven first",
		});
		const second = theDesk.park({
			armId: "a3",
			agent: "relay",
			others: [],
			question: { ...question, text: "UTC?", source: "asked" },
			signal: new AbortController().signal,
		});
		await until(() => kept.length === 1);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// The second waits behind the first.
		expect(kept).toHaveLength(1);
		stop.abort();
		expect(await first).toEqual({ closed: "another attempt, a2, was proven first", aborted: true });
		expect(events.map((event) => event.type)).toEqual(["task.question", "task.question.closed"]);
		await until(() => kept.length === 3);
		expect(kept[2]?.text).toBe("UTC?");
		expect(await second).toEqual({ closed: "nobody answered within 1 min", aborted: false });
		expect(events.map((event) => event.type)).toEqual([
			"task.question",
			"task.question.closed",
			"task.question",
			"task.question.closed",
		]);
		expect(kept[3]).toBeUndefined();
	});

	it("parks at most three questions of one arm in an attempt", async () => {
		const theDesk = desk({ answers: () => [{ taskId: "t0001", at: Date.now() + 60_000, answer: "go on" }] });
		const signal = new AbortController().signal;
		for (let n = 0; n < 3; n++) {
			const parked = await theDesk.park({ armId: "a1", agent: "claude", others: [], question, signal });
			expect("answered" in parked).toBe(true);
		}
		expect(await theDesk.park({ armId: "a1", agent: "claude", others: [], question, signal })).toEqual({
			closed: "claude asked more than 3 questions in one attempt",
			aborted: false,
		});
	});

	it("runs the one command a person allowed, in the agent's copy, and says what came of it", async () => {
		const copy = join(root, "copy");
		mkdirSync(copy);
		const ran = await desk().allow("printf ok > allowed.txt && echo done", copy);
		expect(ran).toMatchObject({ exitCode: 0, command: "printf ok > allowed.txt && echo done" });
		expect(ran.output).toContain("done");
		expect(readFileSync(join(copy, "allowed.txt"), "utf8")).toBe("ok");
		expect(events[0]).toMatchObject({ type: "arm.command", actor: "relay", exitCode: 0 });
	});

	it("keeps the question on the queue's task by default, so the task reads needs-answer, and clears it after", async () => {
		const state = join(root, "state");
		const store = await QueueStore.init(state, {
			repo: { owner: "local", name: "repo", path: root },
			baseBranch: "main",
		});
		const added = (await store.addTask({ title: "Upload limits", brief: "Add upload limits" })).task;
		const theDesk = new QuestionDesk({
			queueDir: state,
			taskId: added.id,
			emit: () => undefined,
			pollMs: 10,
		});
		const parking = theDesk.park({
			armId: "a1",
			agent: "claude",
			others: [],
			question,
			signal: new AbortController().signal,
		});
		let task: Task | undefined;
		for (let n = 0; n < 200 && !task?.question; n++) {
			task = (await store.read()).tasks.find((each) => each.id === added.id);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const view = taskViewFromRecords({ task: { ...task!, status: "running" }, repo: { name: "repo" } });
		expect(view.state).toBe("needs-answer");
		expect(view.question).toMatchObject({
			text: question.text,
			arm: "claude",
			command: "pnpm add -D ioredis-mock",
			recommended: 0,
		});
		storeAnswer(state, { taskId: added.id, at: Date.now() + 1, answer: "1", arm: "claude" });
		expect(await parking).toMatchObject({ answered: { action: "answer", choice: 0 } });
		task = (await store.read()).tasks.find((each) => each.id === added.id);
		expect(task?.question).toBeUndefined();
	});
});

describe("the task's log and view of a parked question", () => {
	it("writes the question with its command and rule, the answer with its choice, and a question that closed", async () => {
		const root = mkdtempSync(join(tmpdir(), "qlog-"));
		try {
			let at = Date.UTC(2026, 9, 30, 9, 21);
			const writer = new TaskLogWriter(root, () => at);
			await writer.write({
				type: "meta.route",
				taskId: "t0001",
				arms: [
					{ id: "a1", harness: "codex" },
					{ id: "a2", harness: "claude-code" },
				],
			});
			await writer.write({ type: "arm.started", taskId: "t0001", arm: "a2", actor: "claude", model: "opus-5.5" });
			await writer.write({
				type: "task.question",
				taskId: "t0001",
				arm: "a2",
				text: "Can I run pnpm add -D ioredis-mock?",
				choices: ["No, find another way without it", "Stop claude and let codex finish alone"],
				recommended: 0,
				command: "pnpm add -D ioredis-mock",
				why: "mock Redis in the limit tests",
				blockedBy: "never: add packages",
			});
			at += 60_000;
			await writer.write({ type: "task.answered", taskId: "t0001", arm: "a2", answer: "No", choice: 0 });
			await writer.write({
				type: "task.question",
				taskId: "t0001",
				arm: "a2",
				text: "UTC?",
				choices: [],
			});
			await writer.write({
				type: "task.question.closed",
				taskId: "t0001",
				arm: "a2",
				reason: "another attempt, a1, was proven first",
			});
			const log = await readTaskLog(root, "t0001");
			expect(log.map((entry) => formatTaskLogLine(entry, { timeZone: "UTC" }))).toEqual([
				"0001  09:21  claude  start  opus-5.5",
				'0002  09:21  claude  asked  "Can I run pnpm add -D ioredis-mock?" pnpm add -D ioredis-mock · never: add packages',
				"0003  09:21  relay   state  needs-answer",
				'0004  09:22  you     answer "No"',
				"0005  09:22  relay   state  running",
				'0006  09:22  claude  asked  "UTC?"',
				"0007  09:22  relay   state  needs-answer",
				"0008  09:22  relay   closed question                        another attempt, a1, was proven first",
			]);
			const events = [...taskEventsOfLog(log)];
			const asked = events.find((event) => event.type === "task.question");
			expect(asked).toMatchObject({
				question: {
					command: "pnpm add -D ioredis-mock",
					blockedBy: "never: add packages",
					reason: "mock Redis in the limit tests",
					recommended: 0,
				},
			});
			expect(events.find((event) => event.type === "task.answered")).toMatchObject({ choice: 0 });
			const start: TaskView = {
				id: "t0001",
				name: "upload-limits",
				title: "Upload limits",
				repo: "repo",
				branch: "relay/upload-limits",
				state: "queued",
				requirements: [],
				arms: [],
				times: { createdAt: 0, updatedAt: 0 },
			};
			const view = reduceTaskEvents(start, events);
			// The closed question leaves the task worked again, with no question on it.
			expect(view.state).toBe("running");
			expect(view.question).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("a closed question only moves a task that waited on it", () => {
		const base: TaskView = {
			id: "t1",
			name: "t1",
			title: "t1",
			repo: "r",
			branch: "b",
			state: "needs-answer",
			phase: "said-done",
			requirements: [],
			arms: [],
			question: { text: "UTC?", choices: [] },
			times: { createdAt: 0, updatedAt: 0 },
		};
		const closed = applyTaskEvent(base, { type: "task.question.closed", taskId: "t1", at: 5, reason: "proven" });
		expect(closed).toMatchObject({ state: "running", phase: "said-done" });
		expect(closed.question).toBeUndefined();
		const proven = applyTaskEvent(
			{ ...base, state: "proven" },
			{ type: "task.question.closed", taskId: "t1", at: 5, reason: "x" },
		);
		expect(proven.state).toBe("proven");
	});
});

describe("arms that ask, with the fake Claude Code and Codex", () => {
	let root: string;
	let repo: string;
	let worktree: string;
	let home: string;
	let bin: string;
	let queueDir: string;
	let task: MetaTask;
	let events: ArmEvent[];

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "meta-ask-")));
		repo = join(root, "repo");
		home = join(root, "home");
		bin = join(root, "bin");
		queueDir = join(root, "queue");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		worktree = join(root, "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		task = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Add upload limits",
			baseCommit: await armBaseCommit(worktree),
			budgetUsd: 3,
		};
		events = [];
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	function env(extra: Record<string, string>): NodeJS.ProcessEnv {
		return {
			PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
			HOME: home,
			...extra,
		};
	}

	function prompts(name: string): string[] {
		const file = join(home, `${name}-ask-prompts.jsonl`);
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => (JSON.parse(line) as { prompt: string }).prompt);
	}

	function runWith(
		armEnv: NodeJS.ProcessEnv,
		extra: { watch?: ArmWatch; relay?: TaskRunner; waitMs?: number } = {},
	): { runArms: ReturnType<typeof createRunArms>; desk: QuestionDesk } {
		const desk = new QuestionDesk({
			queueDir,
			taskId: task.id,
			emit: (event) => events.push(event),
			setQuestion: async () => undefined,
			never: ["add packages"],
			pollMs: 10,
			...(extra.waitMs === undefined ? {} : { waitMs: extra.waitMs }),
			env: armEnv,
		});
		const request: RunRequest = {
			task: {
				id: task.id,
				title: "Add upload limits",
				brief: "Add upload limits",
				budgets: { turns: 3 },
			} as Task,
			cwd: worktree,
			attempt: 1,
			gates: ["test -f claude.txt"],
			signal: new AbortController().signal,
		};
		const runArms = createRunArms({
			dir: join(root, "arms"),
			drivers: {
				"claude-code": cliArmDriver({ harness: CLAUDE_CODE, env: armEnv, allowEnv: ["FAKE_*"] }),
				codex: cliArmDriver({ harness: CODEX, env: armEnv, allowEnv: ["FAKE_*"] }),
				...(extra.relay ? { relay: new RelayArmDriver({ request, runnerFor: () => extra.relay }) } : {}),
			},
			questions: desk,
			onEvent: (event) => events.push(event),
			...(extra.watch ? { watch: extra.watch } : {}),
		});
		return { runArms, desk };
	}

	const asked = () => events.filter((event) => event.type === "task.question");

	it("claude refused a command parks its question, codex keeps going, and the answer gives claude one more round", async () => {
		const { runArms } = runWith(env({ FAKE_CLAUDE_MODE: "ask", FAKE_CODEX_DELAY_MS: "300" }));
		const running = runArms(task, PROFILE, plan([arm("a1", "codex"), arm("a2", "claude-code")]));
		await until(() => asked().length === 1);
		expect(asked()[0]).toMatchObject({
			arm: "a2",
			actor: "claude",
			text: "Can I run pnpm add -D ioredis-mock?",
			command: "pnpm add -D ioredis-mock",
			why: "mock Redis in the limit tests",
			blockedBy: "never: add packages",
			recommended: 0,
			choices: [
				"No, find another way without it",
				"Allow pnpm add -D ioredis-mock for this task only",
				"No, and tell it what to do instead…",
				"Stop claude and let codex finish alone",
			],
		});
		// Nothing waits on it: codex finishes while claude's question is parked.
		await until(() => events.some((event) => event.type === "arm.ended" && event.arm === "a1"));
		expect(events.some((event) => event.type === "arm.ended" && event.arm === "a2")).toBe(false);
		// Parked, claude is not watched for silence, and its harness has stopped.
		storeAnswer(queueDir, { taskId: task.id, at: Date.now() + 1, answer: "Use the Redis already in the sandbox" });
		const [codex, claude] = await running;
		expect(codex?.ending).toBe("finished");
		expect(claude?.ending).toBe("finished");
		expect(claude?.diff).toContain("+++ b/claude.txt");
		expect(claude?.diff).toContain("+++ b/half.txt");
		expect(readFileSync(join(claude!.worktree, "claude.txt"), "utf8")).toBe(
			'after the answer: Their answer: "Use the Redis already in the sandbox"\n',
		);
		const told = prompts("claude");
		expect(told).toHaveLength(2);
		expect(told[0]).toContain(`Write ${QUESTION_FILE} at the root of your copy`);
		expect(told[0]).toContain("say never: add packages");
		expect(told[0]).not.toContain("No one will answer questions");
		expect(told[1]).toContain("You have already worked on this task");
		expect(told[1]).toContain('You asked the person: "Can I run pnpm add -D ioredis-mock?"');
		expect(events.filter((event) => event.type === "task.answered")).toHaveLength(1);
		expect(events.some((event) => event.type === "arm.stalled")).toBe(false);
	});

	it("a refusal Claude Code says only at its end is a question too", async () => {
		const { runArms } = runWith(env({ FAKE_CLAUDE_MODE: "ask-denials" }));
		const running = runArms(task, PROFILE, plan([arm("a1", "claude-code")]));
		await until(() => asked().length === 1);
		expect(asked()[0]).toMatchObject({ text: "Can I run pnpm add -D ioredis-mock?", choices: expect.any(Array) });
		storeAnswer(queueDir, { taskId: task.id, at: Date.now() + 1, answer: "1" });
		const [claude] = await running;
		expect(claude?.ending).toBe("finished");
		expect(prompts("claude")[1]).toContain('Their answer: "No, find another way without it"');
	});

	it("a question an arm wrote in QUESTION.md is parked, and the file never reaches its change", async () => {
		const { runArms } = runWith(env({ FAKE_CLAUDE_MODE: "ask-file" }));
		const running = runArms(task, PROFILE, plan([arm("a1", "claude-code")]));
		await until(() => asked().length === 1);
		expect(asked()[0]).toMatchObject({
			text: "UTC or the viewer's timezone?",
			choices: ["UTC", "The viewer's timezone", "Stop claude"],
			recommended: 0,
			why: "the export has no timezone column",
		});
		storeAnswer(queueDir, { taskId: task.id, at: Date.now() + 1, answer: "2" });
		const [claude] = await running;
		expect(claude?.diff).not.toContain(QUESTION_FILE);
		expect(existsSync(join(claude!.worktree, QUESTION_FILE))).toBe(false);
		expect(readFileSync(join(claude!.worktree, "claude.txt"), "utf8")).toContain("The viewer's timezone");
	});

	it("codex's approval request is parked, and allowing it runs exactly that command before codex goes on", async () => {
		const { runArms } = runWith(env({ FAKE_CODEX_MODE: "approval" }));
		const running = runArms(task, PROFILE, plan([arm("a1", "codex")]));
		await until(() => asked().length === 1);
		expect(asked()[0]).toMatchObject({
			actor: "codex",
			text: "Can I run printf ok > allowed.txt?",
			command: "printf ok > allowed.txt",
			why: "it needs a file only you can allow",
			choices: [
				"No, find another way without it",
				"Allow printf ok > allowed.txt for this task only",
				"No, and tell it what to do instead…",
				"Stop codex",
			],
		});
		storeAnswer(queueDir, { taskId: task.id, at: Date.now() + 1, answer: "2" });
		const [codex] = await running;
		expect(codex?.ending).toBe("finished");
		expect(codex?.diff).toContain("+++ b/allowed.txt");
		expect(codex?.diff).toContain("+++ b/codex.txt");
		const told = prompts("codex");
		expect(told[1]).toContain("They allowed `printf ok > allowed.txt` for this task only");
		expect(told[1]).toContain("Do not run it again.");
		expect(events.find((event) => event.type === "arm.command" && event.actor === "relay")).toMatchObject({
			command: "printf ok > allowed.txt",
			exitCode: 0,
		});
	});

	it("the question closes itself when another attempt is proven first, and the asking arm is superseded", async () => {
		const proven = new AbortController();
		const watch: ArmWatch = {
			stop: proven.signal,
			stopReason: () => "another attempt, a1, was proven first",
			finished: (attempt: FinishedAttempt) => {
				if (attempt.arm.id === "a1") proven.abort();
			},
		};
		const { runArms } = runWith(env({ FAKE_CLAUDE_MODE: "ask", FAKE_CODEX_DELAY_MS: "300" }), { watch });
		const [codex, claude] = await runArms(task, PROFILE, plan([arm("a1", "codex"), arm("a2", "claude-code")]));
		expect(codex?.ending).toBe("finished");
		expect(claude?.ending).toBe("superseded");
		expect(claude?.error).toContain("another attempt, a1, was proven first");
		expect(events.find((event) => event.type === "task.question.closed")).toMatchObject({
			arm: "a2",
			reason: "another attempt, a1, was proven first",
		});
		expect(events.some((event) => event.type === "task.answered")).toBe(false);
		expect(prompts("claude")).toHaveLength(1);
	});

	it("stop at the question ends the arm cancelled, with what it left", async () => {
		const { runArms } = runWith(env({ FAKE_CLAUDE_MODE: "ask" }));
		const running = runArms(task, PROFILE, plan([arm("a1", "claude-code")]));
		await until(() => asked().length === 1);
		storeAnswer(queueDir, { taskId: task.id, at: Date.now() + 1, answer: "4" });
		const [claude] = await running;
		expect(claude?.ending).toBe("cancelled");
		expect(claude?.error).toBe("a person stopped it at its question");
		expect(claude?.diff).toContain("+++ b/half.txt");
		expect(prompts("claude")).toHaveLength(1);
	});

	it("Relay's own agent asks through its brief, and goes on with the answer as its follow-up", async () => {
		class AskingRelay implements TaskRunner {
			readonly requests: RunRequest[] = [];
			async run(request: RunRequest): Promise<RunResult> {
				this.requests.push(request);
				if (!request.retry) {
					writeFileSync(join(request.cwd, QUESTION_FILE), "Question: UTC or the viewer's timezone?\n");
				} else {
					writeFileSync(join(request.cwd, "relay.txt"), `${request.retry.failure}\n`);
				}
				request.onCost?.(0.1);
				return {};
			}
		}
		const relay = new AskingRelay();
		const { runArms } = runWith(env({}), { relay });
		const running = runArms(task, PROFILE, plan([arm("a1", "relay")]));
		await until(() => asked().length === 1);
		expect(asked()[0]).toMatchObject({
			actor: "relay",
			text: "UTC or the viewer's timezone?",
			choices: ["Stop relay"],
		});
		storeAnswer(queueDir, { taskId: task.id, at: Date.now() + 1, answer: "UTC, always" });
		const [attempt] = await running;
		expect(attempt?.ending).toBe("finished");
		expect(relay.requests[0]?.task.brief).toContain(`Write ${QUESTION_FILE} at the root of your copy`);
		expect(attempt?.diff).not.toContain(QUESTION_FILE);
		expect(readFileSync(join(attempt!.worktree, "relay.txt"), "utf8")).toContain('Their answer: "UTC, always"');
	});

	it("without a desk, arms are told nobody will answer, as before", () => {
		const prompt = armPrompt(task, PROFILE, arm("a1", "claude-code"), "/w");
		expect(prompt).toContain("No one will answer questions");
		expect(prompt).not.toContain(QUESTION_FILE);
		const brief = armTask({ brief: "Do it", budgets: {} } as Task, arm("a1", "relay")).brief;
		expect(brief).toBe("Do it");
	});
});

describe("a parked question in a queue run with the meta-harness on", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "meta-ask-queue-")));
	});

	afterEach(() => {
		setMetaPart("route", undefined);
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	it("parks claude's question on the queue's task, reads `relay answer`'s line, and the task is proven", async () => {
		const repo = join(root, "repo");
		const stateDir = join(root, "state");
		const bin = join(root, "bin");
		const home = join(root, "home");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		mkdirSync(join(repo, ".relay"));
		writeFileSync(join(repo, ".relay", "config.toml"), '[rules]\nnever = ["add packages"]\n');
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		const store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		const commands: QueueCommands = { initialize: [], maintenance: [], gates: ["test -f claude.txt"] };
		const events = new RunEventLog(join(root, "run"), "run-1", Date.now, { queueDir: stateDir });
		const { task: added } = await store.addTask({
			title: "Upload limits",
			brief: "Add upload limits",
			budgets: { turns: 3, usd: 2 },
		});
		setMetaPart("route", () => async (task) => ({
			arms: [
				{ id: "a1", harness: "claude-code", model: "default", strategy: "direct", budgetUsd: 2, where: "local" },
			],
			budgetUsd: task.budgetUsd,
			reason: "one Claude Code arm, for the test",
		}));
		const told: string[] = [];
		const worked = queueRunnerFor({
			enabled: true,
			runner: { run: async () => ({ error: "the queue's own runner is not used here" }) },
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: () => undefined,
				worktreesDir: join(stateDir, "worktrees"),
				e2b: false,
				armEnv: ["FAKE_*"],
				env: {
					PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
					HOME: home,
					FAKE_CLAUDE_MODE: "ask",
				},
				questions: {
					pollMs: 20,
					notify: {
						notify: (transition) => told.push(`${transition.kind} ${transition.task} ${transition.agent}`),
						observe: (task, state) => told.push(`${task} ${state}`),
					},
				},
			}),
		});
		const run = runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
		});
		let waiting: Task | undefined;
		await until(() => {
			void store.read().then((queue) => {
				waiting = queue.tasks.find((task) => task.id === added.id && task.question !== undefined);
			});
			return waiting !== undefined;
		});
		const view = taskViewFromRecords({ task: waiting!, repo: { name: "repo" } });
		expect(view.state).toBe("needs-answer");
		expect(view.question).toMatchObject({
			text: "Can I run pnpm add -D ioredis-mock?",
			arm: "claude",
			blockedBy: "never: add packages",
			command: "pnpm add -D ioredis-mock",
		});
		// What `relay answer <task> 1` writes.
		storeAnswer(stateDir, {
			taskId: added.id,
			at: Date.now() + 1,
			answer: view.question!.choices[0]!.label,
			choice: 0,
			question: view.question!.text,
			arm: "claude",
		});
		await run;
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		expect(task?.question).toBeUndefined();
		expect(told).toEqual([`needs-answer ${added.slug} claude`, `${added.slug} running`]);
		const log = (await readTaskLog(stateDir, added.id)).map((entry) => formatTaskLogLine(entry));
		expect(log.some((line) => /claude {2}asked {2}"Can I run pnpm add -D ioredis-mock\?"/u.test(line))).toBe(true);
		expect(log.some((line) => line.includes('you     answer "No, find another way without it"'))).toBe(true);
		const states = log.filter((line) => line.includes(" state ")).map((line) => line.split(/\s+/u)[4]);
		expect(states).toEqual(["running", "needs-answer", "running", "proven"]);
	});
});
