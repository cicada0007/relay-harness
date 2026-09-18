/**
 * The panel's view of this machine's queues, read from the files the engine writes (D-54).
 *
 * Queues live at `<supervisor home>/<owner>/<name>/`. Every view is built from those files when it is asked for; the one
 * thing kept between requests is each run log's parsed events. A log (`runs/<id>/events.jsonl`) is read whole again
 * when its size or modification time has changed, and not otherwise. A page following a live run asks only for the
 * events after the ones it already has (`from`), but the log behind that answer is still read whole.
 */

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
	BLUEPRINT_PATH,
	orderedTasks,
	parseEventLog,
	type QueueFile,
	runningSupervisor,
	type Task,
} from "@relay/supervisor";
import { AttachedRuns } from "../core/queue/control.js";
import { cachedPlan, planCachePath } from "../core/relay-account/plan.js";
import type {
	LiveCard,
	PanelEvent,
	PanelOverview,
	PanelQueue,
	PanelQueueDetail,
	PanelRunDetail,
	PanelRunRow,
	PanelRunSummary,
	PanelSpend,
	PanelTask,
	PanelTaskStatus,
} from "./api-types.js";
import { lastActionOf } from "./event-words.js";
import { renderReport } from "./markdown.js";

const QUEUE_KEY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const RUN_ID = /^[A-Za-z0-9-]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A run that has not touched its lock this long is shown as not responding. */
const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

interface CachedLog {
	size: number;
	mtimeMs: number;
	events: PanelEvent[];
}

export class PanelState {
	private readonly logs = new Map<string, CachedLog>();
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
		const runs = await this.runs(key);
		const repo = file.repo;
		return {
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
			...(this.agentDir !== undefined && !cachedPlan(this.agentDir).plan.limits.unattended
				? { startsAttached: true }
				: {}),
			...(runs[0] ? { lastRun: runs[0] } : {}),
			blueprint: existsSync(join(repo.path, BLUEPRINT_PATH)),
		};
	}

	async queueDetail(key: string): Promise<PanelQueueDetail | undefined> {
		const queue = await this.queue(key);
		const file = await this.readQueueFile(key);
		if (!queue || !file) {
			return undefined;
		}
		const runs = await this.runs(key);
		const progress = await this.latestProgress(key, runs[0]);
		return {
			queue,
			tasks: orderedTasks(file.tasks).map((task) => {
				const view = toPanelTask(task, progress.get(task.id));
				return view.status === "running" && !queue.run ? { ...view, stopped: true } : view;
			}),
			runs,
		};
	}

	/** Every run of a queue, newest first. */
	async runs(key: string): Promise<PanelRunSummary[]> {
		const dir = this.queueDir(key);
		if (!dir) {
			return [];
		}
		const summaries: PanelRunSummary[] = [];
		for (const id of await listDirs(join(dir, "runs"))) {
			if (!RUN_ID.test(id)) {
				continue;
			}
			const events = await this.readEvents(join(dir, "runs", id, "events.jsonl"));
			if (events.length === 0) {
				continue;
			}
			summaries.push(summarizeRun(key, id, events, await reportFile(dir, id)));
		}
		return summaries.sort((left, right) => right.startedAt - left.startedAt);
	}

	/** One run's events, or none when the key or id is not one this home holds. */
	async runEvents(key: string, runId: string): Promise<PanelEvent[]> {
		const dir = this.queueDir(key);
		if (!dir || !RUN_ID.test(runId)) {
			return [];
		}
		return this.readEvents(join(dir, "runs", runId, "events.jsonl"));
	}

	/** Every run on this machine, newest first, with the worker models its attempts used. */
	async allRuns(): Promise<PanelRunRow[]> {
		const rows: PanelRunRow[] = [];
		for (const queue of await this.queues()) {
			const dir = this.queueDir(queue.key);
			if (!dir) continue;
			for (const run of await this.runs(queue.key)) {
				const models = new Set<string>();
				for (const event of await this.readEvents(join(dir, "runs", run.id, "events.jsonl"))) {
					if (
						(event.type === "attempt.started" || event.type === "route.assigned") &&
						typeof event.model === "string"
					) {
						models.add(event.model);
					}
				}
				if (models.size === 0 && run.model) models.add(run.model);
				const live = run.finishedAt === undefined && queue.run !== undefined && queue.lastRun?.id === run.id;
				rows.push({
					...run,
					queueName: queue.name,
					models: [...models].sort(),
					state: run.finishedAt !== undefined ? "finished" : live ? "running" : "stopped",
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

	async runDetail(key: string, runId: string, from = 0): Promise<PanelRunDetail | undefined> {
		const dir = this.queueDir(key);
		if (!dir || !RUN_ID.test(runId)) {
			return undefined;
		}
		const events = await this.readEvents(join(dir, "runs", runId, "events.jsonl"));
		if (events.length === 0) {
			return undefined;
		}
		const report = await reportFile(dir, runId);
		const reportText = report ? await readFile(report, "utf8").catch(() => undefined) : undefined;
		const file = await this.readQueueFile(key);
		return {
			run: summarizeRun(key, runId, events, report),
			queueName: file ? (file.repo.github ?? basename(file.repo.path)) : key,
			events: events.slice(Math.max(0, from)),
			next: events.length,
			...(reportText ? { reportHtml: renderReport(reportText) } : {}),
		};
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
		};
	}

	/**
	 * Whether any run log changed since the last call, for the live stream. A cheap stat of each log, and of the plan's
	 * cache: whether a run starts attached to the panel follows the plan (D-64), so a page shows the change as soon as
	 * the gate hears it from Relay.
	 */
	async fingerprint(): Promise<string> {
		const parts: string[] = this.agentDir === undefined ? [] : [String(await mtime(planCachePath(this.agentDir)))];
		for (const key of await this.queueKeys()) {
			const dir = join(this.home, key);
			parts.push(
				key,
				String(await mtime(join(dir, "queue.json"))),
				String(await mtime(join(dir, "supervisor.pid"))),
				String(await mtime(join(dir, "control.jsonl"))),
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

	/** A run log's events, re-read only when the file changed. */
	async readEvents(file: string): Promise<PanelEvent[]> {
		const info = await stat(file).catch(() => undefined);
		if (!info) {
			this.logs.delete(file);
			return [];
		}
		const cached = this.logs.get(file);
		if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
			return cached.events;
		}
		const text = await readFile(file, "utf8").catch(() => "");
		const events = parseEventLog(text) as PanelEvent[];
		this.logs.set(file, { size: info.size, mtimeMs: info.mtimeMs, events });
		return events;
	}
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
		...(task.dependsOn === undefined ? {} : { dependsOn: task.dependsOn }),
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

export function summarizeRun(
	queueKey: string,
	id: string,
	events: readonly PanelEvent[],
	report: string | undefined,
): PanelRunSummary {
	const started = events.find((event) => event.type === "run.started");
	const finished = [...events].reverse().find((event) => event.type === "run.finished");
	const taskIds: string[] = [];
	let costUsd = 0;
	for (const event of events) {
		if (event.taskId && !taskIds.includes(event.taskId)) taskIds.push(event.taskId);
		costUsd += eventCost(event);
	}
	const tiers =
		started && typeof started.tiers === "object" && started.tiers
			? (started.tiers as Record<string, unknown>)
			: undefined;
	const finishedCost = finished ? numberOf(finished.costUsd) : undefined;
	return {
		queueKey,
		id,
		startedAt: Date.parse((started ?? events[0])?.ts ?? "") || 0,
		...(finished ? { finishedAt: Date.parse(finished.ts) || 0 } : {}),
		...(typeof started?.model === "string" ? { model: started.model } : {}),
		...(tiers
			? {
					tiers: {
						...(typeof tiers.decider === "string" ? { decider: tiers.decider } : {}),
						...(typeof tiers.strong === "string" ? { strong: tiers.strong } : {}),
						...(typeof tiers.fast === "string" ? { fast: tiers.fast } : {}),
					},
				}
			: {}),
		...(typeof finished?.stopReason === "string" ? { stopReason: finished.stopReason } : {}),
		...(finished && numberOf(finished.verified) !== undefined ? { verified: numberOf(finished.verified) } : {}),
		...(finished && numberOf(finished.parked) !== undefined ? { parked: numberOf(finished.parked) } : {}),
		...(finished && numberOf(finished.cancelled) !== undefined ? { cancelled: numberOf(finished.cancelled) } : {}),
		costUsd: finishedCost ?? costUsd,
		taskIds,
		...(typeof started?.sandboxChecks === "boolean" ? { sandboxChecks: started.sandboxChecks } : {}),
		report: report !== undefined,
	};
}

/** What one event spent on models, in US dollars. Worker spend is on `attempt.finished`; the Decider's on its own events. */
export function eventCost(event: PanelEvent): number {
	switch (event.type) {
		case "run.cost":
		case "attempt.finished":
		case "route.assigned":
		case "consult.direction":
		case "review.final":
		case "plan.created":
			return numberOf(event.costUsd) ?? 0;
		default:
			return 0;
	}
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
		const workerModels = new Map<string, string>();
		let runModel: string | undefined;
		for (const event of events) {
			if (event.type === "run.started" && typeof event.model === "string") runModel = event.model;
			if (event.type === "route.assigned" && event.taskId && typeof event.model === "string") {
				workerModels.set(event.taskId, event.model);
			}
			if (event.type === "attempt.started" && event.taskId && typeof event.model === "string") {
				workerModels.set(event.taskId, event.model);
			}
			const cost = eventCost(event);
			const at = Date.parse(event.ts);
			if (cost <= 0 || !Number.isFinite(at) || at < month) continue;
			const model = eventModel(event, (event.taskId && workerModels.get(event.taskId)) || runModel);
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
			events.push({
				ts: new Date(createdAt).toISOString(),
				type: "plan.created",
				costUsd: numberOf(plan.costUsd) ?? 0,
				...(typeof plan.decider === "string" ? { decider: plan.decider } : {}),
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
