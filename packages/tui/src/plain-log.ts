/**
 * Plain log lines for output that is not a live terminal (M01: not a TTY,
 * TERM=dumb, CI, or --headless). No spinner, no cursor moves, no redraws:
 * one line per state change, plus one heartbeat line per running task every
 * 60 s.
 *
 *   17:52:04 upload-limits codex running 4m12s
 *   17:52:04 export-tz claude needs-answer "UTC or the viewer's timezone?"
 *   17:53:31 search-index claude said-done not-verified
 */

export const PLAIN_HEARTBEAT_MS = 60_000;

export interface PlainTaskRow {
	/** A stable key: the task id. */
	id: string;
	/** The short name printed in the line, e.g. "upload-limits". */
	name: string;
	/** The agent working it, e.g. "codex". */
	agent?: string;
	/** A state word with no spaces, e.g. "running", "needs-answer", "proven". */
	state: string;
	/** When the current run started, for the elapsed time on running lines. */
	startedAt?: number;
	/** Extra words after the state, e.g. a question in quotes or "not-verified". */
	detail?: string;
}

export class PlainStatusLog {
	private last = new Map<string, { state: string; detail?: string; printedAt: number }>();

	constructor(private readonly heartbeatMs = PLAIN_HEARTBEAT_MS) {}

	/** The lines to print for this snapshot of tasks at `now`. */
	update(rows: readonly PlainTaskRow[], now: number): string[] {
		const out: string[] = [];
		for (const row of rows) {
			const seen = this.last.get(row.id);
			const changed = !seen || seen.state !== row.state || seen.detail !== row.detail;
			const heartbeat = !changed && row.state === "running" && now - seen.printedAt >= this.heartbeatMs;
			if (changed || heartbeat) {
				out.push(formatPlainLine(row, now));
				this.last.set(row.id, { state: row.state, detail: row.detail, printedAt: now });
			}
		}
		return out;
	}
}

export function formatPlainLine(row: PlainTaskRow, now: number): string {
	const parts = [clock(now), row.name];
	if (row.agent) parts.push(row.agent);
	parts.push(row.state);
	if (row.state === "running" && row.startedAt !== undefined) parts.push(compactElapsed(now - row.startedAt));
	if (row.detail) parts.push(row.detail);
	return parts.join(" ");
}

function clock(ms: number): string {
	const d = new Date(ms);
	return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** "4m12s": elapsed time without spaces, so a log line splits on spaces cleanly. */
function compactElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
	if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
	return `${s}s`;
}
