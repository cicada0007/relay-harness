/**
 * The Overview's "Needs you" (DASHBOARD §4 Home): the items of the newest run report.
 *
 * They are gathered by the report's own code, `collectReport` then `needsYou` (D-44), from the run's log and the queue
 * that wrote it, so the page lists what the report lists and never works a list out again. One input the log does not
 * hold is the error that stopped a run, which only the written report carries, so it is read back from there.
 *
 * Gathering reads git and each check's JUnit output, so the list is kept until the run's log, its queue, its setup
 * record or its blueprint changes, and the Overview's live refresh does not run git on every turn of another run.
 *
 * Each item carries its key (`needsItemKeys`), the same one the Report page gives the item as the written report says
 * it, so a person's note on it (DASH-08) is found from either page. Which items are done is not kept here: the notes
 * are read on each request (`PanelState.overview`), since a tick changes nothing this list is gathered from.
 */

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	BLUEPRINT_PATH,
	collectReport,
	type LoggedEvent,
	needsItemKeys,
	needsYou,
	type QueueFile,
	RUN_ERROR_NEED,
	setupRecordPath,
	splitNeedsYou,
} from "@relay/supervisor";
import type { PanelNeedsYou, PanelRunSummary } from "./api-types.js";
import { renderInline } from "./markdown.js";
import type { RunLog, RunTotals } from "./run-log.js";

/** The newest run with a report, and what its report is gathered from. */
export interface NeedsYouSource {
	queueKey: string;
	queueName: string;
	/** The queue's folder. */
	dir: string;
	file: QueueFile;
	run: PanelRunSummary;
	log: RunLog;
	/** The report the run wrote. */
	reportFile: string;
	/** Its id on the Report page. */
	reportId: string;
}

/** The items as gathered, before the notes say which are done. */
export type GatheredNeeds = Omit<PanelNeedsYou, "open">;

export class NeedsYouReader {
	/**
	 * The items last gathered, per queue: the Overview gathers the newest report's, and Relay's self record its own
	 * project's (D-77), so neither lets go of what the other showed.
	 */
	private readonly kept = new Map<string, { stamp: string; totals: RunTotals; view: GatheredNeeds }>();

	/**
	 * The keys of the items last gathered for a run, as the Overview showed them. Gathering reads the repository and the
	 * setup record as they are now, so an item's words can differ from the written report's; the Overview's tick on
	 * such an item is still one it showed, and is taken (DASH-08).
	 */
	keptKeys(queueKey: string, runId: string): string[] {
		const view = this.kept.get(queueKey)?.view;
		return view && view.runId === runId ? view.items.map((item) => item.key) : [];
	}

	async read(source: NeedsYouSource): Promise<GatheredNeeds> {
		const { dir, file, run, log, reportFile } = source;
		const stamp = [
			source.queueKey,
			run.id,
			await mtime(reportFile),
			await mtime(join(dir, "queue.json")),
			await mtime(setupRecordPath(dir)),
			await mtime(join(file.repo.path, BLUEPRINT_PATH)),
		].join("|");
		const kept = this.kept.get(source.queueKey);
		if (kept?.stamp === stamp && kept.totals === log.totals) return kept.view;
		const error = runError(await readFile(reportFile, "utf8").catch(() => ""));
		// The same options the run's own report was written with (writeRunReport), less the learning, which no item reads.
		const data = await collectReport({
			// A panel event is a logged event read back: the same JSON line.
			events: log.events as readonly LoggedEvent[],
			runDir: join(dir, "runs", run.id),
			repo: file.repo.path,
			queueDir: dir,
			repoName: file.repo.github ?? `${file.repo.owner}/${file.repo.name}`,
			...(file.repo.github ? { fullName: file.repo.github } : {}),
			runId: run.id,
			baseBranch: file.baseBranch,
			tasks: file.tasks,
			startedAt: run.startedAt,
			finishedAt: run.finishedAt ?? run.startedAt,
			...(error ? { error } : {}),
		});
		const items = needsYou(data);
		const keys = needsItemKeys(items.map((item) => item.text));
		const view: GatheredNeeds = {
			queueKey: source.queueKey,
			queueName: source.queueName,
			runId: run.id,
			reportId: source.reportId,
			...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
			items: items.map((item, index) => ({
				key: keys[index] ?? "",
				kind: item.kind,
				text: item.text,
				html: renderInline(item.text),
				...(item.taskId ? { taskId: item.taskId } : {}),
			})),
		};
		this.kept.set(source.queueKey, { stamp, totals: log.totals, view });
		return view;
	}
}

/** The error that stopped the run, as its report's "Needs you" says it, or undefined when the report names none. */
export function runError(report: string): string | undefined {
	const item = splitNeedsYou(report)?.items.find((candidate) => candidate.startsWith(RUN_ERROR_NEED));
	// The report ends each item as a sentence; the item itself is written without the full stop.
	return item?.slice(RUN_ERROR_NEED.length).replace(/\.$/u, "") || undefined;
}

async function mtime(file: string): Promise<number> {
	return (await stat(file).catch(() => undefined))?.mtimeMs ?? 0;
}
