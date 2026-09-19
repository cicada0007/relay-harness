/**
 * A queue run's task sessions (DASHBOARD §4 Runs, DASH-09): one per attempt, since each attempt is one agent session
 * working one task. They are read from the run's own attempt records, never from the sessions' files:
 * - `attempt.started` opens one, with the branch it works on;
 * - each `attempt.progress` gives its turns and spend so far;
 * - `attempt.finished` closes it with the turns, spend, outcome, commit and budget that bound, as the report counts them
 *   (D-44, D-54), so a row and the report agree.
 * The model is the one spend by model pays for the attempt: its task's routed or started model, else the run's.
 *
 * DASH-11: the session files the attempt wrote come from the same records: the one `attempt.started` says it goes on
 * with, and each `attempt.session` names when the runner starts one. A log older than that link names none. They are
 * paths on this machine, for the panel to open; no row, page or snapshot is given them.
 */

import type { PanelBudget, PanelEvent } from "./api-types.js";
import { boundBudget } from "./run-log.js";

export interface AttemptSession {
	taskId: string;
	attempt: number;
	branch?: string;
	model?: string;
	startedAt?: number;
	finishedAt?: number;
	/** Whether its `attempt.finished` is in the log. */
	finished: boolean;
	outcome?: string;
	turns?: number;
	costUsd?: number;
	budget?: PanelBudget;
	commit?: string;
	/** The session files it wrote, oldest first, as its records name them (DASH-11); none in an older log. */
	sessionFiles: string[];
}

const ATTEMPT_EVENTS = new Set(["attempt.started", "attempt.session", "attempt.progress", "attempt.finished"]);

/** Every attempt a run log records, in the order each first appears. */
export function attemptSessions(events: readonly PanelEvent[]): AttemptSession[] {
	const sessions = new Map<string, AttemptSession>();
	const workerModels = new Map<string, string>();
	let runModel: string | undefined;
	for (const event of events) {
		if (event.type === "run.started" && typeof event.model === "string") runModel = event.model;
		const { taskId } = event;
		if (!taskId) continue;
		if ((event.type === "route.assigned" || event.type === "attempt.started") && typeof event.model === "string") {
			workerModels.set(taskId, event.model);
		}
		if (!ATTEMPT_EVENTS.has(event.type)) continue;
		const attempt = numberOf(event.attempt) ?? 1;
		const key = `${taskId} ${attempt}`;
		const session = sessions.get(key) ?? { taskId, attempt, finished: false, sessionFiles: [] };
		sessions.set(key, session);
		const at = Date.parse(event.ts);
		// Routing comes after the attempt starts, so the model is the one known at the attempt's latest record, as the
		// spend by model has it when the attempt's cost is recorded.
		const model = workerModels.get(taskId) ?? runModel;
		if (model) session.model = model;
		if (event.type === "attempt.started" || event.type === "attempt.session") {
			if (
				typeof event.sessionFile === "string" &&
				event.sessionFile &&
				!session.sessionFiles.includes(event.sessionFile)
			) {
				session.sessionFiles.push(event.sessionFile);
			}
		}
		if (event.type === "attempt.session") continue;
		if (event.type === "attempt.started") {
			if (Number.isFinite(at)) session.startedAt ??= at;
			if (typeof event.branch === "string") session.branch = event.branch;
		} else if (event.type === "attempt.progress") {
			if (Number.isFinite(at)) session.startedAt ??= at;
			session.turns = numberOf(event.turn) ?? session.turns;
			session.costUsd = numberOf(event.costUsd) ?? session.costUsd;
		} else {
			session.finished = true;
			session.startedAt = numberOf(event.startedAt) ?? session.startedAt;
			session.finishedAt = numberOf(event.finishedAt) ?? (Number.isFinite(at) ? at : undefined);
			if (typeof event.outcome === "string") session.outcome = event.outcome;
			session.turns = numberOf(event.turns) ?? session.turns;
			session.costUsd = numberOf(event.costUsd) ?? session.costUsd;
			const budget = boundBudget(event);
			if (budget) session.budget = budget;
			if (typeof event.commit === "string") session.commit = event.commit;
		}
	}
	return [...sessions.values()];
}

/**
 * Whether each session works now, ended, or stopped under its run, in the sessions' order. An attempt with no record of
 * its end works now when its run is running and no later attempt of its task has started: a run can work several tasks
 * at once (the supervisor's `concurrency`), so it is not only the latest such of the run. In a run that is not running,
 * or once a later attempt of its task started, it stopped.
 */
export function attemptStates(
	sessions: ReadonlyArray<Pick<AttemptSession, "taskId" | "attempt" | "finished">>,
	runRunning: boolean,
): Array<"running" | "finished" | "stopped"> {
	const latest = new Map<string, number>();
	for (const session of sessions) {
		latest.set(session.taskId, Math.max(latest.get(session.taskId) ?? session.attempt, session.attempt));
	}
	return sessions.map((session) => {
		if (session.finished) return "finished";
		return runRunning && latest.get(session.taskId) === session.attempt ? "running" : "stopped";
	});
}

function numberOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
