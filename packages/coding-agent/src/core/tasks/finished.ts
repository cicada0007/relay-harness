/**
 * FINISHED TASKS, KEPT ON THIS MACHINE (canvas round 2, T04 and T23). Home's "Since yesterday" and "This week" are read
 * from the board, and a task leaves the board once it is cleared from the queue. So as the chat reads the board it
 * notes each task that has finished (proven, or stopped) in a small per-repository file under the agent folder,
 * `<agent dir>/history/<repo>-<hash>.jsonl`, one line a task and state, never in the repository. Home then counts the
 * week from the board and this file together: T04's "This week 7 tasks · 5 proven · 2 stopped" and T23's "… 4 more
 * proven this week" stay true after the queue is cleared.
 *
 * What is kept is what the board said: the task's id, its row label ("PR #229"), whether it was proven, whether it
 * was merged (proof L3), when it was made and when it finished. Nothing of the code, the prompt or the logs. Lines
 * older than five weeks are dropped as the file is written.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { TaskView } from "./view.js";

const DAY = 24 * 60 * 60 * 1000;
const KEEP_MS = 35 * DAY;

export interface FinishedTask {
	id: string;
	/** The row's label when it finished: "PR #229", "login-loops". */
	label: string;
	proven: boolean;
	/** Approved or merged (proof L3). */
	merged?: boolean;
	createdAt: number;
	finishedAt: number;
}

/** The file for one repository: its folder's name, and a short hash of its path so two "api" folders stay apart. */
export function finishedFile(agentDir: string, repo: string): string {
	const hash = createHash("sha256").update(repo).digest("hex").slice(0, 10);
	const name = basename(repo).replace(/[^\w.-]+/gu, "-") || "repo";
	return join(agentDir, "history", `${name}-${hash}.jsonl`);
}

/** Every finished task the file holds, the newest line for each id winning. A missing or broken file reads empty. */
export function readFinished(file: string): FinishedTask[] {
	if (!existsSync(file)) return [];
	const byId = new Map<string, FinishedTask>();
	let text = "";
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as FinishedTask;
			if (typeof entry.id === "string" && typeof entry.finishedAt === "number") byId.set(entry.id, entry);
		} catch {
			// A line cut short by a crash is skipped; the rest still count.
		}
	}
	return [...byId.values()];
}

/** The board's finished tasks as the file keeps them. */
export function finishedOf(views: readonly TaskView[], label: (view: TaskView) => string): FinishedTask[] {
	return views
		.filter((view) => view.state === "proven" || view.state === "stopped")
		.map((view) => ({
			id: view.id,
			label: label(view),
			proven: view.state === "proven",
			...(view.state === "proven" && view.proof?.level === "L3" ? { merged: true } : {}),
			createdAt: view.times.createdAt,
			finishedAt: view.times.finishedAt ?? view.times.updatedAt,
		}));
}

/**
 * Notes what the board shows as finished: a line for each task new to the file or changed since (merged now, say).
 * Rewrites the file without lines older than five weeks when there are any. Never throws: Home works without it.
 */
export function noteFinished(file: string, finished: readonly FinishedTask[], now: number): void {
	try {
		const known = new Map(readFinished(file).map((entry) => [entry.id, entry]));
		const fresh = finished.filter((entry) => {
			const was = known.get(entry.id);
			return !was || was.proven !== entry.proven || was.merged !== entry.merged || was.label !== entry.label;
		});
		const stale = [...known.values()].some((entry) => now - entry.finishedAt > KEEP_MS);
		if (fresh.length === 0 && !stale) return;
		mkdirSync(join(file, ".."), { recursive: true });
		if (stale) {
			for (const entry of fresh) known.set(entry.id, entry);
			const kept = [...known.values()].filter((entry) => now - entry.finishedAt <= KEEP_MS);
			writeFileSync(file, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
			return;
		}
		appendFileSync(file, fresh.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
	} catch {
		// History is a nicety: a read-only home or a full disk leaves Home counting the board alone.
	}
}

/** The finished tasks of the last seven days that the board no longer shows. */
export function finishedOffBoard(
	finished: readonly FinishedTask[],
	views: readonly TaskView[],
	now: number,
): FinishedTask[] {
	const onBoard = new Set(views.map((view) => view.id));
	return finished.filter((entry) => !onBoard.has(entry.id) && now - entry.createdAt <= 7 * DAY);
}
