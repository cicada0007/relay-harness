/**
 * T11 · "✓ QUEUED …" (the canvas match, round 2, 31 Oct 2026). What `relay queue "<text>"` and `relay queue "#219"`
 * say once the task is added, as the canvas draws it in the shell:
 *
 *     ● Queued  knip-cleanup  small · 1 agent · R1–R2 · ~2% of Codex · starts now in its own sandbox
 *     ● Queued  #219 Dark mode flicker  from GitHub · medium · 1 agent · ~6% of Claude · next
 *
 * The name is the task's (an issue's number and title); then what is known when it is added (an issue says it came
 * from GitHub; the size, agents, requirements and plan share are Understand's, and are said only once it has read the
 * task), then when it starts: now in its own sandbox when a run is idle, next behind what is running, after the task
 * queued before it, or how to start the queue when no run is working it (or it is paused).
 *
 * `relay queue add` keeps its plain line; this is the sentence form only.
 *
 * The lead glyph is a quiet "●", not the canvas's green "✓": queuing a task is not one of Relay's checks, and green only
 * ever comes from those (design spec K18, 1 Nov 2026).
 */

import type { QueueFile, Task } from "@relay/supervisor";
import { APP_NAME } from "../config.js";
import { initTheme, theme } from "../modes/interactive/theme/theme.js";

export interface QueuedFacts {
	/** Understand's reading, when it has one: "small", "1 agent", "R1–R2", "~2% of Codex". */
	understood?: string[];
	/** A run is working this queue (its process is alive). */
	runAlive: boolean;
}

/** When the task starts, in the canvas's words. */
export function startsWords(task: Task, queue: QueueFile, runAlive: boolean): string {
	if (queue.paused) return `queue paused · ${APP_NAME} queue resume starts it`;
	if (!runAlive) return `not started · ${APP_NAME} queue run starts it`;
	const index = queue.tasks.findIndex((each) => each.id === task.id);
	const ahead = queue.tasks.slice(0, Math.max(0, index)).filter((each) => each.status === "queued");
	if (ahead.length > 0) return `starts after ${nameOf(ahead.at(-1)!)}`;
	if (queue.tasks.some((each) => each.status === "running")) return "next";
	return "starts now in its own sandbox";
}

/** The task as the board names it: "#219 Dark mode flicker" for an issue, its slug otherwise. */
function nameOf(task: Task): string {
	return task.source?.kind === "issue" ? `#${task.source.number}` : task.slug;
}

/**
 * The shell has no theme until something sets one: `relay queue "<text>"` said "Theme not initialized" after adding
 * the task (T11, found 1 Nov 2026), so the person saw an error for a task that was queued.
 */
function ensureTheme(): void {
	try {
		theme.fg("text", "");
	} catch {
		initTheme();
	}
}

/** T11's row. `created` false: it was already queued, said as `relay queue add` says it. */
export function queuedRow(task: Task, created: boolean, queue: QueueFile, facts: QueuedFacts): string {
	if (!created) return `${task.id}  already in the queue  ${task.title}`;
	ensureTheme();
	const source = task.source;
	const issue = source?.kind === "issue";
	const name = source?.kind === "issue" ? `#${source.number} ${task.title}` : task.slug;
	const words = [
		issue ? "from GitHub" : "",
		...(facts.understood ?? []),
		startsWords(task, queue, facts.runAlive),
	].filter(Boolean);
	// K18 (decision 14): green is only for Relay's checks; a task put in the queue is a quiet ● (T11 draws a green ✓).
	return `${theme.fg("muted", "●")} ${theme.fg("text", "Queued")}  ${theme.bold(theme.fg("text", name))}  ${theme.fg("text", words.join(" · "))}`;
}
