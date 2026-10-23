/**
 * The adapter's record of a task in words (D-92). The queue command decides how each task is fitted; the engine applies
 * the choice, logs it and puts it in the task's report, which all read the reasons the decision wrote.
 */

import type { Task, TaskAdaptation } from "./types.js";

/** Each choice and why, in the order a person reads them: the tier, the plan, the sub-agents, the checks. */
export function adaptationReasons(adaptation: TaskAdaptation): string[] {
	const { reasons } = adaptation;
	return [reasons.tier, reasons.plan, reasons.subagentDepth, reasons.checks];
}

/** One line: "strong tier: tasks like this passed 3 of 10 times on fast here; single run: …; …". */
export function describeAdaptation(adaptation: TaskAdaptation): string {
	return adaptationReasons(adaptation).join("; ");
}

/**
 * Whether the adapter may still fit a task: it has a route, no adaptation yet, and has not started. A task that has an
 * attempt, a session or a release pin keeps what it started with, as its route is kept (D-46, D-88).
 */
export function adaptable(task: Task): boolean {
	return (
		task.route !== undefined &&
		task.adaptation === undefined &&
		task.history.length === 0 &&
		task.sessionFile === undefined &&
		task.release === undefined
	);
}
