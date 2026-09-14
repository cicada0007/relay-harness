import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { TaskEvent } from "./types.js";

/** Sortable and unique enough for one machine: the start time, then four random hex digits. */
export function newRunId(now = Date.now()): string {
	const stamp = new Date(now)
		.toISOString()
		.replace(/[-:]/gu, "")
		.replace(/\.\d+Z$/u, "Z");
	return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export function runDirFor(queueDir: string, runId: string): string {
	return join(queueDir, "runs", runId);
}

/** One queue run's event log. Every state change of the run and its tasks is one JSON line. */
export class RunEventLog {
	readonly file: string;

	constructor(
		readonly dir: string,
		readonly runId: string,
		private readonly now: () => number = Date.now,
	) {
		this.file = join(dir, "events.jsonl");
	}

	async append(event: TaskEvent): Promise<void> {
		await mkdir(this.dir, { recursive: true });
		const line = { ts: new Date(this.now()).toISOString(), run: this.runId, ...event };
		await appendFile(this.file, `${JSON.stringify(line)}\n`);
	}
}
