/**
 * THE STATUS LINE'S DOLLARS ON RELAY'S MODELS (23 Nov 2026).
 *
 * While a task of this repository runs on Relay's models, the status line says what it has spent so far against the
 * limit it stops at, "task $1.80 of $5", updated as each turn's requests settle (the attempt's progress in the queue's
 * run log, `TaskView.relaySpend`). Once no such task runs it goes back to the plan's limit, "limit $5 a task", or "no
 * limit a task" when the person took the limit off (`credits.taskLimitUsd` "off").
 */

import { isNoTaskLimit, taskSpendWords } from "../../core/relay-credits/limits.js";
import type { TaskView } from "../../core/tasks/view.js";
import { relayTaskLimitStatusLabel } from "./onboarding-steps.js";

/** The first task of the board running on Relay's models, with what it spent and its limit. */
export function runningRelaySpend(
	views: readonly TaskView[] | undefined,
): { usd: number; limitUsd: number } | undefined {
	const running = (views ?? []).find(
		(view) => (view.state === "running" || view.state === "needs-answer") && view.relaySpend !== undefined,
	);
	return running?.relaySpend;
}

/**
 * The status line's dollars: a running task's spend against its limit when one runs on Relay's models; else `label`
 * (`taskSpendStatusLabel`'s), with the plan's limit said as "no limit a task" when it is none.
 */
export function relaySpendStatusLabel(
	views: readonly TaskView[] | undefined,
	label: string | undefined,
	planLimitUsd: () => number,
): string | undefined {
	const spend = runningRelaySpend(views);
	if (spend) return taskSpendWords(spend.usd, spend.limitUsd);
	if (label === undefined) return undefined;
	const limit = planLimitUsd();
	return isNoTaskLimit(limit) && label === relayTaskLimitStatusLabel(limit) ? "no limit a task" : label;
}
