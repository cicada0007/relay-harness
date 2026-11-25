/**
 * V1 of the redesign: the task verbs (`relay status`, `why`, `log`, `watch`, `answer`, `open`, `merge`, `diff`, `retry`,
 * `stop`, `lessons`), their slash commands, and the core help. The words are golden files under
 * `test/golden/task-verbs/`, rendered from the canvas fixtures of D-104 (`fixtures/task-views.ts`) at the canvas's
 * widths, 137 and 80 columns, so a change to what a person reads shows as a diff of plain text.
 */

import { describe, expect, it } from "vitest";
import { CORE_COMMAND_NAMES, formatTopLevelHelp, getCommandSpec } from "../src/cli/command-registry.js";
import { logLinesOfEvents, logLinesOfRecords } from "../src/cli/task-log.js";
import {
	matchTask,
	runTaskVerb,
	splitSlashArgs,
	TASK_SLASH_VERBS,
	type TaskBoard,
	type TaskDiff,
	type TaskLessons,
	type TaskVerb,
	type TaskVerbPorts,
} from "../src/cli/task-verbs.js";
import { boardOrder, type Clock, durationWords } from "../src/cli/task-words.js";
import {
	BUILTIN_SLASH_COMMANDS,
	getSlashCommandHelp,
	isBuiltinSlashCommandName,
	SLASH_COMMAND_SURFACE,
	TASK_SLASH_COMMAND_NAMES,
} from "../src/core/slash-commands.js";
import type { TaskAnswer } from "../src/core/tasks/answers.js";
import type { LoggedTaskEvent } from "../src/core/tasks/from-records.js";
import type { PlanUsage, TaskEvent, TaskView } from "../src/core/tasks/view.js";
import {
	issue214,
	issue224,
	issue229,
	issue230,
	PLAN_USAGE,
	pr231,
	RACE_START,
	UPLOAD_LIMITS_EVENTS,
	uploadLimitsProven,
	uploadLimitsQuestion,
	uploadLimitsRacing,
	uploadLimitsUnderstood,
	uploadLimitsVerifying,
} from "./fixtures/task-views.js";

const GOLDEN = "./golden/task-verbs";
const at = (minutes: number, seconds = 0) => RACE_START + minutes * 60_000 + seconds * 1000;

/** The canvas's times are UTC; the golden files read them so on every machine. */
const utcClock: Clock = (time, seconds) => new Date(time).toISOString().slice(11, seconds ? 19 : 16);

/** #219, queued from GitHub (T11): the queued row the fixtures do not have. */
const issue219: TaskView = {
	...uploadLimitsUnderstood,
	id: "219",
	name: "#219",
	title: "Dark mode flicker",
	branch: "relay/219",
	requirements: [],
	profile: { kind: "bug", difficulty: "medium" },
	times: { createdAt: at(-3), updatedAt: at(-3) },
};

/** Every state on one board: #230 asks, #214 stopped, PR #231 proven, #229 stalled, #224 waiting, #219 queued. */
const BOARD = [issue219, issue224, issue229, pr231, issue214, issue230];

interface Fake {
	ports: TaskVerbPorts;
	printed: string[];
	answers: TaskAnswer[];
	opened: string[];
	merged: string[];
	whenApproved: string[];
	retried: string[];
	stopped: string[];
	lessonCalls: string[];
	sleeps: number;
}

/**
 * Ports over fixtures. `boards` are what the repository looks like at each look: the first, then one more after each
 * sleep (the last one stays). `events` are the redesign's event stream, cut at each board's time.
 */
function fake(options: {
	boards: TaskView[][];
	events?: TaskEvent[];
	now?: number;
	width?: number;
	chat?: boolean;
	plain?: boolean;
	planUsage?: PlanUsage[];
	diff?: TaskDiff;
	lessons?: TaskLessons;
	running?: boolean;
	/** D-109: what `afterMerge` says Relay learned. */
	learned?: string[];
}): Fake {
	let step = 0;
	const state: Fake = {
		printed: [],
		answers: [],
		opened: [],
		merged: [],
		whenApproved: [],
		retried: [],
		stopped: [],
		lessonCalls: [],
		sleeps: 0,
		ports: undefined as unknown as TaskVerbPorts,
	};
	const boardAt = () => options.boards[Math.min(step, options.boards.length - 1)]!;
	const cutAt = () => Math.max(...boardAt().map((view) => view.times.updatedAt));
	state.ports = {
		print: (line) => state.printed.push(line),
		now: () => options.now ?? cutAt(),
		clock: utcClock,
		...(options.width === undefined ? {} : { width: options.width }),
		...(options.chat ? { chat: true } : {}),
		...(options.plain ? { plain: true } : {}),
		async board(): Promise<TaskBoard> {
			return {
				repo: "scriptonia",
				views: boardAt(),
				...(options.planUsage ? { planUsage: options.planUsage } : {}),
			};
		},
		async logLines(taskId) {
			const until = cutAt();
			return logLinesOfEvents((options.events ?? []).filter((event) => event.at <= until)).filter(
				(line) => taskId === undefined || line.taskId === taskId,
			);
		},
		async storeAnswer(answer) {
			state.answers.push(answer);
		},
		openUrl: (url) => state.opened.push(url),
		async merge(view) {
			state.merged.push(view.id);
			return { base: "main", sha: "9d2f4b7e1c0a" };
		},
		async mergeWhenApproved(view) {
			state.whenApproved.push(view.id);
		},
		...(options.learned ? { afterMerge: async () => options.learned ?? [] } : {}),
		async diff() {
			return options.diff;
		},
		async retry(view) {
			state.retried.push(view.id);
			return { try: "second try" };
		},
		async stopTask(view) {
			state.stopped.push(view.id);
			return options.running ? "end-of-turn" : "now";
		},
		async snapshot() {
			state.printed.push("(queue runnable)");
			return 0;
		},
		async lessons() {
			return options.lessons ?? { proposed: [], active: [] };
		},
		async acceptLesson(id, text) {
			state.lessonCalls.push(`accept ${id}${text ? ` ${text}` : ""}`);
			return `Accepted ${id}.`;
		},
		async removeLesson(id) {
			state.lessonCalls.push(`remove ${id}`);
			return `Removed ${id}.`;
		},
		async sleep() {
			state.sleeps++;
			step++;
		},
	};
	return state;
}

async function run(
	verb: TaskVerb,
	args: string[],
	options: Parameters<typeof fake>[0],
): Promise<Fake & { code: number }> {
	const state = fake(options);
	const code = await runTaskVerb(verb, args, state.ports);
	return { ...state, code };
}

function text(lines: readonly string[]): string {
	return `${lines.join("\n")}\n`;
}

function widest(lines: readonly string[]): number {
	return Math.max(...lines.map((line) => [...line].length));
}

describe("relay status (T11, M02)", () => {
	it("shows every state, the ones that need you first, with the command that moves each on", async () => {
		const { printed, code } = await run("status", [], {
			boards: [BOARD],
			now: RACE_START,
			width: 137,
			planUsage: PLAN_USAGE,
		});
		expect(code).toBe(0);
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/status-137.txt`);
		expect(widest(printed)).toBeLessThanOrEqual(137);
	});

	it("fits 80 columns: the command drops first, and nothing wraps (T23)", async () => {
		const { printed } = await run("status", [], {
			boards: [BOARD],
			now: RACE_START,
			width: 80,
			planUsage: PLAN_USAGE,
		});
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/status-80.txt`);
		expect(widest(printed)).toBeLessThanOrEqual(80);
	});

	it("shows two agents racing, with what each used of its 5-hour window (C04)", async () => {
		const { printed } = await run("status", [], { boards: [[uploadLimitsRacing, issue219]], width: 137 });
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/status-racing.txt`);
	});

	it("says how to start when there are no tasks", async () => {
		const { printed } = await run("status", [], { boards: [[]], now: RACE_START });
		expect(printed).toEqual([
			"scriptonia · 0 running",
			"",
			'No tasks here yet. Hand one to Relay: relay queue add "<what to do>"',
		]);
	});

	it("prints the views in board order with --json", async () => {
		const { printed } = await run("status", ["--json"], { boards: [BOARD], planUsage: PLAN_USAGE });
		const parsed = JSON.parse(printed.join("\n")) as { repo: string; tasks: TaskView[]; planUsage: PlanUsage[] };
		expect(parsed.repo).toBe("scriptonia");
		expect(parsed.tasks.map((task) => task.name)).toEqual(boardOrder(BOARD).map((view) => view.name));
		expect(parsed.tasks.map((task) => task.state)).toEqual([
			"needs-answer",
			"stopped",
			"proven",
			"running",
			"waiting",
			"queued",
		]);
		expect(parsed.planUsage).toEqual(PLAN_USAGE);
	});

	it("refuses outside a repository, in plain words", async () => {
		const state = fake({ boards: [[]] });
		state.ports.board = async () => undefined;
		await expect(runTaskVerb("status", [], state.ports)).rejects.toThrow(/^Not a repo, so there are no tasks here/u);
	});
});

describe("relay why (T17)", () => {
	it("says which agents, why codex was picked, what it used and what was not verified (C08)", async () => {
		const { printed } = await run("why", ["231"], { boards: [BOARD] });
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/why-231.txt`);
		expect(widest(printed)).toBeLessThanOrEqual(137);
	});

	it("says why nothing was picked when the task stopped, and what gets it proven (C10)", async () => {
		const { printed } = await run("why", ["#214"], { boards: [BOARD] });
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/why-214.txt`);
	});

	it("says nothing is picked while the agents are still working (C04)", async () => {
		const { printed } = await run("why", ["upload-limits"], { boards: [[uploadLimitsRacing]] });
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/why-racing.txt`);
	});

	it("prints the task's records with --json", async () => {
		const { printed } = await run("why", ["231", "--json"], { boards: [BOARD] });
		expect(JSON.parse(printed.join("\n"))).toEqual({ task: JSON.parse(JSON.stringify(pr231)) });
	});
});

describe("relay log", () => {
	it("prints every line of the race, with the checks' exit codes (C04 → C08)", async () => {
		const { printed } = await run("log", ["upload-limits"], {
			boards: [[pr231]],
			events: UPLOAD_LIMITS_EVENTS,
		});
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/log-upload-limits.txt`);
		expect(printed).toContain("09:22:05  codex   ✓ pnpm test  exit 0 · 419 passed · 0 failed · 41.0s");
	});

	it("gives each command line its exit code in --json", async () => {
		const { printed } = await run("log", ["upload-limits", "--json"], {
			boards: [[pr231]],
			events: UPLOAD_LIMITS_EVENTS,
		});
		const parsed = JSON.parse(printed.join("\n")) as { task: string; lines: Array<{ text: string; exit?: number }> };
		expect(parsed.task).toBe("upload-limits");
		expect(parsed.lines.find((line) => line.text.startsWith("✓ pnpm test"))?.exit).toBe(0);
		expect(parsed.lines.filter((line) => line.exit !== undefined).length).toBe(2);
	});

	it("reads today's run logs: tries, the agents chosen, every check command and its exit code", () => {
		const records: LoggedTaskEvent[] = [
			{
				type: "attempt.started",
				taskId: "t0001",
				ts: "2026-10-25T09:14:00.000Z",
				attempt: 1,
				branch: "relay/x",
				base: "main",
			},
			{
				type: "meta.route",
				taskId: "t0001",
				ts: "2026-10-25T09:14:01.000Z",
				kind: "feature",
				difficulty: "hard",
				arms: [
					{ id: "a1", harness: "codex", model: "openai-codex/gpt-6.1-sol" },
					{ id: "a2", harness: "claude-code", model: "anthropic/opus-5.5" },
				],
			},
			{
				type: "meta.proven",
				taskId: "t0001",
				ts: "2026-10-25T09:23:04.000Z",
				arm: "a1",
				reason: "all checks passed",
			},
			{
				type: "attempt.finished",
				taskId: "t0001",
				ts: "2026-10-25T09:23:30.000Z",
				attempt: 1,
				outcome: "verified",
				gates: [
					{ command: "pnpm test", exitCode: 0, timedOut: false, durationMs: 41_000 },
					{ command: "pnpm lint", exitCode: 1, timedOut: false, durationMs: 2_500 },
				],
			},
			{ type: "task.parked", taskId: "t0002", ts: "2026-10-25T09:24:00.000Z", reason: "not this task" },
		];
		expect(logLinesOfRecords(records, "t0001").map((line) => [line.who ?? "", line.text, line.exit])).toEqual([
			["", "first try started on relay/x from main", undefined],
			["", "agents chosen: codex (gpt-6.1-sol), claude (opus-5.5) · feature · hard", undefined],
			["codex", "proven ✓ · all checks passed", undefined],
			["", "first try ended: verified", undefined],
			["", "$ pnpm test  exit 0 · 41.0s", 0],
			["", "$ pnpm lint  exit 1 · 2.5s", 1],
		]);
		expect(logLinesOfRecords(records).map((line) => line.taskId)).toContain("t0002");
	});
});

describe("relay watch", () => {
	it("follows the race until upload-limits is proven, then names the next commands", async () => {
		const { printed, sleeps, code } = await run("watch", ["upload-limits"], {
			boards: [[uploadLimitsRacing], [uploadLimitsVerifying], [uploadLimitsProven]],
			events: UPLOAD_LIMITS_EVENTS,
			width: 137,
		});
		expect(code).toBe(0);
		expect(sleeps).toBe(2);
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/watch-upload-limits.txt`);
		expect(printed.at(-1)).toBe(
			"✓ upload-limits done · tests pass · by codex · relay diff upload-limits · relay merge upload-limits",
		);
	});

	it("stops at once on a task that needs an answer, and says how to answer it", async () => {
		const { printed, sleeps } = await run("watch", ["230"], { boards: [BOARD], now: RACE_START });
		expect(sleeps).toBe(0);
		expect(printed.at(-1)).toBe(
			"? #230 claude asks: Should exported dates use UTC or the viewer's timezone? · relay answer 230 <answer>",
		);
	});

	it("follows every running task without a name, and ends when none is running", async () => {
		const done = {
			...issue229,
			state: "proven" as const,
			phase: undefined,
			times: { ...issue229.times, updatedAt: at(1) },
		};
		const { printed, sleeps } = await run("watch", [], {
			boards: [
				[issue229, issue219],
				[done, issue219],
			],
			now: RACE_START,
		});
		expect(sleeps).toBe(1);
		expect(printed.at(-1)).toBe("Nothing is running in scriptonia; 1 queued, and relay queue run starts them.");
	});

	it("adds M01's plain state lines when output is not a live terminal: one per change, no spinner", async () => {
		const { printed } = await run("watch", ["upload-limits"], {
			boards: [[uploadLimitsRacing], [uploadLimitsVerifying], [uploadLimitsProven]],
			events: UPLOAD_LIMITS_EVENTS,
			width: 137,
			plain: true,
		});
		const states = printed.filter((line) => /^\d\d:\d\d:\d\d upload-limits /u.test(line));
		expect(states.map((line) => line.split(" ").slice(1, 4).join(" "))).toEqual([
			"upload-limits codex running",
			"upload-limits codex verifying",
			"upload-limits codex proven",
		]);
		expect(states[0]).toMatch(/ running \d+(h\d\dm|m\d\ds|s)$/u);
		expect(states.join("\n")).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
		expect(states[0]).toMatch(/^09:18:12 /u);
	});

	it("prints what is there in the chat, and says how to follow it from a shell", async () => {
		const { printed, sleeps } = await run("watch", ["upload-limits"], {
			boards: [[uploadLimitsRacing]],
			events: UPLOAD_LIMITS_EVENTS,
			chat: true,
		});
		expect(sleeps).toBe(0);
		expect(printed.at(-1)).toBe("To follow it as it happens, run relay watch upload-limits in a shell.");
	});

	it("prints one JSON object a line with --json", async () => {
		const { printed } = await run("watch", ["upload-limits", "--json"], {
			boards: [[uploadLimitsRacing], [uploadLimitsProven]],
			events: UPLOAD_LIMITS_EVENTS,
		});
		const objects = printed.map((line) => JSON.parse(line) as { type: string; task?: TaskView });
		expect(objects.every((object) => object.type === "log" || object.type === "state")).toBe(true);
		expect(objects.at(-1)).toMatchObject({ type: "state", task: { state: "proven" } });
	});
});

describe("relay answer", () => {
	it("keeps the answer for the agent that asked (C06), and a choice's number picks the choice", async () => {
		const { printed, answers } = await run("answer", ["upload-limits", "1"], {
			boards: [[uploadLimitsQuestion]],
			now: at(7, 30),
		});
		expect(answers).toEqual([
			{
				taskId: "upload-limits",
				at: at(7, 30),
				answer: "No, use the Redis that's already in the sandbox",
				choice: 0,
				question: "Can I run pnpm add -D ioredis-mock?",
				arm: "claude",
			},
		]);
		expect(printed).toEqual([
			`Answered upload-limits: "No, use the Redis that's already in the sandbox". claude picks it up from here.`,
		]);
	});

	it("keeps words as they are typed", async () => {
		const { answers, printed } = await run("answer", ["230", "UTC,", "and", "say", "so"], {
			boards: [BOARD],
			now: at(0),
		});
		expect(answers[0]).toMatchObject({ taskId: "230", answer: "UTC, and say so", question: expect.any(String) });
		expect(answers[0]).not.toHaveProperty("choice");
		expect(printed[0]).toBe(`Answered #230: "UTC, and say so". claude picks it up from here.`);
	});

	it("keeps an answer for a task with no question waiting, and says so", async () => {
		const { answers, printed } = await run("answer", ["214", "try webkit"], { boards: [BOARD], now: at(0) });
		expect(answers[0]).toEqual({ taskId: "214", at: at(0), answer: "try webkit" });
		expect(printed[0]).toBe(
			`#214 has no question waiting, so the answer "try webkit" is kept for the next one it asks.`,
		);
	});

	it("needs a task and some words", async () => {
		await expect(run("answer", ["230"], { boards: [BOARD] })).rejects.toThrow(
			"Usage: relay answer <task> <text> [--json]",
		);
	});
});

describe("relay open, merge, diff, retry and stop", () => {
	it("opens the pull request, named by its number", async () => {
		const { printed, opened } = await run("open", ["#231"], { boards: [BOARD] });
		expect(opened).toEqual(["https://github.com/scriptonia/scriptonia/pull/231"]);
		expect(printed).toEqual(["Opened PR #231  https://github.com/scriptonia/scriptonia/pull/231"]);
	});

	it("refuses to open what has no pull request", async () => {
		await expect(run("open", ["214"], { boards: [BOARD] })).rejects.toThrow(
			"#214 has no pull request yet: it is stopped. A pull request opens once it is done and its tests pass.",
		);
	});

	it("merges only a proven task's pull request (C12)", async () => {
		const { printed, merged } = await run("merge", ["231"], { boards: [BOARD] });
		expect(merged).toEqual(["upload-limits"]);
		expect(printed).toEqual(["✓ Merged PR #231 · Per-user rate limit on POST /api/upload · squash into main"]);
		await expect(run("merge", ["230"], { boards: [BOARD] })).rejects.toThrow(
			"#230 is needs-answer, not done, so Relay won't merge it. relay why 230 says where it is.",
		);
	});

	it("P4: never merges before the reviewer approves; GitHub merges it once they do", async () => {
		const waiting: TaskView = { ...pr231, proof: { ...pr231.proof!, level: "L2", approver: "@api-team" } };
		const { printed, merged, whenApproved } = await run("merge", ["231"], { boards: [[waiting]] });
		expect(merged).toEqual([]);
		expect(whenApproved).toEqual(["upload-limits"]);
		expect(printed).toEqual([
			"● PR #231 is waiting on @api-team. Relay will merge it when they approve and CI is green.",
		]);
		const approved: TaskView = { ...waiting, proof: { ...waiting.proof!, level: "L3" } };
		expect((await run("merge", ["231"], { boards: [[approved]] })).merged).toEqual(["upload-limits"]);
	});

	it("says what Relay learned from the merge, after it (D-109)", async () => {
		const learned = [
			"Recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine",
			'Lesson proposed · from your edit to PR #231: "Put numeric limits in config/limits.ts, not inline."',
		];
		const { printed } = await run("merge", ["231"], { boards: [BOARD], learned });
		expect(printed).toEqual([
			"✓ Merged PR #231 · Per-user rate limit on POST /api/upload · squash into main",
			...learned,
		]);
	});

	it("drops a lesson, and accepts one in new words", async () => {
		const lessons: TaskLessons = {
			proposed: [{ id: "repo:l-1", text: '"Put numeric limits in config/limits.ts."' }],
			active: [{ id: "repo:l-2", text: '"Use lib/redis."' }],
		};
		expect((await run("lessons", ["drop", "2"], { boards: [[]], lessons })).lessonCalls).toEqual(["remove repo:l-2"]);
		expect(
			(await run("lessons", ["accept", "1", "Limits", "go", "in", "config."], { boards: [[]], lessons }))
				.lessonCalls,
		).toEqual(["accept repo:l-1 Limits go in config."]);
	});

	it("shows the change against the base", async () => {
		const diff: TaskDiff = {
			branch: "relay/upload-limits",
			base: "main",
			files: [
				{ path: "src/middleware/rateLimit.ts", added: 41, removed: 0 },
				{ path: "src/routes/upload.ts", added: 5, removed: 2 },
				{ path: "tests/api/upload.limit.test.ts", added: 24, removed: 0 },
				{ path: "config/limits.ts", added: 4, removed: 0 },
			],
			patch: "diff --git a/config/limits.ts b/config/limits.ts\n+export const LIMITS = { uploadPerMinute: 10 };\n",
		};
		const { printed } = await run("diff", ["upload-limits"], { boards: [[uploadLimitsProven]], diff });
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/diff-upload-limits.txt`);
		await expect(run("diff", ["219"], { boards: [[issue219]] })).rejects.toThrow(
			"#219 has no work to show yet: relay/219 has no commits of its own.",
		);
	});

	it("runs a stopped task again, and only a stopped one", async () => {
		const { printed, retried } = await run("retry", ["214"], { boards: [BOARD] });
		expect(retried).toEqual(["214"]);
		expect(printed).toEqual(["#214 is back in the queue for its second try  Login loops on Safari"]);
		await expect(run("retry", ["231"], { boards: [BOARD] })).rejects.toThrow(
			"upload-limits is already done; there is nothing to retry.",
		);
		const removed = { ...issue214, stop: { cause: "taken off the queue by hand", whose: "you" as const } };
		await expect(run("retry", ["214"], { boards: [[removed]] })).rejects.toThrow(
			'#214 was taken off the queue, so it does not run again. Hand it to Relay anew: relay queue add "Login loops on Safari"',
		);
	});

	it("retry --limit raises a spend-limit stop's limit before the retry (D-118, 20 Nov 2026)", async () => {
		const atLimit: TaskView = {
			...issue214,
			stop: {
				cause: "It reached its $0.50 spend limit",
				whose: "you",
				kind: "spend-limit",
				next: "relay retry 214 --limit 1.50",
			},
		};
		const state = fake({ boards: [[atLimit]] });
		const raised: Array<[string, number]> = [];
		state.ports.raiseLimit = async (view, usd) => {
			raised.push([view.id, usd]);
			return usd;
		};
		expect(await runTaskVerb("retry", ["214", "--limit", "1.50"], state.ports)).toBe(0);
		expect(raised).toEqual([["214", 1.5]]);
		expect(state.printed).toEqual([
			"#214's spend limit on Relay's models is now $1.50. Other tasks keep theirs.",
			"#214 is back in the queue for its second try  Login loops on Safari",
		]);
		// 23 Nov 2026: --no-limit takes this task's limit off (the gateway's ceiling, said as no limit).
		state.printed.length = 0;
		expect(await runTaskVerb("retry", ["214", "--no-limit"], state.ports)).toBe(0);
		expect(raised).toEqual([
			["214", 1.5],
			["214", 10_000],
		]);
		expect(state.printed[0]).toBe(
			"#214 has no spend limit on Relay's models now; your credits still stop it at zero. Other tasks keep theirs.",
		);
		await expect(runTaskVerb("retry", ["214", "--limit", "2", "--no-limit"], state.ports)).rejects.toThrow(
			"Give --limit or --no-limit, not both.",
		);
		await expect(runTaskVerb("stop", ["214", "--no-limit"], state.ports)).rejects.toThrow(
			"--no-limit goes with retry only.",
		);
		// Only a spend-limit stop has a limit to raise.
		const other = fake({ boards: [BOARD] });
		other.ports.raiseLimit = state.ports.raiseLimit;
		await expect(runTaskVerb("retry", ["214", "--limit", "1.50"], other.ports)).rejects.toThrow(
			"#214 did not stop at a spend limit on Relay's models, so it has no limit to raise.",
		);
		await expect(runTaskVerb("retry", ["214", "--limit", "lots"], state.ports)).rejects.toThrow(
			"--limit takes an amount in dollars",
		);
	});

	it("in the chat, a retry starts the queue's run too, as the task card's Y does", async () => {
		for (const answer of ["started", "already-running"] as const) {
			const state = fake({ boards: [BOARD], chat: true });
			const order: string[] = [];
			const retry = state.ports.retry.bind(state.ports);
			state.ports.retry = async (view) => {
				order.push("retry");
				return retry(view);
			};
			state.ports.startRun = async () => {
				order.push("run");
				return answer;
			};
			expect(await runTaskVerb("retry", ["214"], state.ports)).toBe(0);
			expect(order).toEqual(["retry", "run"]);
			expect(state.printed).toEqual([
				answer === "started"
					? "Started #214 again for its second try · attached to this chat · /watch #214  Login loops on Safari"
					: "Started #214 again for its second try · the run already working this repo's queue took it · /watch #214  Login loops on Safari",
			]);
		}
		const json = fake({ boards: [BOARD], chat: true });
		json.ports.startRun = async () => "started";
		await runTaskVerb("retry", ["214", "--json"], json.ports);
		expect(JSON.parse(json.printed.join("\n"))).toEqual({
			task: "214",
			state: "running",
			try: "second try",
			run: "started",
		});
	});

	it("stops a running task at the end of its turn, its branch kept", async () => {
		const { printed, stopped } = await run("stop", ["upload-limits"], {
			boards: [[uploadLimitsRacing]],
			running: true,
		});
		expect(stopped).toEqual(["upload-limits"]);
		expect(printed).toEqual([
			"Stopping upload-limits: each agent stops at the end of its turn, and its branch is kept.",
		]);
		await expect(run("stop", ["214"], { boards: [BOARD] })).rejects.toThrow(
			"#214 is already stopped; nothing is working on it.",
		);
	});

	it("names no task it cannot find, and says where the list is", async () => {
		await expect(run("why", ["999"], { boards: [BOARD] })).rejects.toThrow(
			'No task "999" in scriptonia. relay status lists them.',
		);
	});
});

describe("relay lessons (T16)", () => {
	const lessons: TaskLessons = {
		proposed: [
			{
				id: "p-1",
				text: '"Put numeric limits in config/limits.ts, not inline."',
				source: "from your edit to PR #231 · src/middleware/rateLimit.ts:16",
			},
		],
		active: [
			{ id: "memory:tests_location", text: "Tests live next to the route: tests/api/<route>.test.ts." },
			{ id: "memory:validation", text: "Prefer zod for request validation; don't hand-roll checks." },
		],
	};

	it("lists proposed lessons first, numbered, then the active ones", async () => {
		const { printed } = await run("lessons", [], { boards: [[]], lessons });
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/lessons.txt`);
	});

	it("accepts a proposed one and removes an active one, by number", async () => {
		const accepted = await run("lessons", ["accept", "1"], { boards: [[]], lessons });
		expect(accepted.lessonCalls).toEqual(["accept p-1"]);
		const removed = await run("lessons", ["remove", "3"], { boards: [[]], lessons });
		expect(removed.lessonCalls).toEqual(["remove memory:validation"]);
		await expect(run("lessons", ["accept", "2"], { boards: [[]], lessons })).rejects.toThrow(
			"Lesson 2 is already active; only a proposed lesson waits to be accepted.",
		);
	});
});

describe("naming a task", () => {
	it("takes its id, its name, its issue number, its pull request's number or its branch", () => {
		expect(matchTask(BOARD, "upload-limits")?.id).toBe("upload-limits");
		expect(matchTask(BOARD, "#214")?.id).toBe("214");
		expect(matchTask(BOARD, "214")?.id).toBe("214");
		expect(matchTask(BOARD, "231")?.id).toBe("upload-limits");
		expect(matchTask(BOARD, "PR #231")?.id).toBe("upload-limits");
		expect(matchTask(BOARD, "relay/224")?.id).toBe("224");
		expect(matchTask(BOARD, "nothing")).toBeUndefined();
	});

	it("splits a slash command's words the way a shell would", () => {
		expect(splitSlashArgs(`230 "UTC, please" 'and more'`)).toEqual(["230", "UTC, please", "and more"]);
		expect(splitSlashArgs("")).toEqual([]);
	});

	it("says durations the way rows do", () => {
		expect([41_000, 461_000, 3_720_000].map(durationWords)).toEqual(["41s", "7m 41s", "1h 02m"]);
	});
});

describe("the same verbs in the chat (C11, T18)", () => {
	it("registers /why /log /watch /answer /retry /stop /diff /merge /status /lessons", () => {
		expect([...TASK_SLASH_COMMAND_NAMES].sort()).toEqual([...TASK_SLASH_VERBS].sort());
		for (const name of TASK_SLASH_VERBS) {
			expect(isBuiltinSlashCommandName(name), `/${name}`).toBe(true);
			// Decision 20: every task verb but /lessons is on the command set; /lessons is under /help all.
			const help = getSlashCommandHelp();
			const listed = [...help.more, ...help.surfaced.flatMap((group) => group.commands)].map((row) => row.name);
			expect(listed).toContain(name);
			expect(SLASH_COMMAND_SURFACE.some((row) => row.name === name)).toBe(name !== "lessons");
		}
	});

	it("keeps every slash command there was, on the command set of decision 20", () => {
		const names = BUILTIN_SLASH_COMMANDS.map((command) => command.name);
		for (const name of [
			"new",
			"resume",
			"rewind",
			"compact",
			"usage",
			"login",
			"help",
			"quit",
			"copy",
			"logs",
			"keys",
		]) {
			expect(names, `/${name}`).toContain(name);
		}
		expect(isBuiltinSlashCommandName("export")).toBe(true);
		expect(SLASH_COMMAND_SURFACE).toHaveLength(25);
	});

	it("runs a verb with the chat's print, and never follows", async () => {
		const { printed, sleeps } = await run("status", [], { boards: [BOARD], now: RACE_START, chat: true });
		expect(sleeps).toBe(0);
		expect(printed[0]).toBe("scriptonia · 1 running · 3 need you");
	});
});

describe("relay help (core verbs first)", () => {
	it("shows the core commands (a task's life, then login, doctor, update) and says where everything else is", async () => {
		const help = formatTopLevelHelp();
		await expect(`${help}\n`).toMatchFileSnapshot(`${GOLDEN}/help.txt`);
		expect(CORE_COMMAND_NAMES).toHaveLength(11);
		const commands = help.split("Commands:\n")[1]!.split("\n\n")[0]!.split("\n");
		expect(commands.map((line) => line.trim().split(/\s+/u)[0])).toEqual([...CORE_COMMAND_NAMES]);
		expect(help).toContain("relay help --all");
		// The first line is the website's tagline, as every help has begun; the rest fits 80 columns.
		expect(widest(help.split("\n").slice(1))).toBeLessThanOrEqual(80);
		expect(help.split("\n").length).toBeLessThanOrEqual(24);
	});

	it("lists every command and option under --all, the new verbs and the service among them", () => {
		const all = formatTopLevelHelp({ all: true });
		for (const name of [
			"log",
			"why",
			"watch",
			"answer",
			"open",
			"merge",
			"diff",
			"retry",
			"stop",
			"resume",
			"status",
			"service",
			"snapshot",
			"lessons",
			"shutdown",
		]) {
			expect(all, name).toMatch(new RegExp(`\\n {2}${name}\\s`, "u"));
		}
		expect(all).toContain("Run options:");
		expect(getCommandSpec(["service", "status"])?.usage).toBe("service status [--json]");
		expect(getCommandSpec(["status"])?.summary).toMatch(/^Show this repository's tasks/u);
	});
});
