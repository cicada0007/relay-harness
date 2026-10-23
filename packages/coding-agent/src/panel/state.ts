/**
 * The panel's view of this machine's queues, read from the files the engine writes (D-54).
 *
 * Queues live at `<supervisor home>/<owner>/<name>/`. Every view is built from those files when it is asked for. What
 * is kept between requests is each run log's records and its run's summary (DASH-03, D-64):
 * - a log (`runs/<id>/events.jsonl`) is read from the byte where the last read stopped, and only the lines appended
 *   since are parsed (`run-log.ts`); a log that shrank or is another file is read again from the start;
 * - a run's summary is folded from those new records, and a log that did not change is not summarised again, so
 *   listing every run costs a stat per log;
 * - a page following a live run gets only the records after the ones it has, pushed over its own stream (`live.ts`);
 * - a run's spend, item by item with the model each dollar went to, is worked out once per new record too, so Usage and
 *   the Runs page's model filter sum the report's own events (D-54) without re-reading a log that did not change; so
 *   is how each attempt ended, with its tokens by bucket (DASH-07).
 */

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import {
	appendRunNote,
	BLUEPRINT_PATH,
	latestNotes,
	orderedTasks,
	pausesAsked,
	type QueueFile,
	type RunNote,
	readControl,
	readRunNotes,
	runningSupervisor,
	type SupervisorRun,
	type Task,
	tokenBucketsOf,
	upstreamsOf,
} from "@relay/supervisor";
import { AttachedRuns } from "../core/queue/control.js";
import { cachedPlan, planCachePath } from "../core/relay-account/plan.js";
import { workflowsEnabled } from "../core/workflows/switch.js";
import type {
	LiveCard,
	PanelBudget,
	PanelEvent,
	PanelNeedsYou,
	PanelOverview,
	PanelQueue,
	PanelQueueDetail,
	PanelRunControls,
	PanelRunDetail,
	PanelRunRow,
	PanelRunState,
	PanelRunSummary,
	PanelSpend,
	PanelStatusCounts,
	PanelTask,
	PanelTaskSessionRow,
	PanelTaskStatus,
	PanelTokenBuckets,
} from "./api-types.js";
import { lastActionOf } from "./event-words.js";
import { renderReport } from "./markdown.js";
import { NeedsYouReader } from "./needs-you.js";
import { reportIdOf } from "./report-filters.js";
import {
	boundBudget,
	eventCost,
	finishedTokens,
	type RunLog,
	RunLogTail,
	type RunTotals,
	summaryOf,
} from "./run-log.js";
import { type AttemptSession, attemptSessions, attemptStates } from "./task-sessions.js";
import { readQueueWorkflows } from "./workflows-view.js";

export { eventCost, summarizeRun } from "./run-log.js";

const QUEUE_KEY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const RUN_ID = /^[A-Za-z0-9-]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How many run logs a listing reads at once (DASH-04). Node runs file calls four at a time (libuv's thread pool), so a
 * few more keeps it busy, where one at a time left 5,000 logs waiting on 5,000 stats in turn; and a first read, which
 * opens each log, stays far below the open-file limit. Measured with 5,000 runs: 1 at once 105 ms, 4 or more 57 ms.
 */
export const LOG_READS_AT_ONCE = 16;
/** A run that has not touched its lock this long is shown as not responding. */
const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

/** A run's summary, kept until its log gains a record or its report appears. */
interface MemoSummary {
	totals: RunTotals;
	report: boolean;
	summary: PanelRunSummary;
}

/** One run of a queue: its summary, the totals it was made from, and its log as last read. */
interface RunEntry {
	summary: PanelRunSummary;
	totals: RunTotals;
	log: RunLog;
}

/** One event that spent money: when, how much, and the model paid, as the spend by model counts it. */
export interface SpendItem {
	at: number;
	usd: number;
	model: string;
}

/** How one attempt ended, as its `attempt.finished` says. */
export interface AttemptEnd {
	at: number;
	/** The budget that stopped it, when one did. */
	budget?: PanelBudget;
	/** The model its spend went to, as `spendItems` counts it. */
	model: string;
	/** Its tokens by bucket, or "unknown" when its record names none though it used a model (DASH-07). */
	tokens: PanelTokenBuckets | "unknown";
}

/** A run's spend item by item, and how each of its attempts ended. */
export interface RunSpend {
	items: readonly SpendItem[];
	/** Each attempt that ended, in the order the log records them. */
	attempts: readonly AttemptEnd[];
	/** Every model paid, in the order first paid. */
	models: readonly string[];
}

/** A run that wrote a report, with its log and the report's file (DASH-08). */
export interface ReportedRun {
	run: PanelRunSummary;
	log: RunLog;
	file: string;
}

/** A queue's runs active in a window with their spend, and what its plans spent (planning comes before any run). */
export interface QueueSpend {
	queue: PanelQueue;
	file: QueueFile;
	runs: Array<{ run: PanelRunSummary; spend: RunSpend }>;
	plans: readonly SpendItem[];
}

export class PanelState {
	private readonly tail = new RunLogTail();
	private readonly summaries = new Map<string, MemoSummary>();
	/**
	 * The logs this panel has read, by their queue's runs folder: every one the tail may hold. A listing that finds all
	 * of them still there need not look for pruned runs (DASH-04), and one read outside a listing (a run page opened
	 * before the Runs list saw its run) is let go of when pruned, as a listed one is.
	 */
	private readonly held = new Map<string, Set<string>>();
	/** Each run's spend, kept until its log gains a record, as its summary is. */
	private readonly spends = new Map<string, { totals: RunTotals; spend: RunSpend }>();
	/** Each run's task sessions (DASH-09), kept until its log gains a record, as its summary is. */
	private readonly attempts = new Map<string, { totals: RunTotals; sessions: readonly AttemptSession[] }>();
	private readonly needs = new NeedsYouReader();
	/**
	 * How many notes this panel has written (DASH-08). Only the panel writes them, so the live streams' fingerprint
	 * counts them rather than looking at every run's notes file once a second.
	 */
	private notesWritten = 0;
	/** The runs this panel started attached to itself, on Free (D-64). It stops them when it shuts down. */
	readonly attachedRuns = new AttachedRuns();

	constructor(
		readonly home: string,
		/**
		 * The agent folder, whose cached plan says whether a run started from the panel is attached to it (D-64), so
		 * the Run control can say so first. Read from the cache only: a page never waits on the network. Without it,
		 * no queue says so.
		 */
		private readonly agentDir?: string,
	) {}

	/** The folder for a queue key, or undefined when the key is not one this home can hold. */
	queueDir(key: string): string | undefined {
		return QUEUE_KEY.test(key) && !key.split("/").some((part) => part === "." || part === "..")
			? join(this.home, key)
			: undefined;
	}

	async queueKeys(): Promise<string[]> {
		const keys: string[] = [];
		for (const owner of await listDirs(this.home)) {
			for (const name of await listDirs(join(this.home, owner))) {
				if (existsSync(join(this.home, owner, name, "queue.json"))) {
					keys.push(`${owner}/${name}`);
				}
			}
		}
		return keys.sort();
	}

	async readQueueFile(key: string): Promise<QueueFile | undefined> {
		const dir = this.queueDir(key);
		if (!dir) {
			return undefined;
		}
		try {
			return JSON.parse(await readFile(join(dir, "queue.json"), "utf8")) as QueueFile;
		} catch {
			return undefined;
		}
	}

	async queues(): Promise<PanelQueue[]> {
		const queues: PanelQueue[] = [];
		for (const key of await this.queueKeys()) {
			const queue = await this.queue(key);
			if (queue) {
				queues.push(queue);
			}
		}
		return queues;
	}

	async queue(key: string): Promise<PanelQueue | undefined> {
		return (await this.queueWithRuns(key))?.queue;
	}

	/** A queue with its file and its runs, newest first, each read once. */
	private async queueWithRuns(
		key: string,
	): Promise<{ queue: PanelQueue; file: QueueFile; runs: RunEntry[] } | undefined> {
		const dir = this.queueDir(key);
		const file = await this.readQueueFile(key);
		if (!dir || !file) {
			return undefined;
		}
		const counts: Record<PanelTaskStatus, number> = { queued: 0, running: 0, verified: 0, parked: 0, removed: 0 };
		for (const task of file.tasks) {
			counts[task.status]++;
		}
		const run = await runningSupervisor(dir);
		const runs = await this.runEntries(key);
		const repo = file.repo;
		const queue: PanelQueue = {
			key,
			name: repo.github ?? basename(repo.path),
			path: repo.path,
			displayPath: tildePath(repo.path),
			...(repo.github ? { github: repo.github } : {}),
			baseBranch: file.baseBranch,
			...(file.paused ? { paused: { ...file.paused } } : {}),
			...(file.quarantined ? { quarantined: { ...file.quarantined } } : {}),
			counts,
			...(run
				? {
						run: {
							pid: run.pid,
							heartbeatAt: run.heartbeatAt,
							responding: Date.now() - run.heartbeatAt < HEARTBEAT_STALE_MS,
							...(this.attachedRuns.holds(dir, run.pid) ? { attached: true } : {}),
						},
					}
				: {}),
			...(this.startsAttached() ? { startsAttached: true } : {}),
			...(runs[0] ? { lastRun: runs[0].summary } : {}),
			blueprint: existsSync(join(repo.path, BLUEPRINT_PATH)),
		};
		return { queue, file, runs };
	}

	async queueDetail(key: string): Promise<PanelQueueDetail | undefined> {
		const found = await this.queueWithRuns(key);
		if (!found) {
			return undefined;
		}
		const { queue, file } = found;
		const runs = found.runs.map((entry) => entry.summary);
		const progress = await this.latestProgress(key, runs[0]);
		const dir = this.queueDir(key);
		// D-97: the repository's saved workflows, while they are switched on.
		const workflows =
			workflowsEnabled() && this.agentDir !== undefined && dir !== undefined && file.repo?.path
				? await readQueueWorkflows(this.agentDir, dir, file).catch(() => undefined)
				: undefined;
		return {
			queue,
			tasks: orderedTasks(file.tasks).map((task) => {
				const view = toPanelTask(task, progress.get(task.id));
				return view.status === "running" && !queue.run ? { ...view, stopped: true } : view;
			}),
			runs,
			...(workflows ? { workflows } : {}),
		};
	}

	/** Every run of a queue, newest first. */
	async runs(key: string): Promise<PanelRunSummary[]> {
		return (await this.runEntries(key)).map((entry) => entry.summary);
	}

	/**
	 * Every run of a queue, newest first, with the totals behind each summary. A log is read only from where the last
	 * read stopped, and a summary is made again only when its log gained a record or its report appeared.
	 */
	private async runEntries(key: string): Promise<RunEntry[]> {
		const dir = this.queueDir(key);
		if (!dir) {
			return [];
		}
		const reports = await reportNames(dir);
		const runsDir = join(dir, "runs");
		const ids = (await listDirs(runsDir)).filter((id) => RUN_ID.test(id));
		const files = ids.map((id) => join(runsDir, id, "events.jsonl"));
		// DASH-04: a few logs at a time. A log that did not change costs one stat, and one at a time 5,000 logs mostly wait.
		const logs = await mapLimited(files, LOG_READS_AT_ONCE, (file) => this.readLog(file));
		const entries: RunEntry[] = [];
		ids.forEach((id, index) => {
			const log = logs[index];
			if (log && log.events.length > 0) {
				entries.push({ summary: this.summaryFor(key, id, log, reports.has(id)), totals: log.totals, log });
			}
		});
		const present = new Set(files);
		const held = this.held.get(runsDir);
		if (held && [...held].some((file) => !present.has(file))) {
			// Runs pruned while the panel is open are let go of, rather than held until it stops. Looked for only when a
			// log this panel read is gone, since it is a pass over every log the panel holds (DASH-04).
			this.tail.forgetMissing(`${runsDir}${sep}`, present);
			this.held.set(runsDir, present);
			const listed = new Set(ids);
			// Each run's summary, spend (DASH-06) and task sessions (DASH-09) are let go of with it.
			for (const memo of [this.summaries, this.spends, this.attempts]) {
				for (const memoKey of memo.keys()) {
					if (memoKey.startsWith(`${key}/`) && !listed.has(memoKey.slice(key.length + 1))) memo.delete(memoKey);
				}
			}
		}
		return entries.sort((left, right) => right.summary.startedAt - left.summary.startedAt);
	}

	private summaryFor(key: string, id: string, log: RunLog, report: boolean): PanelRunSummary {
		const memoKey = `${key}/${id}`;
		const memo = this.summaries.get(memoKey);
		if (memo && memo.totals === log.totals && memo.report === report) {
			return memo.summary;
		}
		const summary = summaryOf(key, id, log.totals, report);
		this.summaries.set(memoKey, { totals: log.totals, report, summary });
		return summary;
	}

	/** A run's spend, worked out again only when its log gained a record. */
	private spendFor(key: string, id: string, log: RunLog): RunSpend {
		const memoKey = `${key}/${id}`;
		const memo = this.spends.get(memoKey);
		if (memo && memo.totals === log.totals) return memo.spend;
		const spend = runSpend(log.events);
		this.spends.set(memoKey, { totals: log.totals, spend });
		return spend;
	}

	/** A queue's runs that wrote a report, newest first, from one read of its reports folder (DASH-08). */
	async reportedRuns(key: string): Promise<ReportedRun[]> {
		const dir = this.queueDir(key);
		if (!dir) return [];
		const names = await reportNames(dir);
		return (await this.runEntries(key)).flatMap((entry) => {
			const name = names.get(entry.summary.id);
			return name ? [{ run: entry.summary, log: entry.log, file: join(dir, "reports", name) }] : [];
		});
	}

	/** One run with its report, or undefined when the run or its report is not on this machine. */
	async reportedRun(key: string, runId: string): Promise<ReportedRun | undefined> {
		const dir = this.queueDir(key);
		const log = await this.runLog(key, runId);
		if (!dir || !log || log.events.length === 0) return undefined;
		const file = await reportFile(dir, runId);
		return file ? { run: this.summaryFor(key, runId, log, true), log, file } : undefined;
	}

	/** The notes a person wrote against a run's report (DASH-08), oldest first; none for a run this home does not hold. */
	async runNotes(key: string, runId: string): Promise<RunNote[]> {
		const dir = this.queueDir(key);
		return dir && RUN_ID.test(runId) ? readRunNotes(join(dir, "runs", runId)) : [];
	}

	/**
	 * The keys of the "Needs you" items last gathered for a run of a queue, by the Overview or by Relay's self record
	 * (D-77); none when the queue's last gathering was of another run.
	 */
	overviewNeedsKeys(key: string, runId: string): string[] {
		return this.needs.keptKeys(key, runId);
	}

	/** Appends a note against a run's report, through the engine's record (DASH-08). */
	async writeRunNote(
		key: string,
		runId: string,
		note: { item: string; done: boolean; text?: string },
	): Promise<RunNote> {
		const dir = this.queueDir(key);
		if (!dir || !RUN_ID.test(runId)) throw new Error("That run is not on this machine.");
		const written = await appendRunNote(join(dir, "runs", runId), note);
		this.notesWritten++;
		return written;
	}

	/** A run's task sessions, worked out again only when its log gained a record. The session route reads it too. */
	attemptsFor(key: string, id: string, log: RunLog): readonly AttemptSession[] {
		const memoKey = `${key}/${id}`;
		const memo = this.attempts.get(memoKey);
		if (memo && memo.totals === log.totals) return memo.sessions;
		const sessions = attemptSessions(log.events);
		this.attempts.set(memoKey, { totals: log.totals, sessions });
		return sessions;
	}

	/**
	 * The task sessions of the runs given, one row per attempt, grouped by run in the order given (DASH-09). A session
	 * with no record of its end works now or stopped under its run, as `attemptStates` tells them apart.
	 */
	async taskSessions(
		runs: readonly PanelRunRow[],
		/** The runs came from `allRuns` in this same request, which has just read every one of their logs. */
		options: { justListed?: boolean } = {},
	): Promise<PanelTaskSessionRow[]> {
		const titles = new Map<string, Map<string, string>>();
		const rows: PanelTaskSessionRow[] = [];
		// A few logs at a time, as a listing reads them (DASH-04); a log that did not change costs one stat. Runs just
		// listed need not even that: their logs are the ones the listing read a moment ago, so a second look at 5,000
		// files is only time (it doubled the Runs page's sessions view on a slow machine).
		const logs = await mapLimited(
			runs,
			LOG_READS_AT_ONCE,
			async (run) =>
				(options.justListed ? this.heldLog(run.queueKey, run.id) : undefined) ?? this.runLog(run.queueKey, run.id),
		);
		for (const [index, run] of runs.entries()) {
			const log = logs[index];
			if (!log) continue;
			let named = titles.get(run.queueKey);
			if (!named) {
				const file = await this.readQueueFile(run.queueKey);
				named = new Map((file?.tasks ?? []).map((task) => [task.id, task.title]));
				titles.set(run.queueKey, named);
			}
			const sessions = this.attemptsFor(run.queueKey, run.id, log);
			const states = attemptStates(sessions, run.state === "running");
			for (const [position, session] of sessions.entries()) {
				const title = named.get(session.taskId);
				rows.push({
					queueKey: run.queueKey,
					queueName: run.queueName,
					runId: run.id,
					runStartedAt: run.startedAt,
					taskId: session.taskId,
					...(title === undefined ? {} : { title }),
					attempt: session.attempt,
					...(session.branch ? { branch: session.branch } : {}),
					...(session.model ? { model: session.model } : {}),
					...(session.startedAt === undefined ? {} : { startedAt: session.startedAt }),
					...(session.finishedAt === undefined ? {} : { finishedAt: session.finishedAt }),
					...(session.outcome ? { outcome: session.outcome } : {}),
					state: states[position] ?? "stopped",
					...(session.turns === undefined ? {} : { turns: session.turns }),
					...(session.costUsd === undefined ? {} : { costUsd: session.costUsd }),
					...(session.budget ? { budget: session.budget } : {}),
					...(session.commit ? { commit: session.commit } : {}),
				});
			}
		}
		return rows;
	}

	/**
	 * Each queue's runs active since `sinceMs` (not finished before it), with their spend, and its plans' spend: what
	 * Usage sums. The items are the events the run reports sum (D-54).
	 */
	async spendSince(sinceMs: number): Promise<QueueSpend[]> {
		const result: QueueSpend[] = [];
		for (const key of await this.queueKeys()) {
			const found = await this.queueWithRuns(key);
			const dir = this.queueDir(key);
			if (!found || !dir) continue;
			result.push({
				queue: found.queue,
				file: found.file,
				runs: found.runs
					.filter((entry) => (entry.summary.finishedAt ?? Number.POSITIVE_INFINITY) >= sinceMs)
					.map((entry) => ({ run: entry.summary, spend: this.spendFor(key, entry.summary.id, entry.log) })),
				plans: spendItems(await planEvents(dir)),
			});
		}
		return result;
	}

	/** One run's events, or none when the key or id is not one this home holds. */
	async runEvents(key: string, runId: string): Promise<readonly PanelEvent[]> {
		return (await this.runLog(key, runId))?.events ?? [];
	}

	/** One run's log as it stands, read from where the last read stopped; undefined when there is none. */
	async runLog(key: string, runId: string): Promise<RunLog | undefined> {
		const dir = this.queueDir(key);
		if (!dir || !RUN_ID.test(runId)) {
			return undefined;
		}
		return this.readLog(join(dir, "runs", runId, "events.jsonl"));
	}

	/** A run's log as the last read left it, without looking at the file; undefined when it has not been read. */
	private heldLog(key: string, runId: string): RunLog | undefined {
		const dir = this.queueDir(key);
		return dir && RUN_ID.test(runId) ? this.tail.held(join(dir, "runs", runId, "events.jsonl")) : undefined;
	}

	/** Reads a run log through the tail, remembering one it found among the logs its queue's listing checks for pruning. */
	private async readLog(file: string): Promise<RunLog | undefined> {
		const log = await this.tail.read(file);
		if (log) {
			const runsDir = dirname(dirname(file));
			const held = this.held.get(runsDir) ?? new Set<string>();
			held.add(file);
			this.held.set(runsDir, held);
		}
		return log;
	}

	/** How many run logs this panel holds in memory; for tests that check pruned runs are let go of. */
	get heldLogs(): number {
		return this.tail.size;
	}

	/** Every run on this machine, newest first, with the worker models its attempts used. */
	async allRuns(): Promise<PanelRunRow[]> {
		const rows: PanelRunRow[] = [];
		for (const key of await this.queueKeys()) {
			const found = await this.queueWithRuns(key);
			if (!found) continue;
			const { queue } = found;
			for (const { summary: run, totals, log } of found.runs) {
				const models = new Set(totals.models);
				if (models.size === 0 && run.model) models.add(run.model);
				rows.push({
					...run,
					queueName: queue.name,
					models: [...models].sort(),
					spentOn: [...this.spendFor(key, run.id, log).models].sort(),
					state: runState(run, queue),
				});
			}
		}
		return rows.sort((left, right) => right.startedAt - left.startedAt);
	}

	/** Every event of every run active since `sinceMs`, per queue, with the plan records as events. */
	async eventsSince(sinceMs: number): Promise<Array<{ queue: PanelQueue; events: PanelEvent[] }>> {
		const result: Array<{ queue: PanelQueue; events: PanelEvent[] }> = [];
		for (const queue of await this.queues()) {
			const dir = this.queueDir(queue.key);
			if (!dir) continue;
			const events: PanelEvent[] = [];
			for (const run of await this.runs(queue.key)) {
				if ((run.finishedAt ?? Number.POSITIVE_INFINITY) >= sinceMs) {
					events.push(...withRunTotal(await this.readEvents(join(dir, "runs", run.id, "events.jsonl"))));
				}
			}
			events.push(...(await planEvents(dir)));
			result.push({ queue, events });
		}
		return result;
	}

	/** A run's events from `from` on, with its summary, whether it is live, and its report. */
	async runDetail(key: string, runId: string, from = 0): Promise<PanelRunDetail | undefined> {
		const log = await this.runLog(key, runId);
		return log ? this.runDetailOf(key, runId, log, from, { report: true }) : undefined;
	}

	/**
	 * The run detail for one read of its log: the GET's answer, and each message of the run's stream, which leaves the
	 * report out once the page has it.
	 */
	async runDetailOf(
		key: string,
		runId: string,
		log: RunLog,
		from: number,
		options: { report: boolean },
	): Promise<PanelRunDetail | undefined> {
		const dir = this.queueDir(key);
		const file = await this.readQueueFile(key);
		if (!dir || !file || log.events.length === 0) {
			return undefined;
		}
		const report = await reportFile(dir, runId);
		const reportText = options.report && report ? await readFile(report, "utf8").catch(() => undefined) : undefined;
		const run = this.summaryFor(key, runId, log, report !== undefined);
		const supervisor = await runningSupervisor(dir);
		const live = await this.liveRun(key, dir, run, supervisor);
		return {
			run,
			queueName: file.repo.github ?? basename(file.repo.path),
			state: run.finishedAt !== undefined ? "finished" : live ? "running" : "stopped",
			...(live?.attached ? { attached: true } : {}),
			controls: await this.runControls(dir, file, run, live !== undefined, supervisor === undefined),
			events: log.events.slice(Math.max(0, from)),
			next: log.events.length,
			generation: log.generation,
			...(reportText ? { reportHtml: renderReport(reportText) } : {}),
		};
	}

	/** A run's state and what its header's controls can do now, for the routes that act on a run (DASH-10). */
	async runStatus(
		key: string,
		runId: string,
	): Promise<{ state: PanelRunState; controls: PanelRunControls } | undefined> {
		const log = await this.runLog(key, runId);
		const detail = log ? await this.runDetailOf(key, runId, log, log.events.length, { report: false }) : undefined;
		return detail ? { state: detail.state, controls: detail.controls } : undefined;
	}

	/**
	 * Whether a run is being worked now, as `runState` decides it: not finished, its queue's process alive, and the
	 * queue's latest run. The queue's other runs are looked at only when the first two hold.
	 */
	private async liveRun(
		key: string,
		dir: string,
		run: PanelRunSummary,
		supervisor: SupervisorRun | undefined,
	): Promise<{ attached: boolean } | undefined> {
		if (run.finishedAt !== undefined) return undefined;
		if (!supervisor) return undefined;
		const latest = (await this.runEntries(key))[0];
		return latest?.summary.id === run.id ? { attached: this.attachedRuns.holds(dir, supervisor.pid) } : undefined;
	}

	/**
	 * What a run's controls can act on (DASH-10). A live run's attempts are its queue's running tasks; one is pausing
	 * when its latest pause or resume is a pause sent during this run, which it reaches at the end of its turn. The
	 * control channel is read only while the run is working something.
	 */
	private async runControls(
		dir: string,
		file: QueueFile,
		run: PanelRunSummary,
		live: boolean,
		idle: boolean,
	): Promise<PanelRunControls> {
		const running = live ? file.tasks.filter((task) => task.status === "running") : [];
		const asked = pausesAsked(running.length > 0 ? await readControl(dir).catch(() => []) : []);
		return {
			...(file.paused ? { queuePaused: { ...file.paused } } : {}),
			...(file.quarantined ? { quarantined: true } : {}),
			working: running.map((task) => {
				const pause = asked.get(task.id);
				return {
					taskId: task.id,
					title: task.title,
					...(pause && pause.at >= run.startedAt ? { pausing: { at: pause.at } } : {}),
				};
			}),
			queued: file.tasks.filter((task) => task.status === "queued").length,
			idle,
			...(this.startsAttached() ? { startsAttached: true } : {}),
		};
	}

	/** On Free, a run started from the panel is attached to it (D-64); read from the plan's cache, never the network. */
	private startsAttached(): boolean {
		return this.agentDir !== undefined && !cachedPlan(this.agentDir).plan.limits.unattended;
	}

	async overview(now = Date.now()): Promise<PanelOverview> {
		const queues = await this.queues();
		const running: PanelOverview["running"] = [];
		const stopped: PanelOverview["stopped"] = [];
		const parked: PanelOverview["parked"] = [];
		const allRuns: PanelRunSummary[] = [];
		const spendEvents: Array<{ queue: PanelQueue; events: PanelEvent[] }> = [];
		let resolvedCount = 0;
		let resolvedCost = 0;
		const today = startOfUtcDay(now);
		const status: PanelStatusCounts = { backlog: 0, running: 0, stopped: 0, parked: 0, doneToday: 0 };
		for (const queue of queues) {
			const detail = await this.queueDetail(queue.key);
			if (!detail) {
				continue;
			}
			for (const task of detail.tasks) {
				if (task.status === "running") (task.stopped ? stopped : running).push({ queueKey: queue.key, task });
				if (task.status === "parked") parked.push({ queueKey: queue.key, task });
				if (task.status === "verified" && task.finishedAt !== undefined && now - task.finishedAt < 30 * DAY_MS) {
					resolvedCount++;
					resolvedCost += task.costUsd;
				}
				if (task.status === "queued") status.backlog++;
				if (task.status === "verified" && task.finishedAt !== undefined && task.finishedAt >= today) {
					status.doneToday++;
				}
			}
			allRuns.push(...detail.runs);
			const dir = this.queueDir(queue.key);
			if (!dir) {
				continue;
			}
			const events: PanelEvent[] = [];
			for (const run of detail.runs) {
				if (now - run.startedAt < 31 * DAY_MS) {
					events.push(...withRunTotal(await this.readEvents(join(dir, "runs", run.id, "events.jsonl"))));
				}
			}
			events.push(...(await planEvents(dir)));
			spendEvents.push({ queue, events });
		}
		allRuns.sort((left, right) => right.startedAt - left.startedAt);
		const live: LiveCard[] = [];
		for (const entry of running) {
			const queue = queues.find((candidate) => candidate.key === entry.queueKey);
			const dir = this.queueDir(entry.queueKey);
			const run = queue?.lastRun;
			const events = dir && run ? await this.readEvents(join(dir, "runs", run.id, "events.jsonl")) : [];
			const started = events.find((event) => event.type === "run.started");
			const until = typeof started?.until === "string" ? Date.parse(started.until) : Number.NaN;
			const lastAction = lastActionOf(events, entry.task.id);
			live.push({
				queueKey: entry.queueKey,
				queueName: queue?.name ?? entry.queueKey,
				task: entry.task,
				...(entry.task.startedAt === undefined
					? {}
					: { minutes: Math.max(0, (now - entry.task.startedAt) / 60_000) }),
				...(lastAction ? { lastAction } : {}),
				...(Number.isFinite(until) ? { until } : {}),
			});
		}
		parked.sort((left, right) => (right.task.finishedAt ?? 0) - (left.task.finishedAt ?? 0));
		status.running = running.length;
		status.stopped = stopped.length;
		status.parked = parked.length;
		const needsYou = await this.latestNeedsYou(queues);
		return {
			queues,
			running,
			stopped,
			parked: parked.slice(0, 20),
			spend: computeSpend(spendEvents, now),
			resolved: {
				count: resolvedCount,
				...(resolvedCount > 0 ? { costPerTaskUsd: resolvedCost / resolvedCount } : {}),
			},
			...(allRuns[0] ? { latestRun: allRuns[0] } : {}),
			live,
			ceilings: {},
			status,
			...(needsYou ? { needsYou } : {}),
		};
	}

	/**
	 * "Needs you" from the newest report of the queues given: of the runs that have one, the one that ended last. The
	 * Overview asks for every queue, Relay's self record for its project's (D-77).
	 */
	async latestNeedsYou(queues: readonly PanelQueue[]): Promise<PanelNeedsYou | undefined> {
		let newest: { queue: PanelQueue; entry: RunEntry } | undefined;
		const endOf = (run: PanelRunSummary) => run.finishedAt ?? run.startedAt;
		for (const queue of queues) {
			for (const entry of await this.runEntries(queue.key)) {
				if (entry.summary.report && (!newest || endOf(entry.summary) > endOf(newest.entry.summary))) {
					newest = { queue, entry };
				}
			}
		}
		const dir = newest ? this.queueDir(newest.queue.key) : undefined;
		const file = newest ? await this.readQueueFile(newest.queue.key) : undefined;
		const report = newest && dir ? await reportFile(dir, newest.entry.summary.id) : undefined;
		if (!newest || !dir || !file || !report) return undefined;
		const runId = newest.entry.summary.id;
		// Gathering reads the repository; a checkout that moved or broke must not take the whole Overview down with it.
		const gathered = await this.needs
			.read({
				queueKey: newest.queue.key,
				queueName: newest.queue.name,
				dir,
				file,
				run: newest.entry.summary,
				log: newest.entry.log,
				reportFile: report,
				reportId: reportIdOf("run", newest.queue.key, runId),
			})
			.catch(() => undefined);
		if (!gathered) return undefined;
		// DASH-08: what the person ticked, here or on the report's page. The list kept above is not changed.
		const notes = latestNotes(await this.runNotes(newest.queue.key, runId));
		const items = gathered.items.map((item) => {
			const note = notes.get(item.key);
			return note?.done ? { ...item, done: doneOf(note) } : item;
		});
		return { ...gathered, items, open: items.filter((item) => !item.done).length };
	}

	/**
	 * What changes when anything a page shows changes, for the live streams. A cheap stat of each log, of the reports
	 * folder (a report is written after its run's last event), and of the plan's cache: whether a run starts attached to
	 * the panel follows the plan (D-64), so a page shows the change as soon as the gate hears it from Relay.
	 */
	async fingerprint(): Promise<string> {
		const parts: string[] = [
			String(this.notesWritten),
			...(this.agentDir === undefined ? [] : [String(await mtime(planCachePath(this.agentDir)))]),
		];
		for (const key of await this.queueKeys()) {
			const dir = join(this.home, key);
			parts.push(
				key,
				String(await mtime(join(dir, "queue.json"))),
				String(await mtime(join(dir, "supervisor.pid"))),
				String(await mtime(join(dir, "control.jsonl"))),
				String(await mtime(join(dir, "reports"))),
			);
			for (const id of await listDirs(join(dir, "runs"))) {
				const info = await stat(join(dir, "runs", id, "events.jsonl")).catch(() => undefined);
				if (info) parts.push(id, String(info.size));
			}
		}
		return parts.join("|");
	}

	private async latestProgress(
		key: string,
		run: PanelRunSummary | undefined,
	): Promise<Map<string, NonNullable<PanelTask["progress"]>>> {
		const progress = new Map<string, NonNullable<PanelTask["progress"]>>();
		const dir = this.queueDir(key);
		if (!dir || !run || run.finishedAt !== undefined) {
			return progress;
		}
		for (const event of await this.readEvents(join(dir, "runs", run.id, "events.jsonl"))) {
			if (event.type === "attempt.progress" && event.taskId) {
				progress.set(event.taskId, {
					turn: numberOf(event.turn) ?? 0,
					costUsd: numberOf(event.costUsd) ?? 0,
					at: Date.parse(event.ts),
				});
			}
		}
		return progress;
	}

	/** A run log's records, read from where the last read of it stopped. */
	async readEvents(file: string): Promise<readonly PanelEvent[]> {
		return (await this.readLog(file))?.events ?? [];
	}
}

/** A run ended with `run.finished`; it runs while its queue's run is alive and it is the queue's latest; else it stopped. */
export function runState(run: PanelRunSummary, queue: PanelQueue): PanelRunState {
	if (run.finishedAt !== undefined) return "finished";
	return queue.run !== undefined && queue.lastRun?.id === run.id ? "running" : "stopped";
}

export function toPanelTask(task: Task, progress?: PanelTask["progress"]): PanelTask {
	const last = task.history.at(-1);
	let costUsd = 0;
	let turns = 0;
	for (const record of task.history) {
		costUsd += record.costUsd ?? 0;
		turns += record.turns ?? 0;
	}
	return {
		id: task.id,
		title: task.title,
		brief: task.brief,
		status: task.status,
		priority: task.priority,
		attempts: task.attempts,
		maxAttempts: task.maxAttempts,
		branch: task.branch,
		...(upstreamsOf(task).length === 0 ? {} : { dependsOn: upstreamsOf(task) }),
		budgets: { turns: task.budgets.turns, ...(task.budgets.usd === undefined ? {} : { usd: task.budgets.usd }) },
		source:
			task.source.kind === "issue"
				? { kind: "issue", number: task.source.number, url: task.source.url }
				: { kind: task.source.kind },
		...(task.route ? { route: { tier: task.route.tier, model: task.route.model, row: task.route.row } } : {}),
		...(task.pullRequest ? { pullRequest: task.pullRequest.url } : {}),
		...(task.lastFailure ? { lastFailure: task.lastFailure } : {}),
		...(task.parkedReason ? { parkedReason: task.parkedReason } : {}),
		...(task.removedReason ? { removedReason: task.removedReason } : {}),
		...(task.splitFrom ? { splitFrom: task.splitFrom } : {}),
		...(last ? { lastOutcome: last.outcome } : {}),
		...(last?.failingCommand ? { failingCommand: last.failingCommand } : {}),
		costUsd,
		turns,
		createdAt: task.createdAt,
		updatedAt: task.updatedAt,
		...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
		...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
		...(task.status === "running" && progress ? { progress } : {}),
	};
}

/** Who was paid for an event's spend. */
export function eventModel(event: PanelEvent, workerModel: string | undefined): string {
	if (event.type === "attempt.finished") {
		return workerModel ?? "unknown model";
	}
	if (event.type === "run.cost") {
		return typeof event.model === "string" ? event.model : "unknown model";
	}
	return typeof event.decider === "string" ? event.decider : "unknown model";
}

/**
 * One run's log, with its total added as a `run.cost` event when nothing in it is itemized. Runs logged before attempts
 * carried their own cost recorded spend once, on `run.finished`; without this, spend and the indicators would leave
 * those runs out while the run list counts them. A run with itemized spend is returned as it is, since its
 * `run.finished` total repeats the items.
 */
export function withRunTotal(events: readonly PanelEvent[]): PanelEvent[] {
	if (events.some((event) => eventCost(event) > 0)) return [...events];
	const finished = [...events].reverse().find((event) => event.type === "run.finished");
	const cost = finished ? numberOf(finished.costUsd) : undefined;
	if (!finished || cost === undefined || cost <= 0) return [...events];
	const started = events.find((event) => event.type === "run.started");
	const model = typeof started?.model === "string" ? started.model : undefined;
	return [...events, { ts: finished.ts, type: "run.cost", costUsd: cost, ...(model ? { model } : {}) }];
}

/**
 * Each event that spent money, with the model paid: a worker's attempt goes to the model its task was routed to or
 * started on, else the run's; the Decider's routing, consults, reviews and plans go to the Decider.
 */
export function spendItems(events: readonly PanelEvent[]): SpendItem[] {
	const items: SpendItem[] = [];
	const workers = new WorkerModels();
	for (const event of events) {
		workers.see(event);
		const usd = eventCost(event);
		const at = Date.parse(event.ts);
		if (usd <= 0 || !Number.isFinite(at)) continue;
		items.push({ at, usd, model: eventModel(event, workers.of(event.taskId)) });
	}
	return items;
}

/** A run's spend from its log, with its total standing in for runs that itemized nothing (`withRunTotal`). */
export function runSpend(events: readonly PanelEvent[]): RunSpend {
	const items = spendItems(withRunTotal(events));
	const attempts: AttemptEnd[] = [];
	const workers = new WorkerModels();
	for (const event of events) {
		workers.see(event);
		const at = Date.parse(event.ts);
		const tokens = finishedTokens(event);
		if (!tokens || !Number.isFinite(at)) continue;
		const budget = boundBudget(event);
		attempts.push({ at, ...(budget ? { budget } : {}), model: eventModel(event, workers.of(event.taskId)), tokens });
	}
	return { items, attempts, models: [...new Set(items.map((item) => item.model))] };
}

/** The model a task's worker is paid on: the one its route or attempt named, else the run's. */
class WorkerModels {
	private run: string | undefined;
	private readonly tasks = new Map<string, string>();

	see(event: PanelEvent): void {
		if (event.type === "run.started" && typeof event.model === "string") this.run = event.model;
		if (
			(event.type === "route.assigned" || event.type === "attempt.started") &&
			event.taskId &&
			typeof event.model === "string"
		) {
			this.tasks.set(event.taskId, event.model);
		}
	}

	of(taskId: string | undefined): string | undefined {
		return (taskId && this.tasks.get(taskId)) || this.run;
	}
}

export function computeSpend(
	queues: ReadonlyArray<{ queue: PanelQueue; events: PanelEvent[] }>,
	now: number,
): PanelSpend {
	const today = startOfUtcDay(now);
	const week = today - 6 * DAY_MS;
	const month = today - 29 * DAY_MS;
	const spend: PanelSpend = { todayUsd: 0, weekUsd: 0, monthUsd: 0, byRepo: {}, byModel: {}, daily: [] };
	const daily = new Map<string, number>();
	for (let day = month; day <= today; day += DAY_MS) {
		daily.set(new Date(day).toISOString().slice(0, 10), 0);
	}
	for (const { queue, events } of queues) {
		for (const { at, usd: cost, model } of spendItems(events)) {
			if (at < month) continue;
			spend.monthUsd += cost;
			if (at >= week) spend.weekUsd += cost;
			if (at >= today) spend.todayUsd += cost;
			spend.byRepo[queue.name] = (spend.byRepo[queue.name] ?? 0) + cost;
			spend.byModel[model] = (spend.byModel[model] ?? 0) + cost;
			const day = new Date(at).toISOString().slice(0, 10);
			daily.set(day, (daily.get(day) ?? 0) + cost);
		}
	}
	spend.daily = [...daily].map(([day, usd]) => ({ day, usd }));
	return spend;
}

/** Plans are made before a run, so their spend is read from the plan records, as a `plan.created` event. */
export async function planEvents(dir: string): Promise<PanelEvent[]> {
	const events: PanelEvent[] = [];
	const plansDir = join(dir, "plans");
	const names = await readdir(plansDir).catch(() => [] as string[]);
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const plan = JSON.parse(await readFile(join(plansDir, name), "utf8")) as Record<string, unknown>;
			const createdAt = numberOf(plan.createdAt);
			if (createdAt === undefined) continue;
			const tokens = tokenBucketsOf(plan.tokens);
			events.push({
				ts: new Date(createdAt).toISOString(),
				type: "plan.created",
				costUsd: numberOf(plan.costUsd) ?? 0,
				...(typeof plan.decider === "string" ? { decider: plan.decider } : {}),
				// PRO-04: the planning calls' tokens, for the Router page's frontier comparison.
				...(tokens ? { tokens } : {}),
			});
		} catch {
			// A plan record being written is read on the next pass.
		}
	}
	return events;
}

async function reportFile(dir: string, runId: string): Promise<string | undefined> {
	const names = await readdir(join(dir, "reports")).catch(() => [] as string[]);
	const name = names.find((candidate) => candidate.endsWith(`-run-${runId}.md`));
	return name ? join(dir, "reports", name) : undefined;
}

/**
 * The runs a queue has a report for, from one read of its reports folder, each with its report's file name: every id a
 * name ends `-run-<id>.md` with, as `reportFile` matches one run. A long table's file beside a report names no run.
 */
async function reportNames(dir: string): Promise<Map<string, string>> {
	const runs = new Map<string, string>();
	for (const name of await readdir(join(dir, "reports")).catch(() => [] as string[])) {
		if (!name.endsWith(".md")) continue;
		for (let at = name.indexOf("-run-"); at >= 0; at = name.indexOf("-run-", at + 1)) {
			const id = name.slice(at + "-run-".length, -".md".length);
			if (!runs.has(id)) runs.set(id, name);
		}
	}
	return runs;
}

/** A note that says an item is done, as the pages show it. */
export function doneOf(note: RunNote): { at: number; text?: string } {
	return { at: Date.parse(note.at) || 0, ...(note.text ? { text: note.text } : {}) };
}

/** `work` over every item, at most `limit` at once, with the results in the items' order. */
export async function mapLimited<T, R>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await work(items[index] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

async function listDirs(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function mtime(file: string): Promise<number> {
	return (await stat(file).catch(() => undefined))?.mtimeMs ?? 0;
}

export function tildePath(path: string): string {
	const home = homedir();
	return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function startOfUtcDay(at: number): number {
	return Math.floor(at / DAY_MS) * DAY_MS;
}

function numberOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
