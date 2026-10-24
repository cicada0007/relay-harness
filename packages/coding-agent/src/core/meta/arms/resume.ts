/**
 * ARMS THAT RESUME (D-98, amended 25 Oct 2026). When the daemon or `relay queue run` stops in the middle of a task, or
 * a person pauses it, the arms that had already finished are not worked again: the next run of the same attempt uses
 * their copy of the repository and what they left, and starts only the arms that had not finished.
 *
 * Beside each arm's copy, `<queue>/meta/arms/<task>/<arm>.json` keeps its `FinishedAttempt` once it finished or
 * stopped at its budget (an arm that failed or was stopped is started again), with the session a Relay arm left and
 * whether the run it ran in counted what it spent (a run killed outright did not, so the next one does); and
 * `<queue>/meta/arms/<task>/plan.json` keeps what Understand and the router said for the attempt, so the next run
 * works the same arms rather than asking again. A saved arm is used only for the same task, the same attempt of it,
 * the same base commit and the same arm (harness, model, way of working, budget and where), and only while its copy is
 * still a worktree at that base; anything else is started afresh. The copies and these files are removed once the
 * task's attempt is done (picked or not) or the task is dropped (`queue-runner.ts`).
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ArmSpec, FinishedAttempt, MetaTask, RoutePlan, TaskProfile } from "../types.js";
import { armTaskDir, armWorktreeDir } from "./run-arms.js";
import { armWorktreeAt, attemptDiff, removeArmWorktree } from "./worktrees.js";

const VERSION = 1;
const PLAN_FILE = "plan.json";

/** A finished arm an earlier run left, and what its driver needs to go on with it. */
export interface SavedArm {
	attempt: FinishedAttempt;
	/** The session a Relay arm worked in, for its repair try. */
	sessionFile?: string;
}

/** Finished arms kept across runs, for one attempt of one task. */
export interface ArmResume {
	/** The arm as an earlier run of this attempt finished it, when it did and its copy is still there. */
	load(task: MetaTask, arm: ArmSpec): Promise<SavedArm | undefined>;
	/** Keeps an arm that finished, or stopped at its budget, for a later run of this attempt. */
	save(task: MetaTask, saved: SavedArm): Promise<void>;
	/** Forgets an arm: it is working again (its one repair try), so what was kept is no longer what it left. */
	forget(task: MetaTask, armId: string): Promise<void>;
}

/** What Understand and the router said for an attempt, kept so a later run of it works the same arms. */
export interface SavedPlan {
	profile: TaskProfile;
	plan: RoutePlan;
	/** What the arms and the verifier could spend, after Understand. */
	budgetUsd: number;
}

/** The kept arms of one attempt of a task, as files beside the arms' copies. */
export class ArmResumeStore implements ArmResume {
	/** Arms whose kept attempt this run used, by id. */
	readonly reused = new Set<string>();
	/**
	 * Of those, the ones whose spend the run they ran in already handed the queue (`markCounted`). A run that was killed
	 * outright never did, so its arms' spend is counted by the run that uses them.
	 */
	readonly counted = new Set<string>();

	constructor(
		/** `<queue>/meta/arms`. */
		private readonly dir: string,
		/** The queue's attempt of the task this run works. */
		private readonly attempt: number,
	) {}

	async load(task: MetaTask, arm: ArmSpec): Promise<SavedArm | undefined> {
		const file = this.armFile(task.id, arm.id);
		const record = await readJson(file);
		if (!record || !this.same(record, task) || record.spec !== specKey(arm)) return undefined;
		const saved = record.saved as SavedArm | undefined;
		const worktree = armWorktreeDir(this.dir, task.id, arm.id);
		if (!saved?.attempt || saved.attempt.worktree !== worktree) return undefined;
		if (!(await armWorktreeAt(worktree, task.baseCommit))) return undefined;
		// The change is read again from the copy, so what is used is what is there.
		const diff = await attemptDiff(worktree, task.baseCommit).catch(() => undefined);
		if (diff === undefined) return undefined;
		this.reused.add(arm.id);
		if (record.counted === true) this.counted.add(arm.id);
		return {
			attempt: { ...saved.attempt, arm, worktree, baseCommit: task.baseCommit, diff },
			...(saved.sessionFile ? { sessionFile: saved.sessionFile } : {}),
		};
	}

	async save(task: MetaTask, saved: SavedArm): Promise<void> {
		const { attempt } = saved;
		await this.write(this.armFile(task.id, attempt.arm.id), {
			...this.key(task),
			spec: specKey(attempt.arm),
			savedAt: new Date().toISOString(),
			saved: {
				attempt: { ...attempt, arm: { ...attempt.arm, budgetUsd: finiteOrNull(attempt.arm.budgetUsd) } },
				...(saved.sessionFile ? { sessionFile: saved.sessionFile } : {}),
			},
		});
	}

	async forget(task: MetaTask, armId: string): Promise<void> {
		this.reused.delete(armId);
		this.counted.delete(armId);
		await rm(this.armFile(task.id, armId), { force: true }).catch(() => undefined);
	}

	/** Notes that what these kept arms spent is in the spend this run handed the queue. Never throws. */
	async markCounted(taskId: string, armIds: readonly string[]): Promise<void> {
		for (const armId of armIds) {
			const file = this.armFile(taskId, armId);
			const record = await readJson(file);
			if (record) await this.write(file, { ...record, counted: true }).catch(() => undefined);
		}
	}

	/** What an earlier run of this attempt said, when it was for the same task, attempt and base commit. */
	async loadPlan(task: MetaTask): Promise<SavedPlan | undefined> {
		const record = await readJson(join(armTaskDir(this.dir, task.id), PLAN_FILE));
		if (!record || !this.same(record, task)) return undefined;
		const saved = record.saved as SavedPlan | undefined;
		if (!saved?.profile || !Array.isArray(saved.plan?.arms)) return undefined;
		return {
			profile: saved.profile,
			plan: {
				...saved.plan,
				budgetUsd: numberOrInfinity(saved.plan.budgetUsd),
				arms: saved.plan.arms.map((arm) => ({ ...arm, budgetUsd: numberOrInfinity(arm.budgetUsd) })),
			},
			budgetUsd: numberOrInfinity(saved.budgetUsd),
		};
	}

	async savePlan(task: MetaTask, saved: SavedPlan): Promise<void> {
		await this.write(join(armTaskDir(this.dir, task.id), PLAN_FILE), {
			...this.key(task),
			savedAt: new Date().toISOString(),
			saved: {
				profile: saved.profile,
				plan: {
					...saved.plan,
					budgetUsd: finiteOrNull(saved.plan.budgetUsd),
					arms: saved.plan.arms.map((arm) => ({ ...arm, budgetUsd: finiteOrNull(arm.budgetUsd) })),
				},
				budgetUsd: finiteOrNull(saved.budgetUsd),
			},
		});
	}

	/** Whether an arm's attempt is kept for a later run. */
	kept(taskId: string, armId: string): boolean {
		return existsSync(this.armFile(taskId, armId));
	}

	private armFile(taskId: string, armId: string): string {
		return `${armWorktreeDir(this.dir, taskId, armId)}.json`;
	}

	private key(task: MetaTask): { version: number; taskId: string; attempt: number; baseCommit: string } {
		return { version: VERSION, taskId: task.id, attempt: this.attempt, baseCommit: task.baseCommit };
	}

	private same(record: Record<string, unknown>, task: MetaTask): boolean {
		return (
			record.version === VERSION &&
			record.taskId === task.id &&
			record.attempt === this.attempt &&
			record.baseCommit === task.baseCommit
		);
	}

	private async write(file: string, value: unknown): Promise<void> {
		await mkdir(dirname(file), { recursive: true });
		const temp = `${file}.${process.pid}.tmp`;
		await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
		await rename(temp, file);
	}
}

/**
 * Removes a task's arms: every copy of the repository under `<dir>/<task>` and git's note of each, and what was kept of
 * them. Never throws.
 */
export async function removeTaskArms(repo: string, dir: string, taskId: string): Promise<void> {
	const taskDir = armTaskDir(dir, taskId);
	const entries = await readdir(taskDir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (entry.isDirectory()) await removeArmWorktree(repo, join(taskDir, entry.name));
	}
	await rm(taskDir, { recursive: true, force: true }).catch(() => undefined);
}

/** The tasks that have arms under `dir`, by the folder name each has there. */
export async function tasksWithArms(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/** An arm as a key: the same arm is the same harness, model, way of working, budget and place, under the same id. */
export function specKey(arm: ArmSpec): string {
	return JSON.stringify([
		arm.id,
		arm.harness,
		arm.model,
		arm.strategy,
		arm.where,
		Number.isFinite(arm.budgetUsd) ? Math.round(arm.budgetUsd * 1e6) / 1e6 : "unlimited",
	]);
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(file, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** JSON has no infinity: a budget with no limit is kept as null. */
function finiteOrNull(value: number): number | null {
	return Number.isFinite(value) ? value : null;
}

function numberOrInfinity(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}
