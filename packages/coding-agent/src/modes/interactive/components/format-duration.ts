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
