import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { QueueStore } from "../store.js";
import type { Task } from "../types.js";
import { collectReport, parseEventLog } from "./collect.js";
import { runReportFileName } from "./format.js";
import type { LearningEntry } from "./model.js";
import { type RenderedReport, renderReport } from "./render.js";

/** Writes a rendered report, and the files for its long tables, into `dir`. Returns every path written, the report's first. */
export async function writeReportFiles(dir: string, fileName: string, rendered: RenderedReport): Promise<string[]> {
	await mkdir(dir, { recursive: true });
	const report = join(dir, fileName);
	await writeFile(report, rendered.text);
	const paths = [report];
	for (const table of rendered.overflow) {
		const path = join(dir, table.name);
		await writeFile(path, table.text);
		paths.push(path);
	}
	return paths;
}

export interface RunReportOptions {
	/** The queue's folder. The report goes in its `reports/`. */
	dir: string;
	runId: string;
	/** The main checkout, which holds the task branches. */
	repo: string;
	/** How the repository is named in the report, for example `acme/lib`. */
	repoName: string;
	fullName?: string;
	store: QueueStore;
	/** The run's events.jsonl, when the run got far enough to start it. */
	eventsFile?: string;
	startedAt: number;
	finishedAt?: number;
	/** The error that stopped the run, when one did. */
	error?: string;
	readLearning?: (task: Task) => Promise<LearningEntry[]>;
	/** Put first under Needs you (D-71). */
	needsFirst?: readonly string[];
	/** Name each task's pinned release (D-88): only while the pinning is enforced. */
	showRelease?: boolean;
	/** Say how the adapter fitted each task (D-92): only while the adapter is on. */
	showAdaptation?: boolean;
}

/** The morning report for one run (D-14, D-44), written however the run ended. Returns its path. */
export async function writeRunReport(options: RunReportOptions): Promise<string> {
	const finishedAt = options.finishedAt ?? Date.now();
	const queue = await options.store.read();
	const events = options.eventsFile ? parseEventLog(await readFile(options.eventsFile, "utf8").catch(() => "")) : [];
	const data = await collectReport({
		events,
		...(options.eventsFile ? { runDir: dirname(options.eventsFile) } : {}),
		repo: options.repo,
		queueDir: options.dir,
		repoName: options.repoName,
		...(options.fullName ? { fullName: options.fullName } : {}),
		runId: options.runId,
		baseBranch: queue.baseBranch,
		tasks: queue.tasks,
		startedAt: options.startedAt,
		finishedAt,
		...(options.error ? { error: options.error } : {}),
		...(options.readLearning ? { readLearning: options.readLearning } : {}),
		...(options.showRelease ? { showRelease: true } : {}),
		...(options.showAdaptation ? { showAdaptation: true } : {}),
	});
	if (options.needsFirst && options.needsFirst.length > 0) data.needsFirst = options.needsFirst;
	const fileName = runReportFileName(options.runId, new Date(finishedAt));
	const dir = join(options.dir, "reports");
	await writeReportFiles(dir, fileName, renderReport(data, fileName.replace(/\.md$/u, "")));
	return join(dir, fileName);
}
