import {
	DAEMON_WORKER_RESUME_GOAL_ENV,
	type DaemonCreateCommand,
	type DaemonWorkerDescriptor,
} from "./daemon-worker-protocol.js";
import type { WorkerRecoveryRecord } from "./worker-recovery-journal.js";

/** The wait before each relaunch inside the rolling window. Its length is how many relaunches one window allows. */
export const GOAL_RELAUNCH_DELAYS_MS = [2_000, 10_000, 30_000, 120_000, 300_000] as const;
export const GOAL_RELAUNCH_WINDOW_MS = 60 * 60 * 1000;

/** Whether a worker's root session last reported an active goal to the recovery journal. */
export function rootGoalWasActive(records: readonly WorkerRecoveryRecord[], rootActiveSessionId: string): boolean {
	return records.some((record) => record.activeSessionId === rootActiveSessionId && record.goalActive === true);
}

/**
 * Decides whether a crashed worker may be relaunched again for its goal. Returns the wait before relaunching and the
 * relaunch times to persist, or undefined once the rolling window's relaunches are used up.
 */
export function nextGoalRelaunch(
	relaunchedAt: readonly string[] | undefined,
	now: number,
): { delayMs: number; relaunchedAt: string[] } | undefined {
	const recent = (relaunchedAt ?? []).filter((at) => {
		const time = Date.parse(at);
		return Number.isFinite(time) && now - time < GOAL_RELAUNCH_WINDOW_MS;
	});
	if (recent.length >= GOAL_RELAUNCH_DELAYS_MS.length) {
		return undefined;
	}
	return { delayMs: GOAL_RELAUNCH_DELAYS_MS[recent.length], relaunchedAt: [...recent, new Date(now).toISOString()] };
}

/**
 * The create command that reopens a worker's root session in its own directory and asks the new worker to resume the
 * goal. Undefined when the descriptor does not say which session or directory that is.
 */
export function goalRelaunchCommand(descriptor: DaemonWorkerDescriptor): DaemonCreateCommand | undefined {
	const sessionPath = descriptor.createCommand.sessionPath ?? descriptor.sessionFile;
	if (!sessionPath || !descriptor.cwd || descriptor.createCommand.noSession) {
		return undefined;
	}
	return {
		type: "create",
		sessionPath,
		config: {
			cwd: descriptor.cwd,
			...(descriptor.sessionDir !== undefined ? { sessionDir: descriptor.sessionDir } : {}),
			...(descriptor.telemetryDisabled ? { telemetryDisabled: true } : {}),
		},
		launchEnv: { [DAEMON_WORKER_RESUME_GOAL_ENV]: "1" },
	};
}
