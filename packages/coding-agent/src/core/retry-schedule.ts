export interface RetrySchedule {
	maxRetries: number;
	baseDelayMs: number;
	maxDelayMs: number;
	unattendedBudgetMs: number;
}

/** A run nobody is watching, in autonomous mode or with an active goal, keeps retrying for the unattended budget. */
export function retriesUnattended(
	schedule: Pick<RetrySchedule, "unattendedBudgetMs">,
	session: { autonomous: boolean; goalActive: boolean },
): boolean {
	return schedule.unattendedBudgetMs > 0 && (session.autonomous || session.goalActive);
}

/** The wait before retry `attempt` (1-based): doubling from `baseDelayMs`, capped at `maxDelayMs` when that is positive. */
export function retryDelayMs(schedule: RetrySchedule, attempt: number): number {
	const doubled = schedule.baseDelayMs * 2 ** Math.max(0, attempt - 1);
	return schedule.maxDelayMs > 0 ? Math.min(doubled, schedule.maxDelayMs) : doubled;
}

/**
 * How many retries an unattended run gets: as many as fit their waits into `unattendedBudgetMs`, and never fewer
 * than `maxRetries`. Each attempt also takes time of its own, so the wall-clock budget is what actually ends the
 * retries; this count is the maximum that retry events report.
 */
export function unattendedRetryLimit(schedule: RetrySchedule): number {
	let waited = 0;
	let attempts = 0;
	while (attempts < 100_000) {
		const delay = retryDelayMs(schedule, attempts + 1);
		if (waited + delay > schedule.unattendedBudgetMs) break;
		waited += delay;
		attempts++;
	}
	return Math.max(schedule.maxRetries, attempts);
}
