import type { StopReason } from "../supervisor.js";
import type { AttemptOutcome, Task } from "../types.js";

/** Where a task's report is committed on its branch (D-14). */
export const TASK_REPORTS_DIR = ".relay/reports";

export const OUTCOME_LABELS: Record<AttemptOutcome, string> = {
	verified: "verified",
	gate_failed: "gate failed",
	scope_failed: "outside its scope",
	no_changes: "changed nothing",
	blocked: "blocked",
	stuck: "stuck",
	error: "error",
	interrupted: "interrupted",
};

/** `.relay/reports/<YYYY-MM-DD>-<slug>.md`, dated in UTC. */
export function taskReportPath(task: Pick<Task, "slug">, date: Date): string {
	return `${TASK_REPORTS_DIR}/${date.toISOString().slice(0, 10)}-${task.slug}.md`;
}

/** `<YYYY-MM-DD>-run-<run-id>.md`, dated in UTC. */
export function runReportFileName(runId: string, date: Date): string {
	return `${date.toISOString().slice(0, 10)}-run-${runId}.md`;
}

export function describeStopReason(reason: StopReason): string {
	switch (reason) {
		case "drained":
			return "nothing left to run";
		case "until":
			return "the --until time was reached";
		case "spend_cap":
			return "the spend cap was reached";
		case "stopped":
			return "it was stopped";
	}
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}

/** `20:54:27`, in UTC. */
export function formatTime(at: number): string {
	return new Date(at).toISOString().slice(11, 19);
}

/** `2026-09-14 20:54 to 20:57 UTC`, or both dates when the run crossed midnight. */
export function formatSpan(start: number, end: number): string {
	const from = new Date(start).toISOString();
	const to = new Date(end).toISOString();
	if (from.slice(0, 10) === to.slice(0, 10)) {
		return `${from.slice(0, 10)} ${from.slice(11, 16)} to ${to.slice(11, 16)} UTC`;
	}
	return `${from.slice(0, 10)} ${from.slice(11, 16)} UTC to ${to.slice(0, 10)} ${to.slice(11, 16)} UTC`;
}

export function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function firstLine(text: string): string {
	return (text.split("\n", 1)[0] ?? "").trim();
}

export function endSentence(text: string): string {
	const trimmed = text.trim();
	return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Keeps text from breaking out of a table cell. */
export function cell(text: string): string {
	return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
