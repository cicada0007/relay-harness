/**
 * How long a thing took, in the smallest unit that is still readable.
 *
 * There were two of these. ipython's was millisecond-aware; bash's was
 * `(ms / 1000).toFixed(1)` and nothing else, so every command faster than fifty
 * milliseconds — which is most of them — reported "0.0s". The same event was
 * described two ways depending on which tool ran it.
 */
export function formatDuration(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined) {
		return undefined;
	}
	if (durationMs < 1000) {
		return `${Math.round(durationMs)}ms`;
	}
	return `${(durationMs / 1000).toFixed(1)}s`;
}

/**
 * How long something has been going, on a clock rather than a stopwatch.
 *
 * `formatDuration` above answers "how long did that take" for a single tool, in
 * milliseconds or seconds. This one answers "how long has this been running",
 * where the unit keeps climbing: seconds, then minutes, then hours, then days.
 * It was a private method on InteractiveMode until a status strip and a ledger
 * of grouped commands needed the same sentence.
 */
export function formatClockDuration(elapsedMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
	if (totalSeconds < 60) {
		return `${totalSeconds}s`;
	}
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) {
		return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
	}
	const hours = Math.floor(minutes / 60);
	const remainingMinutes = minutes % 60;
	if (hours < 24) {
		return `${hours}h ${remainingMinutes.toString().padStart(2, "0")}m ${seconds.toString().padStart(2, "0")}s`;
	}
	const days = Math.floor(hours / 24);
	const remainingHours = hours % 24;
	return `${days}d ${remainingHours.toString().padStart(2, "0")}h ${remainingMinutes.toString().padStart(2, "0")}m ${seconds.toString().padStart(2, "0")}s`;
}
