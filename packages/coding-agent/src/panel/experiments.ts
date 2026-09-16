/**
 * The Experiments page (D-56): benchmark studies from a folder set in Settings, read from each study's `results.jsonl`
 * (schema `relay.bench.reliability/1`). The bench lives in another repository, so the panel reads its artifacts and
 * never imports its code. Each arm shows its resolved rate with a Wilson 95% interval; two arms are "separated" only
 * when their intervals do not overlap.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExperimentArm, ExperimentStudy, PanelExperiments } from "./api-types.js";

export const BENCH_SCHEMA = "relay.bench.reliability/1";
const Z95 = 1.959963984540054;
const MAX_STUDIES = 50;
/** "Re-run 5 random tasks", as the brief asks. */
const RERUN_TASKS = 5;

/** The Wilson score interval for k successes in n trials, or undefined when there were no trials. */
export function wilson(k: number, n: number, z = Z95): { low: number; high: number } | undefined {
	if (n <= 0) return undefined;
	const p = k / n;
	const z2 = z * z;
	const denominator = 1 + z2 / n;
	const centre = p + z2 / (2 * n);
	const margin = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
	return { low: Math.max(0, (centre - margin) / denominator), high: Math.min(1, (centre + margin) / denominator) };
}

export async function readExperiments(benchDir: string | undefined): Promise<PanelExperiments> {
	if (!benchDir) {
		return {
			note: "Set the folder your benchmark studies are written to in Settings. The panel reads each study's results.jsonl.",
			studies: [],
		};
	}
	const info = await stat(benchDir).catch(() => undefined);
	if (!info?.isDirectory()) {
		return { benchDir, note: `${benchDir} is not a folder on this machine.`, studies: [] };
	}
	const files: string[] = [];
	if (await isFile(join(benchDir, "results.jsonl"))) files.push(join(benchDir, "results.jsonl"));
	for (const entry of await readdir(benchDir, { withFileTypes: true }).catch(() => [])) {
		if (entry.isDirectory() && (await isFile(join(benchDir, entry.name, "results.jsonl")))) {
			files.push(join(benchDir, entry.name, "results.jsonl"));
		}
	}
	const studies: ExperimentStudy[] = [];
	for (const file of files.slice(0, MAX_STUDIES)) {
		const study = parseStudy(file, await readFile(file, "utf8").catch(() => ""));
		if (study) studies.push(study);
	}
	studies.sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0));
	return {
		benchDir,
		...(studies.length === 0 ? { note: `No results.jsonl under ${benchDir}.` } : {}),
		studies,
	};
}

interface RunRow {
	arm: string;
	status: string;
	resolved: boolean;
	costUsd: number;
	taskId?: string;
}

export function parseStudy(file: string, text: string): ExperimentStudy | undefined {
	let id: string | undefined;
	let startedAt: number | undefined;
	let finishedAt: number | undefined;
	let tasks = 0;
	let reps: number | undefined;
	let rows = 0;
	let corrupt = 0;
	const runs: RunRow[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let row: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(line);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
			row = parsed as Record<string, unknown>;
		} catch {
			corrupt++;
			continue;
		}
		if (row.schema !== BENCH_SCHEMA) {
			corrupt++;
			continue;
		}
		rows++;
		if (typeof row.study_id === "string") id ??= row.study_id;
		if (row.kind === "study.start") {
			startedAt = timeOf(row.started_at) ?? startedAt;
			tasks = Array.isArray(row.tasks) ? row.tasks.length : tasks;
			reps = typeof row.reps === "number" ? row.reps : reps;
		} else if (row.kind === "study.end") {
			finishedAt = timeOf(row.finished_at) ?? finishedAt;
		} else if (row.kind === "run") {
			const usage = row.usage as { costTotal?: unknown } | undefined;
			const task = row.task as { id?: unknown } | undefined;
			runs.push({
				arm: typeof row.arm === "string" ? row.arm : "unknown",
				status: typeof row.status === "string" ? row.status : "unknown",
				resolved: row.resolved === true,
				costUsd: typeof usage?.costTotal === "number" && Number.isFinite(usage.costTotal) ? usage.costTotal : 0,
				...(typeof task?.id === "string" ? { taskId: task.id } : {}),
			});
		}
	}
	if (rows === 0 || !id) return undefined;
	if (tasks === 0) tasks = new Set(runs.flatMap((run) => (run.taskId ? [run.taskId] : []))).size;
	const byArm = new Map<string, RunRow[]>();
	for (const run of runs) byArm.set(run.arm, [...(byArm.get(run.arm) ?? []), run]);
	const arms: ExperimentArm[] = [...byArm].map(([arm, armRuns]) => {
		const scored = armRuns.filter((run) => run.status === "scored");
		const resolved = scored.filter((run) => run.resolved).length;
		const interval = wilson(resolved, scored.length);
		const costUsd = armRuns.reduce((sum, run) => sum + run.costUsd, 0);
		return {
			arm,
			runs: armRuns.length,
			scored: scored.length,
			resolved,
			...(scored.length > 0 ? { rate: resolved / scored.length } : {}),
			...(interval ? { low: interval.low, high: interval.high } : {}),
			costUsd,
			...(resolved > 0 ? { costPerResolvedUsd: costUsd / resolved } : {}),
			errors: armRuns.length - scored.length,
		};
	});
	arms.sort((left, right) => left.arm.localeCompare(right.arm));
	const separated: Array<[string, string]> = [];
	for (let i = 0; i < arms.length; i++) {
		for (let j = i + 1; j < arms.length; j++) {
			const left = arms[i];
			const right = arms[j];
			if (
				left?.low !== undefined &&
				left.high !== undefined &&
				right?.low !== undefined &&
				right.high !== undefined &&
				(left.high < right.low || right.high < left.low)
			) {
				separated.push([left.arm, right.arm]);
			}
		}
	}
	const taskIds = [...new Set(runs.flatMap((run) => (run.taskId ? [run.taskId] : [])))];
	const sample = taskIds
		.map((task) => ({ task, order: Math.random() }))
		.sort((left, right) => left.order - right.order)
		.slice(0, RERUN_TASKS)
		.map((entry) => entry.task);
	return {
		id,
		file,
		...(sample.length > 0
			? {
					rerun: [
						"node scripts/bench/reliability/runner/bench.mjs",
						`--out ${shellWord(dirname(dirname(file)))}`,
						...sample.map((task) => `--task ${shellWord(task)}`),
						`--arms ${shellWord(arms.map((arm) => arm.arm).join(","))}`,
						"--reps 1",
					].join(" "),
				}
			: {}),
		...(startedAt === undefined ? {} : { startedAt }),
		...(finishedAt === undefined ? {} : { finishedAt }),
		tasks,
		...(reps === undefined ? {} : { reps }),
		arms,
		separated,
		rows,
		corrupt,
	};
}

function shellWord(value: string): string {
	return /^[A-Za-z0-9_./,:=@-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function timeOf(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const at = Date.parse(value);
	return Number.isFinite(at) ? at : undefined;
}

async function isFile(path: string): Promise<boolean> {
	return (await stat(path).catch(() => undefined))?.isFile() === true;
}
