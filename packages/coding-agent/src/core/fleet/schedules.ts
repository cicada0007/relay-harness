/**
 * The `schedules` block of what `relay remote` sends (PRO-01, DASHBOARD §5): this machine's schedules as numbers.
 *
 * ── WHAT A SCHEDULE SENDS, AND WHAT IT NEVER DOES ──
 *
 * Each row is an id, a kind and a status, when it fires next and fired last, how often it has, and its fires: when,
 * what came of each, how long it took, and the session or queue run it started. An unattended queue run is a row too,
 * under its repository's key, with when it stops starting tasks. The machine is the snapshot's own.
 *
 * Never sent: a schedule's prompt, its schedule expression as written, the session file, the folder it runs in, or
 * its last error. The one text is a label, and only the label a person typed for it with `relay schedule add --label` or
 * `edit --label` (D-57's amendment for PRO-01): bounded like a task title, its first line at most 200 characters, with
 * anything that looks like a path replaced by "…". A heartbeat's label can be the agent's own words, so it is never
 * sent; an unattended run has none.
 *
 * relayevals.com's schema is closed, and a site older than this block refuses a snapshot that carries it. The block is
 * an extension (`SCHEDULES_EXTENSION`, in `extensions.ts`'s list), so the snapshot then goes without it and sync never
 * stops over it.
 */

import type {
	PanelScheduledJob,
	PanelScheduleFire,
	PanelScheduleListing,
	PanelSchedules,
	PanelUnattendedRuns,
} from "../../panel/api-types.js";
import type { SnapshotExtension } from "./extensions.js";
import { type FleetSnapshot, sanitizeLine } from "./snapshot.js";

export const SCHEDULE_LIMITS = {
	entries: 50,
	fires: 20,
	label: 200,
} as const;

/** A finished or cancelled schedule is sent for this long after it last changed; one still active always is. */
const DONE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const SCHEDULE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUEUE_KEY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const RUN_ID = /^[A-Za-z0-9-]+$/;

export type FleetScheduleKind = "once" | "cron" | "interval" | "heartbeat" | "unattended";
export type FleetScheduleStatus = "active" | "paused" | "completed" | "cancelled";

export interface FleetScheduleFire {
	at: number;
	outcome: PanelScheduleFire["outcome"];
	durationMs?: number;
	runId?: string;
}

export interface FleetSchedule {
	/** A job's UUID, or an unattended row's `owner/name`. */
	id: string;
	kind: FleetScheduleKind;
	status: FleetScheduleStatus;
	/** Only what a person typed for it, on a scheduled prompt. */
	label?: string;
	nextRunAt?: number;
	lastRunAt?: number;
	/** An unattended run's `--until`. */
	endsAt?: number;
	runCount: number;
	/** Oldest first, the newest SCHEDULE_LIMITS.fires. */
	fires: FleetScheduleFire[];
}

export interface FleetSchedules {
	listed: PanelScheduleListing;
	/** How many there are before the cap on `entries`. */
	total: number;
	entries: FleetSchedule[];
}

/**
 * The machine's schedules as the snapshot carries them: the live unattended runs first, then what fires next, then what
 * is paused, then what finished in the last 30 days, at most SCHEDULE_LIMITS.entries of them.
 */
export function toFleetSchedules(view: PanelSchedules, now: number): FleetSchedules {
	const rows = [
		...view.unattended.flatMap((row) => unattendedRow(row) ?? []),
		...view.jobs.flatMap((job) => jobRow(job, now) ?? []),
	].sort(byInterest);
	return {
		listed: view.listed,
		total: rows.length,
		entries: rows.slice(0, SCHEDULE_LIMITS.entries),
	};
}

function jobRow(job: PanelScheduledJob, now: number): FleetSchedule | undefined {
	if (!SCHEDULE_ID.test(job.id)) return undefined;
	const done = job.status === "completed" || job.status === "cancelled";
	if (done && now - latestOf(job) > DONE_WINDOW_MS) return undefined;
	const label = job.kind === "heartbeat" || job.label === undefined ? "" : labelLine(job.label);
	return {
		id: job.id,
		kind: job.kind,
		status: job.status,
		...(label ? { label } : {}),
		...epoch("nextRunAt", job.status === "active" ? job.nextRunAt : undefined),
		...epoch("lastRunAt", job.lastRunAt),
		runCount: count(job.runCount),
		fires: fleetFires(job.fires),
	};
}

function unattendedRow(row: PanelUnattendedRuns): FleetSchedule | undefined {
	if (!QUEUE_KEY.test(row.queueKey) || row.queueKey.length > 120) return undefined;
	return {
		id: row.queueKey,
		kind: "unattended",
		status: row.live ? "active" : "completed",
		...epoch("lastRunAt", row.lastRunAt),
		...epoch("endsAt", row.live ? row.endsAt : undefined),
		runCount: count(row.runCount),
		fires: fleetFires(row.fires),
	};
}

/** The newest fires, as numbers; a run id only when it is one. */
function fleetFires(fires: readonly PanelScheduleFire[]): FleetScheduleFire[] {
	return fires
		.filter((fire) => Number.isFinite(fire.at) && fire.at >= 0)
		.slice(-SCHEDULE_LIMITS.fires)
		.map((fire) => ({
			at: Math.round(fire.at),
			outcome: fire.outcome,
			...(fire.durationMs === undefined || !Number.isFinite(fire.durationMs)
				? {}
				: { durationMs: Math.max(0, Math.round(fire.durationMs)) }),
			...(fire.runId !== undefined && fire.runId.length <= 40 && RUN_ID.test(fire.runId)
				? { runId: fire.runId }
				: {}),
		}));
}

/** A label as a task title leaves the machine: its first line, paths replaced, at most 200 characters. */
function labelLine(label: string): string {
	return sanitizeLine(label.split(/\r?\n|\r/u, 1)[0] ?? "", SCHEDULE_LIMITS.label);
}

const RANK: Record<FleetScheduleStatus, number> = { active: 1, paused: 2, completed: 3, cancelled: 3 };

function byInterest(left: FleetSchedule, right: FleetSchedule): number {
	const rank = (row: FleetSchedule) => (row.kind === "unattended" && row.status === "active" ? 0 : RANK[row.status]);
	const difference = rank(left) - rank(right);
	if (difference !== 0) return difference;
	if (rank(left) === 1) {
		return (left.nextRunAt ?? Number.POSITIVE_INFINITY) - (right.nextRunAt ?? Number.POSITIVE_INFINITY);
	}
	return (right.lastRunAt ?? 0) - (left.lastRunAt ?? 0);
}

function latestOf(job: PanelScheduledJob): number {
	return Math.max(job.lastRunAt ?? 0, job.fires.at(-1)?.at ?? 0);
}

function epoch<K extends string>(key: K, value: number | undefined): Partial<Record<K, number>> {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? ({ [key]: Math.round(value) } as Partial<Record<K, number>>)
		: {};
}

function count(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/**
 * Keeps the snapshot under `maxBytes` before the queues are cut: each schedule keeps its five newest fires, then none.
 * The rows themselves, and their counts, stay.
 */
export function fitScheduleFires<T extends { schedules?: FleetSchedules }>(snapshot: T, maxBytes: number): T {
	const size = () => Buffer.byteLength(JSON.stringify(snapshot));
	if (!snapshot.schedules || size() <= maxBytes) return snapshot;
	for (const keep of [5, 0]) {
		for (const entry of snapshot.schedules.entries) entry.fires = keep === 0 ? [] : entry.fires.slice(-keep);
		if (size() <= maxBytes) break;
	}
	return snapshot;
}

/** The block as an extension (PRO-05): a site that does not know `schedules` yet is sent the snapshot without it. */
export const SCHEDULES_EXTENSION: SnapshotExtension = {
	name: "schedules",
	fields: ["schedules"],
	strip(snapshot: FleetSnapshot): void {
		delete snapshot.schedules;
	},
};
