/**
 * The Schedules page (PRO-01, DASHBOARD §5): what runs later or on a timetable on this machine.
 *
 * - `relay schedule` entries and a person's `/heartbeat`s, read from the agent daemons the way `relay schedule list
 *   --all` reads them. The agent's own heartbeats for its subagents are its plumbing inside one session, not something
 *   a person scheduled, and are left out.
 * - Unattended queue runs: the runs `queue run --unattended`, the panel or relayevals.com started with nobody at a
 *   terminal, which their `run.started` record marks. One row per repository, its runs as its fires.
 *
 * This is the machine's own view, so a scheduled prompt's text, its session and folder are here. What `relay remote`
 * sends of the same is `core/fleet/schedules.ts`: numbers, and a label only its person typed.
 */

import { type DaemonInfo, discoverDaemons } from "../cli/daemon-ps.js";
import { type AgentCronJob, isAgentCronJob, isHeartbeatCronJob, withReadableFires } from "../core/cron-jobs.js";
import { DaemonClient } from "../modes/daemon/daemon-client.js";
import type {
	PanelRunRow,
	PanelScheduledJob,
	PanelScheduleFire,
	PanelScheduleListing,
	PanelSchedules,
	PanelUnattendedRuns,
} from "./api-types.js";
import type { PanelState } from "./state.js";

const DAEMON_TIMEOUT_MS = 3_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A repository whose last unattended run is older than this, and none is live, is not listed. */
const UNATTENDED_WINDOW_MS = 30 * DAY_MS;
/** Fires kept per repository's unattended runs, as a job keeps its own. */
const MAX_UNATTENDED_FIRES = 50;

export interface ScheduledJobsRead {
	jobs: AgentCronJob[];
	listed: PanelScheduleListing;
}

/** Reads every scheduled job on the machine; tests stand in for the daemons. */
export type ScheduledJobsReader = () => Promise<ScheduledJobsRead>;

/**
 * Asks each daemon that answers for its jobs, inactive ones too. A daemon of an older build still answers `cron_list`,
 * so it is asked as well. No daemon at all is `no_daemon`: nothing scheduled can fire here until one starts. A daemon
 * that does not answer, or daemons that cannot be listed, is `partial`, never an empty list said as if complete.
 */
export function daemonScheduledJobs(discover: () => Promise<DaemonInfo[]> = discoverDaemons): ScheduledJobsReader {
	return async () => {
		let daemons: DaemonInfo[];
		try {
			daemons = await discover();
		} catch {
			return { jobs: [], listed: "partial" };
		}
		const answering = daemons.filter((daemon) => daemon.status === "current" || daemon.status === "stale");
		let missed = daemons.some((daemon) => daemon.status === "unreachable");
		if (answering.length === 0) {
			return { jobs: [], listed: missed ? "partial" : "no_daemon" };
		}
		const jobs = new Map<string, AgentCronJob>();
		for (const daemon of answering) {
			const client = new DaemonClient(daemon.socketPath);
			try {
				await client.connect(DAEMON_TIMEOUT_MS);
				await client.waitForHello(DAEMON_TIMEOUT_MS);
				const response = await client.request({ type: "cron_list", includeInactive: true }, DAEMON_TIMEOUT_MS);
				const listed =
					response.success && response.data && typeof response.data === "object"
						? (response.data as { jobs?: unknown }).jobs
						: undefined;
				if (!Array.isArray(listed)) {
					missed = true;
					continue;
				}
				for (const entry of listed) {
					if (isAgentCronJob(entry)) jobs.set(entry.id, withReadableFires(entry));
				}
			} catch {
				missed = true;
			} finally {
				client.close();
			}
		}
		return { jobs: [...jobs.values()], listed: missed ? "partial" : "all" };
	};
}

/** The machine's schedules, for the panel's page and, stripped to numbers, for `relay remote`. */
export async function readSchedules(input: {
	state: PanelState;
	jobs: ScheduledJobsReader;
	now?: number;
}): Promise<PanelSchedules> {
	const now = input.now ?? Date.now();
	const read = await input.jobs();
	return {
		listed: read.listed,
		jobs: read.jobs.flatMap((job) => panelJob(job) ?? []),
		unattended: await unattendedRuns(input.state, now),
	};
}

function panelJob(job: AgentCronJob): PanelScheduledJob | undefined {
	// The agent's own heartbeats for its subagents: plumbing inside a session, not a person's schedule.
	if (job.source === "rlm_heartbeat") return undefined;
	const heartbeat = isHeartbeatCronJob(job);
	return {
		id: job.id,
		kind: heartbeat ? "heartbeat" : job.schedule.kind,
		status: job.status,
		...(job.label ? { label: job.label } : {}),
		expression: job.schedule.expression,
		prompt: job.prompt,
		sessionId: job.sessionId,
		cwd: job.cwd,
		...optionalEpoch("nextRunAt", job.nextRunAt),
		...optionalEpoch("lastRunAt", job.lastRunAt),
		...(job.lastError ? { lastError: job.lastError } : {}),
		runCount: job.runCount,
		fires: (job.fires ?? []).map((fire) => ({
			at: fire.at,
			outcome: fire.outcome,
			...(fire.durationMs === undefined ? {} : { durationMs: fire.durationMs }),
			...(fire.sessionId ? { runId: fire.sessionId } : {}),
		})),
	};
}

/**
 * One row per repository that has run unattended: live now, or within the last 30 days. A run is unattended when its
 * `run.started` says so; runs from before that mark are not counted, since nothing says whether anyone was there.
 */
async function unattendedRuns(state: PanelState, now: number): Promise<PanelUnattendedRuns[]> {
	const byQueue = new Map<string, { name: string; runs: Array<{ run: PanelRunRow; until?: number }> }>();
	for (const run of await state.allRuns()) {
		const started = (await state.runLog(run.queueKey, run.id))?.totals.started;
		if (started?.unattended !== true) continue;
		const until = typeof started.until === "string" ? Date.parse(started.until) : Number.NaN;
		const entry = byQueue.get(run.queueKey) ?? { name: run.queueName, runs: [] };
		entry.runs.push({ run, ...(Number.isFinite(until) ? { until } : {}) });
		byQueue.set(run.queueKey, entry);
	}
	const rows: PanelUnattendedRuns[] = [];
	for (const [queueKey, { name, runs }] of byQueue) {
		// Newest first, as `allRuns` lists them.
		const live = runs.find((entry) => entry.run.state === "running");
		const latest = runs[0];
		if (!latest) continue;
		if (
			!live &&
			now - (latest.run.finishedAt ?? latest.run.lastEventAt ?? latest.run.startedAt) > UNATTENDED_WINDOW_MS
		) {
			continue;
		}
		rows.push({
			queueKey,
			queueName: name,
			live: live !== undefined,
			...(live?.until === undefined ? {} : { endsAt: live.until }),
			lastRunAt: latest.run.startedAt,
			runCount: runs.length,
			fires: runs
				.slice(0, MAX_UNATTENDED_FIRES)
				.reverse()
				.map(({ run }) => runFire(run)),
		});
	}
	return rows.sort(
		(left, right) => Number(right.live) - Number(left.live) || (right.lastRunAt ?? 0) - (left.lastRunAt ?? 0),
	);
}

/** A queue run as a fire: working now, finished, or stopped without its last word. */
function runFire(run: PanelRunRow): PanelScheduleFire {
	if (run.state === "running") return { at: run.startedAt, outcome: "running", runId: run.id };
	const end = run.finishedAt ?? run.lastEventAt;
	return {
		at: run.startedAt,
		outcome: run.state === "finished" ? "ran" : "interrupted",
		...(end === undefined ? {} : { durationMs: Math.max(0, end - run.startedAt) }),
		runId: run.id,
	};
}

function optionalEpoch<K extends string>(key: K, iso: string | undefined): Partial<Record<K, number>> {
	const at = iso === undefined ? Number.NaN : Date.parse(iso);
	return Number.isFinite(at) ? ({ [key]: at } as Partial<Record<K, number>>) : {};
}
