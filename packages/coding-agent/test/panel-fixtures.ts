/**
 * DASH-04: the run logs DASHBOARD §14 asks the panel to be tested on, made in the test rather than committed.
 *
 * Each record has the shape the engine writes it in:
 * - `RunEventLog.append` (packages/supervisor/src/events.ts) puts `ts` and `run` before the event;
 * - the supervisor's `emit` adds the task to a task's records, and an attempt's own records (`attempt.progress`,
 *   `attempt.stuck`, `attempt.viability`, `attempt.handoff`) carry its task and attempt (supervisor.ts, `runAgent`);
 * - an attempt ends with `attempt.finished` as `attemptFinished` builds it, then `task.verified`, `task.retry` or
 *   `task.parked`; a run opens with `run.started` and closes with `run.finished` (cli/queue-command.ts);
 * - since DASH-07 an attempt's `attempt.progress` carries its tokens so far by bucket, and its `attempt.finished` and
 *   attempt record carry its tokens, as `QueueTaskRunner` reports them; a plan with `recordsTokens: false` writes an
 *   attempt as a log from before then did, or one resumed from a checkpoint written before then.
 * Nothing is random and no clock is read, so the same call writes the same bytes.
 *
 * DASHBOARD §14 also asks for compactions and subagents. Both happen inside an attempt's agent session, and the run
 * log, which is all the panel reads, has no record of either: a compaction leaves the turns counting on, and a
 * subagent's spend is added to the turn that launched it (`AttemptSpend`, core/queue/task-runner.ts). The fixtures put
 * them there. The "reset" is a fresh session after a stuck one (D-43): `attempt.stuck`, `attempt.viability`, then
 * `attempt.handoff`, with the turns carrying on.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AttemptOutcome,
	type AttemptRecord,
	addTokens,
	NO_TOKENS,
	QueueStore,
	type TaskStatus,
	type TokenBuckets,
} from "@relay/supervisor";
import type { PanelBudget, PanelEvent } from "../src/panel/api-types.js";

/** Where every fixture's clock starts: a fixed time, so the logs never depend on when the test runs. */
export const FIXTURE_START = Date.UTC(2026, 8, 18, 8, 0, 0);

const WORKER = "p/worker";
const DECIDER = "p/decider";
const GATES = ["npm test", "npm run lint"];

/**
 * What a fixture's turn reads and writes unless its plan says otherwise, by bucket (DASH-07): a long context read
 * mostly from the prompt cache, a little fresh input, and a cache write for what the turn added.
 */
export const TURN_TOKENS: Readonly<TokenBuckets> = Object.freeze({
	input: 1_200,
	output: 300,
	cacheRead: 8_000,
	cacheWrite: 500,
});

/** What one attempt does, turn by turn, and how it ends. */
export interface AttemptPlan {
	taskId: string;
	attempt: number;
	/** The worker model its attempt starts on; p/worker unless given. */
	model?: string;
	turns: number;
	/** Model spend per turn, in millionths of a US dollar, so sums are exact until they are written as dollars. */
	turnMicros: number;
	/** Spend added to a turn beyond its own, in millionths: the subagents that turn launched. */
	extraMicros?: Record<number, number>;
	/** Tokens per turn, by bucket; TURN_TOKENS unless given. */
	turnTokens?: TokenBuckets;
	/** Tokens added to a turn beyond its own: its subagents', which land on the turn that launched them, as their spend does. */
	extraTokens?: Record<number, TokenBuckets>;
	/**
	 * Writes the attempt's tokens on its progress, its `attempt.finished` and its record, as the engine does since
	 * DASH-07; false writes none, as a log from before then, or an attempt resumed from an older checkpoint.
	 */
	recordsTokens?: boolean;
	/** Tool calls in a turn; one by default. */
	toolCalls?: Record<number, number>;
	/** After this turn the session is found stuck and a fresh one carries on (D-43). */
	resetAfter?: number;
	outcome: AttemptOutcome;
	budget?: PanelBudget;
	/** What the supervisor does next; `interrupted` is a run stopped mid-attempt, whose task goes back to the queue. */
	next: "verified" | "retry" | "parked" | "interrupted";
	detail?: string;
	failingCommand?: string;
	/** Records the turns on `attempt.finished`; false for a run stopped mid-attempt, whose record has none. */
	recordsTurns?: boolean;
}

/** A queue task as a fixture leaves it in `queue.json`. */
export interface FixtureTask {
	id: string;
	title: string;
	status: TaskStatus;
	budgets: { turns: number; usd?: number };
	maxAttempts: number;
	history: AttemptRecord[];
	parkedReason?: string;
}

export interface RunFixture {
	name: string;
	/** `owner/name` under the supervisor home. */
	queueKey: string;
	runId: string;
	events: PanelEvent[];
	tasks: FixtureTask[];
}

/** Writes one queue run's records the way the supervisor does, and keeps its tasks' attempt records. */
export class RunWriter {
	readonly events: PanelEvent[] = [];
	private at: number;
	/** What the run spent, summed as the supervisor sums it: each attempt, then each Decider call, as it is paid. */
	private costMicros = 0;
	private readonly tasks = new Map<string, FixtureTask>();
	private readonly counts = { verified: 0, parked: 0, retried: 0, interrupted: 0 };

	constructor(
		readonly runId: string,
		start = FIXTURE_START,
		/** Milliseconds between records. */
		private readonly stepMs = 15_000,
	) {
		this.at = start;
	}

	private add(event: { type: string } & Record<string, unknown>): void {
		this.at += this.stepMs;
		this.events.push({ ts: new Date(this.at).toISOString(), run: this.runId, ...event });
	}

	task(id: string, title: string, budgets: FixtureTask["budgets"], maxAttempts = 2): this {
		this.tasks.set(id, { id, title, status: "queued", budgets, maxAttempts, history: [] });
		return this;
	}

	started(fields: Record<string, unknown> = {}): this {
		this.add({
			type: "run.started",
			model: WORKER,
			tiers: { decider: DECIDER, strong: WORKER, fast: WORKER },
			policyVersion: 1,
			sandboxChecks: false,
			base: "origin/main",
			gates: GATES,
			autonomy: "propose",
			ceilings: {},
			...fields,
		});
		return this;
	}

	/** `route.assigned`: the Decider placed a task, and what asking it cost. */
	routed(taskId: string, costMicros: number): this {
		this.costMicros += costMicros;
		this.add({
			type: "route.assigned",
			tier: "strong",
			model: WORKER,
			decider: DECIDER,
			row: "small-change",
			reviewAtDone: false,
			policyVersion: 1,
			costUsd: costMicros / 1e6,
			taskId,
		});
		return this;
	}

	attempt(plan: AttemptPlan): this {
		const task = this.tasks.get(plan.taskId);
		if (!task) throw new Error(`No task ${plan.taskId} in this fixture.`);
		const branch = `relay/${plan.taskId}`;
		const startedAt = this.at + this.stepMs;
		this.add({
			type: "attempt.started",
			attempt: plan.attempt,
			branch,
			base: "origin/main",
			model: plan.model ?? WORKER,
			tier: "strong",
			taskId: plan.taskId,
		});
		let spent = 0;
		let used: TokenBuckets = { ...NO_TOKENS };
		const withTokens = plan.recordsTokens !== false;
		for (let turn = 1; turn <= plan.turns; turn++) {
			spent += plan.turnMicros + (plan.extraMicros?.[turn] ?? 0);
			used = addTokens(addTokens(used, plan.turnTokens ?? TURN_TOKENS), plan.extraTokens?.[turn] ?? NO_TOKENS);
			this.add({
				type: "attempt.progress",
				turn,
				costUsd: spent / 1e6,
				...(withTokens ? { tokens: used } : {}),
				toolCalls: plan.toolCalls?.[turn] ?? 1,
				...(turn % 7 === 0 ? { changed: true } : {}),
				taskId: plan.taskId,
				attempt: plan.attempt,
			});
			if (turn === plan.resetAfter) {
				const at = { taskId: plan.taskId, attempt: plan.attempt };
				this.add({
					type: "attempt.stuck",
					signal: "repeated_error",
					detail: "the same test failed 4 times in a row",
					turn,
					...at,
				});
				this.add({ type: "attempt.viability", viable: true, reason: "the fix is one import away", ...at });
				this.add({ type: "attempt.handoff", handoff: 1, turn, ...at });
			}
		}
		this.costMicros += spent;
		const record: AttemptRecord = {
			attempt: plan.attempt,
			startedAt,
			finishedAt: this.at + this.stepMs,
			outcome: plan.outcome,
			...(plan.recordsTurns === false ? {} : { turns: plan.turns }),
			costUsd: spent / 1e6,
			...(withTokens ? { tokens: used } : {}),
			...(plan.outcome === "verified" || plan.outcome === "gate_failed" ? { commit: commitOf(plan) } : {}),
			...(plan.failingCommand ? { failingCommand: plan.failingCommand } : {}),
			...(plan.budget ? { budget: plan.budget } : {}),
			...(plan.detail ? { detail: plan.detail } : {}),
		};
		task.history.push(record);
		task.status = plan.next === "verified" || plan.next === "parked" ? plan.next : "queued";
		const gates =
			plan.outcome === "verified" || plan.outcome === "gate_failed"
				? GATES.map((command, index) => ({
						command,
						exitCode: plan.outcome === "gate_failed" && index === 0 ? 1 : 0,
						timedOut: false,
						durationMs: 4_000 + index * 1_500,
						where: "local, not sandboxed",
					}))
				: undefined;
		this.add({
			type: "attempt.finished",
			attempt: record.attempt,
			outcome: record.outcome,
			startedAt: record.startedAt,
			finishedAt: record.finishedAt,
			...(record.turns === undefined ? {} : { turns: record.turns }),
			costUsd: record.costUsd,
			...(record.tokens ? { tokens: record.tokens } : {}),
			...(record.commit ? { commit: record.commit } : {}),
			...(record.failingCommand ? { failingCommand: record.failingCommand } : {}),
			...(record.budget ? { budget: record.budget } : {}),
			...(gates ? { gates } : {}),
			...(record.detail ? { detail: record.detail.split("\n", 1)[0] } : {}),
			taskId: plan.taskId,
		});
		if (plan.next === "verified") {
			this.counts.verified++;
			this.add({ type: "task.verified", attempt: plan.attempt, commit: record.commit, taskId: plan.taskId });
		} else if (plan.next === "interrupted") {
			this.counts.interrupted++;
			this.add({ type: "task.interrupted", attempt: plan.attempt, taskId: plan.taskId });
		} else if (plan.next === "retry") {
			this.counts.retried++;
			this.add({
				type: "task.retry",
				attempt: plan.attempt,
				outcome: plan.outcome,
				failingCommand: plan.failingCommand,
				taskId: plan.taskId,
			});
		} else {
			this.counts.parked++;
			task.parkedReason = `Attempt ${plan.attempt} of ${task.maxAttempts} was not verified: ${plan.detail ?? plan.outcome}`;
			this.add({
				type: "task.parked",
				attempt: plan.attempt,
				outcome: plan.outcome,
				reason: task.parkedReason,
				taskId: plan.taskId,
			});
		}
		return this;
	}

	/** `review.final`: the Decider's review of the run, and what it cost. */
	reviewed(costMicros: number): this {
		this.costMicros += costMicros;
		this.add({
			type: "review.final",
			scope: "run",
			summary: "Four tasks verified; the parked one needs a person.",
			needsYou: ["Look at t0003's failing test"],
			decider: DECIDER,
			costUsd: costMicros / 1e6,
		});
		return this;
	}

	finished(stopReason: string, extra: Record<string, unknown> = {}): this {
		this.add({ type: "run.finished", ...this.counts, costUsd: this.costMicros / 1e6, stopReason, ...extra });
		return this;
	}

	fixture(name: string, queueKey: string): RunFixture {
		return { name, queueKey, runId: this.runId, events: this.events, tasks: [...this.tasks.values()] };
	}
}

function commitOf(plan: AttemptPlan): string {
	const seed = `${plan.taskId}${plan.attempt}`.replace(/[^0-9a-f]/gu, "");
	return seed.padEnd(40, "0").slice(0, 40);
}

/** A short run: one task, 30 turns, verified. */
export function thirtyTurnRun(): RunFixture {
	return new RunWriter("20260918T080000Z-0030")
		.task("t0001", "Add a health route", { turns: 60 })
		.started()
		.attempt({ taskId: "t0001", attempt: 1, turns: 30, turnMicros: 30_000, outcome: "verified", next: "verified" })
		.finished("drained")
		.fixture("30 turns", "local/thirty-0001");
}

/**
 * A day's work on one task: 2,000 turns, and one fresh session after the attempt got stuck at turn 1,000. Its context
 * was compacted twice, around turns 700 and 1,400; the log records nothing for that, so those turns are like any other.
 */
export function twoThousandTurnRun(): RunFixture {
	return new RunWriter("20260918T080000Z-2000", FIXTURE_START, 20_000)
		.task("t0001", "Port the billing module to the new client", { turns: 2_500 }, 1)
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 2_000,
			turnMicros: 10_000,
			toolCalls: { 1: 3, 999: 4, 1000: 4 },
			resetAfter: 1_000,
			outcome: "verified",
			next: "verified",
		})
		.finished("drained")
		.fixture("2,000 turns", "local/long-0002");
}

/** A queue run of five routed tasks, one parked after its two attempts failed a gate, and the Decider's review. */
export function fiveTaskQueueRun(): RunFixture {
	const writer = new RunWriter("20260918T080000Z-0005")
		.task("t0001", "Add a health route", { turns: 40 })
		.task("t0002", "Log each request", { turns: 40 })
		.task("t0003", "Fix the flaky upload test", { turns: 40 })
		.task("t0004", "Rename the config loader", { turns: 40 })
		.task("t0005", "Document the retry flag", { turns: 40 })
		.started();
	const turns: Record<string, number> = { t0001: 12, t0002: 8, t0004: 5, t0005: 10 };
	for (const id of ["t0001", "t0002", "t0003", "t0004", "t0005"]) {
		writer.routed(id, 10_000);
		if (id === "t0003") {
			const failed = {
				outcome: "gate_failed",
				failingCommand: "npm test",
				detail: "npm test failed: upload.test.ts",
			} as const;
			writer.attempt({ taskId: id, attempt: 1, turns: 20, turnMicros: 20_000, ...failed, next: "retry" });
			writer.attempt({ taskId: id, attempt: 2, turns: 15, turnMicros: 20_000, ...failed, next: "parked" });
		} else {
			writer.attempt({
				taskId: id,
				attempt: 1,
				turns: turns[id] ?? 1,
				turnMicros: 20_000,
				outcome: "verified",
				next: "verified",
			});
		}
	}
	return writer.reviewed(50_000).finished("drained").fixture("five tasks, one parked", "local/queue-0005");
}

/**
 * A run stopped part-way through its attempt: the attempt's record has no turns (`runAgent` threw before it knew
 * them), so its turns are its last progress.
 */
export function stoppedRun(): RunFixture {
	return new RunWriter("20260918T080000Z-stop")
		.task("t0001", "Move the queue to the new store", { turns: 60 })
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 17,
			turnMicros: 20_000,
			recordsTurns: false,
			outcome: "interrupted",
			detail: "the run was stopped",
			next: "interrupted",
		})
		.finished("stopped")
		.fixture("stopped mid-attempt", "local/stopped-0001");
}

/** Three subagents' tokens together, all in the turn that launched them. */
export const SUBAGENT_TOKENS: Readonly<TokenBuckets> = Object.freeze({
	input: 45_000,
	output: 9_000,
	cacheRead: 120_000,
	cacheWrite: 30_000,
});

/** One task whose third turn launched three subagents: their spend and tokens land in that turn. */
export function threeSubagentRun(): RunFixture {
	return new RunWriter("20260918T080000Z-0003")
		.task("t0001", "Survey the three payment adapters", { turns: 40 })
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 6,
			turnMicros: 50_000,
			toolCalls: { 3: 3 },
			extraMicros: { 3: 300_000 },
			extraTokens: { 3: SUBAGENT_TOKENS },
			outcome: "verified",
			next: "verified",
		})
		.finished("drained")
		.fixture("three subagents", "local/subagents-0003");
}

/**
 * A run stopped by each budget: an attempt's turns (the supervisor still verifies what it did), its spend (the run's
 * spend cap then stops the run), and its time (the run's deadline then stops the run).
 */
export function budgetStopRuns(): Record<PanelBudget, RunFixture> {
	const turns = new RunWriter("20260918T080000Z-bt01")
		.task("t0001", "Split the router into modules", { turns: 25 })
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 25,
			turnMicros: 40_000,
			budget: "turns",
			outcome: "verified",
			next: "verified",
		})
		.finished("drained")
		.fixture("stopped by its turns", "local/budget-turns");
	const spend = new RunWriter("20260918T080000Z-bs01")
		.task("t0001", "Rewrite the importer", { turns: 100, usd: 1.5 }, 1)
		.task("t0002", "Tidy the imports", { turns: 40 })
		.started({ spendCapUsd: 1.5 })
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 15,
			turnMicros: 100_000,
			budget: "spend",
			outcome: "error",
			detail: "The agent run failed: it spent $1.50, reaching its limit of $1.50 per attempt",
			next: "parked",
		})
		.finished("spend_cap")
		.fixture("stopped by its spend", "local/budget-spend");
	const time = new RunWriter("20260918T080000Z-bm01")
		.task("t0001", "Upgrade the test runner", { turns: 200 })
		.started({ until: new Date(FIXTURE_START + 3 * 3_600_000).toISOString() })
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 40,
			turnMicros: 20_000,
			budget: "time",
			outcome: "error",
			detail: "The agent run failed: it did not finish within 2 hours and was stopped",
			next: "retry",
		})
		.finished("until")
		.fixture("stopped by its time", "local/budget-time");
	return { turns, spend, time };
}

/**
 * DASH-07: a run logged before attempts recorded tokens. Two tasks worked and spent, and neither record names tokens,
 * so the run's tokens are unknown: never zero.
 */
export function olderLogRun(): RunFixture {
	return new RunWriter("20260917T080000Z-old1", FIXTURE_START - 24 * 3_600_000)
		.task("t0001", "Add a health route", { turns: 40 })
		.task("t0002", "Log each request", { turns: 40 })
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 12,
			turnMicros: 20_000,
			recordsTokens: false,
			outcome: "verified",
			next: "verified",
		})
		.attempt({
			taskId: "t0002",
			attempt: 1,
			turns: 8,
			turnMicros: 20_000,
			recordsTokens: false,
			outcome: "verified",
			next: "verified",
		})
		.finished("drained")
		.fixture("logged before token counts", "local/older-0001");
}

/**
 * DASH-07: a run upgraded part-way. Its first task resumed an attempt from a checkpoint written before token counts,
 * so its record names none; its second task's attempt records its own, at a turn's worth of fresh input and output
 * with no prompt cache.
 */
export function upgradedRun(): RunFixture {
	return new RunWriter("20260918T080000Z-upg1")
		.task("t0001", "Move the queue to the new store", { turns: 60 })
		.task("t0002", "Tidy the imports", { turns: 40 })
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			turns: 9,
			turnMicros: 20_000,
			recordsTokens: false,
			outcome: "verified",
			next: "verified",
		})
		.attempt({
			taskId: "t0002",
			attempt: 1,
			turns: 4,
			turnMicros: 10_000,
			turnTokens: { input: 2_500, output: 400, cacheRead: 0, cacheWrite: 0 },
			outcome: "verified",
			next: "verified",
		})
		.finished("drained")
		.fixture("upgraded part-way", "local/upgraded-0001");
}

/**
 * A day-long run of exactly `count` records (DASHBOARD §11: 10,000 to 15,000): routed tasks of 60 turns each, one
 * after another, as the queue ran them.
 */
export function dayLongRun(count = 15_000, runId = "20260918T080000Z-day1"): RunFixture {
	const writer = new RunWriter(runId, FIXTURE_START, 5_000).started();
	// Each task writes route.assigned, attempt.started, its turns, attempt.finished and task.verified.
	const perTask = (turns: number) => turns + 4;
	let task = 0;
	while (writer.events.length + 1 < count) {
		task++;
		const id = `t${String(task).padStart(4, "0")}`;
		const room = count - 1 - writer.events.length;
		const turns = room >= perTask(60) + perTask(1) || room === perTask(60) ? 60 : room - 4;
		writer.task(id, `Task ${task}`, { turns: 80 });
		writer.routed(id, 5_000);
		writer.attempt({ taskId: id, attempt: 1, turns, turnMicros: 15_000, outcome: "verified", next: "verified" });
	}
	return writer.finished("drained").fixture(`${count} records`, "local/day-0001");
}

/** Writes a fixture's queue, `queue.json`, through the engine's own store, with its tasks as the run left them. */
export async function writeQueue(home: string, root: string, fixture: RunFixture): Promise<void> {
	const [owner = "local", name = "fixture"] = fixture.queueKey.split("/");
	const repo = join(root, "repos", name);
	mkdirSync(repo, { recursive: true });
	const store = await QueueStore.init(join(home, owner, name), {
		repo: { owner, name, path: repo },
		baseBranch: "main",
	});
	for (const task of fixture.tasks) {
		const { task: added } = await store.addTask(
			{ title: task.title, brief: task.title, budgets: task.budgets },
			FIXTURE_START,
		);
		if (added.id !== task.id) throw new Error(`The store named ${task.title} ${added.id}, not ${task.id}.`);
		await store.update(task.id, (current) => {
			current.status = task.status;
			current.maxAttempts = task.maxAttempts;
			current.history = task.history;
			// An interrupted attempt is not counted (D-41).
			current.attempts = task.history.filter((record) => record.outcome !== "interrupted").length;
			if (task.parkedReason) current.parkedReason = task.parkedReason;
			const first = task.history[0];
			const last = task.history.at(-1);
			if (first) current.startedAt = first.startedAt;
			if (last && task.status !== "queued") current.finishedAt = last.finishedAt;
		});
	}
}

/** The run's report, as the supervisor writes one when the run ends. */
export function writeReport(queueDir: string, runId: string): void {
	mkdirSync(join(queueDir, "reports"), { recursive: true });
	writeFileSync(join(queueDir, "reports", `2026-09-18-run-${runId}.md`), `# Run ${runId}\n`);
}

export function writeRunLog(queueDir: string, runId: string, events: readonly PanelEvent[]): void {
	mkdirSync(join(queueDir, "runs", runId), { recursive: true });
	writeFileSync(
		join(queueDir, "runs", runId, "events.jsonl"),
		events.map((event) => `${JSON.stringify(event)}\n`).join(""),
	);
}

/**
 * A machine with `queues × runsPerQueue` finished runs, each a short verified attempt with its report, as the Runs table
 * lists them (DASHBOARD §11: 5,000 runs). Written straight to disk, since only the logs matter here.
 */
export async function writeManyRuns(home: string, root: string, queues: number, runsPerQueue: number): Promise<number> {
	let written = 0;
	for (let queue = 0; queue < queues; queue++) {
		const name = `repo-${String(queue).padStart(2, "0")}`;
		const repo = join(root, "repos", name);
		mkdirSync(repo, { recursive: true });
		const dir = join(home, "local", name);
		await QueueStore.init(dir, { repo: { owner: "local", name, path: repo }, baseBranch: "main" });
		for (let run = 0; run < runsPerQueue; run++) {
			// Runs 30 minutes apart, the newest last: one queue's runs over about ten days.
			const start = FIXTURE_START - (runsPerQueue - run) * 30 * 60_000 - queue * 60_000;
			const stamp = new Date(start)
				.toISOString()
				.replace(/[-:]/gu, "")
				.replace(/\.\d+Z$/u, "Z");
			const runId = `${stamp}-${String(queue).padStart(2, "0")}${String(run % 100).padStart(2, "0")}`;
			const writer = new RunWriter(runId, start)
				.task("t0001", "Keep the lights on", { turns: 40 })
				.started()
				.attempt({
					taskId: "t0001",
					attempt: 1,
					turns: 3,
					turnMicros: 20_000,
					outcome: "verified",
					next: "verified",
				})
				.finished("drained");
			writeRunLog(dir, runId, writer.events);
			writeReport(dir, runId);
			written++;
		}
	}
	return written;
}
