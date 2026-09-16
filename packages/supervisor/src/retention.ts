/**
 * Retention: deleting a queue's old history, so run logs, reports and task sessions do not grow without end.
 *
 * Only what can no longer matter goes. A run is deleted once it finished before the cutoff, and never the newest run,
 * which `relay status` and the panel show. A task's session goes only once the task itself is over, verified or taken
 * off the queue, before the cutoff; a parked task keeps its session, since a retry resumes it. The queue file is left
 * as it is: a pruned task keeps its session path, and a run resumes a session only when its file is there.
 */

import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseEventLog } from "./report/collect.js";
import { QueueStore, runningSupervisor } from "./store.js";

export interface PruneResult {
	/** Run folders deleted: each run's event log and artifacts. */
	runs: number;
	/** Run reports deleted, not counting the files that hold their long tables. */
	reports: number;
	/** Task sessions deleted, with their checkpoints and session artifacts. */
	sessions: number;
	/** Bytes freed. */
	bytes: number;
}

/**
 * Deletes history older than the cutoff: finished runs (never the newest run, never one without run.finished), their
 * reports, and the session files and session-artifacts of tasks that finished (verified or removed) before the cutoff.
 */
export async function pruneQueueHistory(
	queueDir: string,
	options: { olderThanMs: number; now?: number; dryRun?: boolean },
): Promise<PruneResult> {
	if (!(Number.isFinite(options.olderThanMs) && options.olderThanMs >= 0)) {
		throw new Error("The age to prune from must be zero or more milliseconds.");
	}
	const live = await runningSupervisor(queueDir);
	if (live) {
		throw new Error(`A run (pid ${live.pid}) is working this queue. Prune its history once the run has finished.`);
	}
	const cutoff = (options.now ?? Date.now()) - options.olderThanMs;
	const result: PruneResult = { runs: 0, reports: 0, sessions: 0, bytes: 0 };
	const remove = async (path: string): Promise<boolean> => {
		const bytes = await sizeOf(path);
		if (bytes === undefined) {
			return false;
		}
		if (!options.dryRun) {
			await rm(path, { recursive: true, force: true });
		}
		result.bytes += bytes;
		return true;
	};

	const runsDir = join(queueDir, "runs");
	const runIds = (await listDir(runsDir))
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	const pruned: string[] = [];
	for (const runId of runIds.slice(0, -1)) {
		const finishedAt = await runFinishedAt(join(runsDir, runId));
		if (finishedAt !== undefined && finishedAt < cutoff && (await remove(join(runsDir, runId)))) {
			result.runs++;
			pruned.push(runId);
		}
	}

	const reportsDir = join(queueDir, "reports");
	for (const entry of await listDir(reportsDir)) {
		const runId = pruned.find((id) => entry.name.includes(`-run-${id}.`) || entry.name.includes(`-run-${id}-`));
		if (!entry.isFile() || runId === undefined) {
			continue;
		}
		if ((await remove(join(reportsDir, entry.name))) && entry.name.endsWith(`-run-${runId}.md`)) {
			result.reports++;
		}
	}

	const store = new QueueStore(queueDir);
	if (await store.exists()) {
		const sessionsDir = join(queueDir, "sessions");
		for (const task of (await store.read()).tasks) {
			const over = task.status === "verified" || task.status === "removed";
			const file = task.sessionFile;
			if (
				!over ||
				task.finishedAt === undefined ||
				task.finishedAt >= cutoff ||
				!file ||
				!inside(sessionsDir, file)
			) {
				continue;
			}
			const name = basename(file).replace(/\.jsonl$/u, "");
			if (!name) {
				continue;
			}
			const removed = await remove(file);
			await remove(join(dirname(file), `${name}.checkpoint.json`));
			const artifacts = await remove(join(queueDir, "session-artifacts", name));
			if (removed || artifacts) {
				result.sessions++;
			}
		}
	}
	return result;
}

/** When the run finished, from its `run.finished` event; undefined for a run that never finished. */
async function runFinishedAt(runDir: string): Promise<number | undefined> {
	const text = await readFile(join(runDir, "events.jsonl"), "utf8").catch(() => "");
	const finished = parseEventLog(text).find((event) => event.type === "run.finished");
	const at = Date.parse(finished?.ts ?? "");
	return Number.isFinite(at) ? at : undefined;
}

async function listDir(dir: string): Promise<Dirent[]> {
	return readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
		if (isMissing(error)) {
			return [];
		}
		throw error;
	});
}

/** Bytes a file or folder holds, or undefined when it does not exist. Links are counted, never followed. */
async function sizeOf(path: string): Promise<number | undefined> {
	let info: Stats;
	try {
		info = await lstat(path);
	} catch (error) {
		if (isMissing(error)) {
			return undefined;
		}
		throw error;
	}
	if (!info.isDirectory()) {
		return info.size;
	}
	let total = 0;
	for (const entry of await listDir(path)) {
		total += (await sizeOf(join(path, entry.name))) ?? 0;
	}
	return total;
}

function inside(dir: string, path: string): boolean {
	const rel = relative(dir, path);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
