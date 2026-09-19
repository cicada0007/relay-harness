/**
 * The Report page (DASHBOARD §4 Report, §10 `GET /api/reports`, DASH-08): every run report and task report on this
 * machine, one report rendered with its "Needs you" as a checklist, and a person's notes on those items.
 *
 * - A run report is the queue's `reports/<date>-run-<id>.md`, written when its run ends (D-44).
 * - A task report is committed on its task's branch (D-35, D-44), so it is read with git from there. Only from the
 *   branch the queue made for one of its tasks, at the path the queue recorded for it: never another ref or another
 *   file of the repository.
 * - Both are rendered as the run page renders a report (`markdown.ts`): raw HTML shown as text, only safe links kept.
 * - Ticking an item appends a note beside the run the report is of (`appendRunNote`): a task report's is the run that
 *   wrote it, which its header names. Notes stay on this machine (D-57), and the report and repository are untouched.
 *
 * Listing reads each run report's first line once (a run writes its report once, when it ends), and asks git once per
 * queue which task branches are still there. A task report is read from its branch each time it is opened: one `git show`,
 * so a branch deleted or committed to since is never shown as it was.
 */

import { open, readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
	latestNotes,
	needsItemKeys,
	type QueueFile,
	type RunNote,
	reportRunId,
	shortTitle,
	splitNeedsYou,
	TASK_REPORTS_DIR,
	type Task,
	taskBranchName,
} from "@relay/supervisor";
import type {
	PanelNeedsItem,
	PanelNeedsMark,
	PanelReport,
	PanelReportRow,
	PanelReportsIndex,
	PanelVerdicts,
} from "./api-types.js";
import { gitOutput } from "./git-read.js";
import { HttpError } from "./http.js";
import { renderInline, renderReport } from "./markdown.js";
import { type ReportFilters, reportIdOf, reportMatches } from "./report-filters.js";
import type { RunLog, RunTotals } from "./run-log.js";
import { doneOf, LOG_READS_AT_ONCE, mapLimited, type PanelState, type ReportedRun } from "./state.js";

/** Enough of a run report to hold its heading line, `# Run report: <title>`. */
const HEAD_BYTES = 1024;
/** A report's heading line, `# Run report: <title>`; any other heading is its own title. */
const TITLE = /^# (?:Run report: )?(.+)$/u;
/** A file name inside the task reports folder: no folder of its own, no leading dot. */
const REPORT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u;
/** A branch name with nothing git reads as an option, a range or a path of its own. */
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const RUN_ID = /^[A-Za-z0-9-]+$/u;
/** The records that say how a task ended in a run. */
const TASK_ENDINGS = new Set(["task.verified", "task.parked", "task.cancelled"]);

/** Where a task's report is: the task's branch and the recorded path, when both are the queue's own. */
export interface TaskReportSource {
	branch: string;
	path: string;
}

/**
 * Where a task's report is read from, or undefined when its record names anything but what the queue writes: the
 * branch the queue made for that task (`taskBranchName`), and a file directly in `.relay/reports/`. A hand-edited
 * `queue.json` that points a task at `main`, or at another file, is refused here, before git is asked anything.
 */
export function taskReportSource(task: Pick<Task, "branch" | "slug" | "reportPath">): TaskReportSource | undefined {
	const path = task.reportPath;
	const prefix = `${TASK_REPORTS_DIR}/`;
	if (!path?.startsWith(prefix) || !REPORT_NAME.test(path.slice(prefix.length))) return undefined;
	const branch = task.branch;
	if (branch !== taskBranchName(task.slug) || !SAFE_BRANCH.test(branch) || branch.includes("..")) return undefined;
	return { branch, path };
}

/** A report as it was read, before it is rendered. */
interface ReadReport {
	row: PanelReportRow;
	text: string;
	/** The run whose notes it shows and takes; undefined when that run is not on this machine. */
	notesRun?: string;
	related: PanelReportRow[];
}

export class PanelReports {
	/** Each run report's title, by its file, once its heading line was read whole. */
	private readonly titles = new Map<string, string>();
	private readonly verdicts = new WeakMap<RunTotals, PanelVerdicts>();

	constructor(private readonly state: PanelState) {}

	/** Every report on the machine, newest first, narrowed by `filters` (`report-filters.ts`). */
	async list(filters: ReportFilters, now = Date.now()): Promise<PanelReportsIndex> {
		const rows: PanelReportRow[] = [];
		const listed = new Set<string>();
		for (const key of await this.state.queueKeys()) {
			const file = await this.state.readQueueFile(key);
			if (!file) continue;
			const name = queueName(file);
			const runs = await this.state.reportedRuns(key);
			for (const entry of runs) listed.add(entry.file);
			rows.push(...(await mapLimited(runs, LOG_READS_AT_ONCE, (entry) => this.runRow(key, name, entry))));
			rows.push(...(await this.taskRows(key, name, file)));
		}
		rows.sort((left, right) => right.at - left.at);
		// Reports pruned while the panel runs are let go of, as their runs' logs are (DASH-04).
		if (this.titles.size > listed.size) {
			for (const file of this.titles.keys()) if (!listed.has(file)) this.titles.delete(file);
		}
		return {
			reports: rows.filter((row) => reportMatches(row, filters, now)),
			repos: [...new Map(rows.map((row) => [row.queueKey, row.queueName]))].map(([key, name]) => ({ key, name })),
		};
	}

	/** One report, rendered, with its "Needs you" items and the person's latest note on each. */
	async read(kind: string, key: string, id: string): Promise<PanelReport> {
		const found = await this.find(kind, key, id);
		const split = splitNeedsYou(found.text);
		const notes = found.notesRun ? latestNotes(await this.state.runNotes(key, found.notesRun)) : undefined;
		return {
			...found.row,
			beforeHtml: renderReport(split ? split.before : found.text),
			afterHtml: split ? renderReport(split.after) : "",
			...(split ? { needs: needsItems(split.items, notes) } : {}),
			...(found.notesRun
				? {}
				: {
						readOnly:
							"Its items cannot be ticked: the run that wrote this report is not on this machine (or its header names a run that did not work this task), and a note is kept beside its run.",
					}),
			related: found.related,
		};
	}

	/**
	 * Ticks or unticks one "Needs you" item of a report: a note appended beside its run. Refuses an item the report does
	 * not list, and a report whose run is not here. Returns the note and the run it was written beside.
	 */
	async mark(
		kind: string,
		key: string,
		id: string,
		item: string,
		change: { done: boolean; text?: string },
	): Promise<{ mark: PanelNeedsMark; runId: string }> {
		const found = await this.find(kind, key, id);
		const split = splitNeedsYou(found.text);
		const written = split ? needsItemKeys(split.items) : [];
		// The Overview gathers a run's items as the repository is now, so one it shows can be worded apart from the
		// written report's; it is still an item of this run the person was shown, so its tick is taken.
		const shown = kind === "run" && found.notesRun ? this.state.overviewNeedsKeys(key, found.notesRun) : [];
		const keys = written.includes(item) ? written : shown.includes(item) ? shown : undefined;
		if (!keys) throw new HttpError(404, "This report's Needs you has no such item.");
		if (!found.notesRun) {
			throw new HttpError(
				409,
				"The run that wrote this report is not on this machine, so its items cannot be ticked.",
			);
		}
		let note: RunNote;
		try {
			note = await this.state.writeRunNote(key, found.notesRun, { item, ...change });
		} catch (error) {
			throw new HttpError(400, error instanceof Error ? error.message : String(error));
		}
		const notes = latestNotes(await this.state.runNotes(key, found.notesRun));
		return {
			mark: {
				key: item,
				done: note.done,
				at: Date.parse(note.at) || 0,
				open: keys.filter((candidate) => !notes.get(candidate)?.done).length,
			},
			runId: found.notesRun,
		};
	}

	/** The report an id names, read, or an HTTP error saying why it cannot be. */
	private async find(kind: string, key: string, id: string): Promise<ReadReport> {
		const file = await this.state.readQueueFile(key);
		if (!this.state.queueDir(key) || !file) throw new HttpError(404, "No such repository on this machine.");
		const name = queueName(file);
		if (kind === "run") return this.findRun(key, name, file, id);
		if (kind === "task") return this.findTask(key, name, file, id);
		throw new HttpError(404, "A report is a run report or a task report: reports/run/… or reports/task/….");
	}

	private async findRun(key: string, name: string, file: QueueFile, runId: string): Promise<ReadReport> {
		const entry = RUN_ID.test(runId) ? await this.state.reportedRun(key, runId) : undefined;
		const text = entry ? await readFile(entry.file, "utf8").catch(() => undefined) : undefined;
		if (!entry || text === undefined) throw new HttpError(404, "No such run report.");
		// The morning report is over every task of the run; each task's own report is a link away.
		const tasks = new Set(entry.run.taskIds);
		return {
			row: await this.runRow(key, name, entry),
			text,
			notesRun: runId,
			related: file.tasks.flatMap((task) => (tasks.has(task.id) ? (this.taskRow(key, name, task) ?? []) : [])),
		};
	}

	private async findTask(key: string, name: string, file: QueueFile, taskId: string): Promise<ReadReport> {
		const task = file.tasks.find((candidate) => candidate.id === taskId);
		if (!task) throw new HttpError(404, "No such task.");
		if (!task.reportPath) {
			throw new HttpError(404, `${task.id} has no report yet: a task commits one when it is verified or parked.`);
		}
		const source = taskReportSource(task);
		if (!source) {
			throw new HttpError(
				403,
				`${task.id}'s record names a branch or file the queue did not make for its report, so it is not read. A task report is read only from its task's own branch, in ${TASK_REPORTS_DIR}/.`,
			);
		}
		// `refs/heads/` so the name can only be a local branch, and `--no-textconv` so the file comes back as committed.
		const text = await gitOutput(file.repo.path, [
			"show",
			"--no-textconv",
			`refs/heads/${source.branch}:${source.path}`,
		]).catch(() => undefined);
		if (text === undefined) {
			throw new HttpError(404, `${source.branch} no longer holds ${task.id}'s report in this repository.`);
		}
		const runId = reportRunId(text);
		const run = runId && RUN_ID.test(runId) ? await this.state.runLog(key, runId) : undefined;
		// The branch is the agent's to write on, so the header is taken only when it names a run of this task: a note
		// never lands beside some other run of the queue.
		const notesRun = run?.totals.taskIds.includes(task.id) ? runId : undefined;
		const runReport = notesRun ? await this.state.reportedRun(key, notesRun) : undefined;
		const row = this.taskRow(key, name, task);
		return {
			row: { ...(row ?? taskRowOf(key, name, task, source)), ...(notesRun ? { runId: notesRun } : {}) },
			text,
			...(notesRun ? { notesRun } : {}),
			related: runReport ? [await this.runRow(key, name, runReport)] : [],
		};
	}

	private async runRow(key: string, name: string, entry: ReportedRun): Promise<PanelReportRow> {
		const { run, log } = entry;
		return {
			id: reportIdOf("run", key, run.id),
			kind: "run",
			queueKey: key,
			queueName: name,
			title: (await this.title(entry.file)) ?? `Run ${run.id}`,
			runId: run.id,
			at: run.finishedAt ?? run.lastEventAt ?? run.startedAt,
			verdicts: this.runVerdicts(log),
		};
	}

	/** The task reports of a queue whose branch is still in its repository: one `git for-each-ref` for all of them. */
	private async taskRows(key: string, name: string, file: QueueFile): Promise<PanelReportRow[]> {
		const rows = file.tasks.flatMap((task) => this.taskRow(key, name, task) ?? []);
		if (rows.length === 0) return [];
		const output = await gitOutput(file.repo.path, [
			"for-each-ref",
			"--format=%(refname:strip=2)",
			"refs/heads/",
		]).catch(() => "");
		const branches = new Set(output.split("\n").filter(Boolean));
		return rows.filter((row) => row.branch !== undefined && branches.has(row.branch));
	}

	/** A task's report row, for a task that finished (verified, parked, or taken off the queue) with its report. */
	private taskRow(key: string, name: string, task: Task): PanelReportRow | undefined {
		if (task.status !== "verified" && task.status !== "parked" && task.status !== "removed") return undefined;
		const source = taskReportSource(task);
		return source ? taskRowOf(key, name, task, source) : undefined;
	}

	/**
	 * A run report's title, from its heading line. A run writes its report once, when it ends, so a title is kept once
	 * read, and a listing of 5,000 reports costs no read or stat of any (DASH-04's target holds for this page too). A
	 * heading read before its line was written whole is read again next time.
	 */
	private async title(file: string): Promise<string | undefined> {
		const kept = this.titles.get(file);
		if (kept !== undefined) return kept;
		const head = await readHead(file).catch(() => "");
		const line = head.includes("\n") ? head.slice(0, head.indexOf("\n")) : undefined;
		const title = line === undefined ? undefined : TITLE.exec(line)?.[1]?.trim();
		if (title) this.titles.set(file, title);
		return title || undefined;
	}

	/**
	 * How the tasks of a run ended, from its log's `task.*` records; worked out again only when the log grew. Each task
	 * is counted once, as the report decides its state (`collectTask`): verified over parked over taken off the queue,
	 * so a task parked and cancelled in one run is not counted twice.
	 */
	private runVerdicts(log: RunLog): PanelVerdicts {
		const kept = this.verdicts.get(log.totals);
		if (kept) return kept;
		const ended = new Map<string, Set<string>>();
		for (const event of log.events) {
			if (!event.taskId || !TASK_ENDINGS.has(event.type)) continue;
			const types = ended.get(event.taskId) ?? new Set<string>();
			types.add(event.type);
			ended.set(event.taskId, types);
		}
		const verdicts: PanelVerdicts = { verified: 0, parked: 0, removed: 0 };
		for (const types of ended.values()) {
			if (types.has("task.verified")) verdicts.verified++;
			else if (types.has("task.parked")) verdicts.parked++;
			else verdicts.removed++;
		}
		this.verdicts.set(log.totals, verdicts);
		return verdicts;
	}
}

function taskRowOf(key: string, name: string, task: Task, source: TaskReportSource): PanelReportRow {
	return {
		id: reportIdOf("task", key, task.id),
		kind: "task",
		queueKey: key,
		queueName: name,
		title: shortTitle(task.title),
		taskId: task.id,
		branch: source.branch,
		at: task.finishedAt ?? task.updatedAt,
		verdicts: {
			verified: task.status === "verified" ? 1 : 0,
			parked: task.status === "parked" ? 1 : 0,
			removed: task.status === "removed" ? 1 : 0,
		},
	};
}

/** The written items, each with its key and, while its latest note says so, when it was done. */
function needsItems(items: readonly string[], notes: Map<string, RunNote> | undefined): PanelNeedsItem[] {
	const keys = needsItemKeys(items);
	return items.map((text, index) => {
		const key = keys[index] ?? "";
		const note = notes?.get(key);
		return { key, text, html: renderInline(text), ...(note?.done ? { done: doneOf(note) } : {}) };
	});
}

function queueName(file: QueueFile): string {
	return file.repo.github ?? basename(file.repo.path);
}

async function readHead(file: string): Promise<string> {
	const handle = await open(file, "r");
	try {
		const buffer = Buffer.alloc(HEAD_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} finally {
		await handle.close();
	}
}
