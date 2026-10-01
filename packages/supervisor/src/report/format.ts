import type { StopReason } from "../supervisor.js";
import type { AttemptOutcome, ProviderLimit, Task } from "../types.js";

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

/** Why the run ended, as a clause. A provider_limit stop that was not a usage limit says what it was (ProviderLimit.what). */
export function describeStopReason(reason: StopReason, providerLimit?: Pick<ProviderLimit, "what">): string {
	switch (reason) {
		case "drained":
			return "nothing left to run";
		case "until":
			return "the --until time was reached";
		case "spend_cap":
			return "the spend cap was reached";
		case "stopped":
			return "it was stopped";
		case "provider_limit":
			return providerLimit?.what ?? "the model provider's usage limit was reached";
		case "paused":
			return "the queue was paused";
		case "ceiling":
			return "a spending ceiling was reached";
	}
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** `$1.20`; `<$0.01` for a spend too small to show in cents, so a real cost never reads as nothing. */
export function formatUsd(value: number): string {
	return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

/** `20:54:27`, in UTC. */
export function formatTime(at: number): string {
	return new Date(at).toISOString().slice(11, 19);
}

/** `2026-10-16 10:12 UTC`. */
export function formatInstant(at: number): string {
	const iso = new Date(at).toISOString();
	return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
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

const MAX_TITLE_CHARS = 72;

/** Past this length a gate command is shown by its last step, which is the command people know. */
const MAX_COMMAND_CHARS = 60;

/**
 * A task's title for its pull request, commit subject and reports. The title of a task added as text is the first line of
 * the brief, often the whole brief, so past 72 characters it is cut to its first sentence when that fits, and otherwise
 * at a word. A closing period goes, so the title reads as a heading and can be followed by a colon.
 */
export function shortTitle(title: string): string {
	const line = firstLine(title);
	if (line.length <= MAX_TITLE_CHARS) {
		return withoutPeriod(line);
	}
	const sentence = line.match(/^(.+?[.!?])\s/u)?.[1];
	if (sentence && sentence.length <= MAX_TITLE_CHARS) {
		return withoutPeriod(sentence);
	}
	const cut = line.slice(0, MAX_TITLE_CHARS - 3);
	const space = cut.lastIndexOf(" ");
	return `${space > MAX_TITLE_CHARS / 2 ? cut.slice(0, space) : cut}...`;
}

/**
 * `npm run test` for `mkdir -p .relay/junit && NODE_OPTIONS="..." npm run test`: a long command's last step, without the
 * variables set for it. A command of 60 characters or fewer is shown whole.
 */
export function shortCommand(command: string): string {
	if (command.length <= MAX_COMMAND_CHARS) {
		return command;
	}
	const last = command.split(" && ").at(-1) ?? command;
	return last.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/u, "").trim() || command;
}

function withoutPeriod(text: string): string {
	return text.replace(/(?<!\.)\.$/u, "");
}

export function endSentence(text: string): string {
	const trimmed = text.trim();
	return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Keeps text from breaking out of a table cell. */
export function cell(text: string): string {
	return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
