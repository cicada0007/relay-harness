/**
 * TASKS WAITING FOR A PLAN TO RESET (D-107). While a task's arm waits out its plan's limit, a file beside the queue,
 * `<queue>/meta/waiting/<task>.json`, says which arms wait, on which plan, until when, and where their work is kept;
 * it goes once the arms go on or the task ends. The task's state reads "waiting" while every arm still working waits
 * (S0's `TaskView.state`); the run's log has the same as `meta.waiting` and `meta.resumed` events.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PlanProvider } from "./types.js";

/** One arm waiting for its plan's window to reset. */
export interface WaitingArm {
	armId: string;
	provider: PlanProvider;
	/** When it goes on, epoch milliseconds. */
	resetsAt: number;
	/** Where its work is kept meanwhile: `relay/<task>-<arm>`. */
	branch: string;
	/** Why it waits, in plain words. */
	reason: string;
}

/** A task's waiting arms, and whether the whole task waits (no arm of it is working). */
export interface WaitingTask {
	taskId: string;
	arms: WaitingArm[];
	/** Every arm still working is waiting: the task's state is "waiting". */
	waiting: boolean;
	/** The soonest reset among its waiting arms, epoch milliseconds. */
	resetsAt: number;
}

export function waitingDir(queueDir: string): string {
	return join(queueDir, "meta", "waiting");
}

/** Keeps what a task waits for, or removes it when nothing of it waits. Never throws. */
export async function writeWaiting(queueDir: string, task: WaitingTask | { taskId: string; arms: [] }): Promise<void> {
	const path = join(waitingDir(queueDir), `${task.taskId}.json`);
	try {
		if (task.arms.length === 0) {
			await rm(path, { force: true });
			return;
		}
		await mkdir(waitingDir(queueDir), { recursive: true });
		const temporary = `${path}.${process.pid}.tmp`;
		await writeFile(temporary, `${JSON.stringify(task, null, "\t")}\n`);
		await rename(temporary, path);
	} catch {
		// A note that cannot be written never stops a task; the run's log still says it waits.
	}
}

/** Every task waiting for a plan to reset, as the files say. */
export function readWaiting(queueDir: string): WaitingTask[] {
	const dir = waitingDir(queueDir);
	if (!existsSync(dir)) return [];
	const tasks: WaitingTask[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as WaitingTask;
			if (typeof parsed.taskId === "string" && Array.isArray(parsed.arms)) tasks.push(parsed);
		} catch {
			// A half-written note is skipped.
		}
	}
	return tasks;
}

/** Tracks one task's arms as they wait and go on, and keeps its note. */
export class TaskWaiting {
	private readonly arms = new Map<string, WaitingArm>();
	private working: number;
	private written: Promise<void> = Promise.resolve();

	constructor(
		private readonly queueDir: string,
		private readonly taskId: string,
		armCount: number,
		private readonly onChange?: (task: WaitingTask | undefined) => void,
	) {
		this.working = armCount;
	}

	/** The task as it waits now, or undefined when no arm of it waits. */
	get state(): WaitingTask | undefined {
		const arms = [...this.arms.values()];
		if (arms.length === 0) return undefined;
		return {
			taskId: this.taskId,
			arms,
			waiting: arms.length >= this.working,
			resetsAt: Math.min(...arms.map((arm) => arm.resetsAt)),
		};
	}

	wait(arm: WaitingArm): void {
		this.arms.set(arm.armId, arm);
		this.changed();
	}

	resume(armId: string): void {
		if (this.arms.delete(armId)) this.changed();
	}

	/** D-116: one more arm starts, after the ones counted when the task began (arms worked one at a time). */
	started(): void {
		this.working++;
		this.changed();
	}

	/** An arm ended: it no longer works, and no longer waits. */
	ended(armId: string): void {
		this.working = Math.max(0, this.working - 1);
		this.arms.delete(armId);
		this.changed();
	}

	/** Removes the note, once the task's arms are done. */
	async clear(): Promise<void> {
		this.arms.clear();
		await this.written;
		await writeWaiting(this.queueDir, { taskId: this.taskId, arms: [] });
	}

	/** Settles once the note is written. */
	flush(): Promise<void> {
		return this.written;
	}

	private changed(): void {
		const state = this.state;
		this.written = this.written.then(() => writeWaiting(this.queueDir, state ?? { taskId: this.taskId, arms: [] }));
		this.onChange?.(state);
	}
}
