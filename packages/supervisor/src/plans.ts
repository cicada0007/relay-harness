/**
 * What `relay queue plan` keeps about each plan (D-47): the prompt, the Decider that planned it, what planning cost, and
 * the tasks it added. Plans sit beside the queue at `plans/<plan-id>.json`, and run reports read them.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newRunId } from "./events.js";
import type { TokenBuckets } from "./types.js";

export interface PlanRecord {
	id: string;
	createdAt: number;
	prompt: string;
	/** `provider/id` of the Decider. */
	decider: string;
	/** What the Decider's calls cost, in US dollars. */
	costUsd: number;
	/** The same calls' tokens by bucket (PRO-04). Plans made before they were recorded have none. */
	tokens?: TokenBuckets;
	/** Calls made, counting a retry after an answer that failed its check. */
	calls: number;
	/** The queue's ids for the planned tasks, in plan order. */
	taskIds: string[];
	/**
	 * What the Decider said it followed of what Relay knows about the person (D-96), in a few words each. Only the run
	 * report on this machine names it: a task's report and its pull request never do.
	 */
	followed?: string[];
}

export function newPlanId(now = Date.now()): string {
	return `plan-${newRunId(now)}`;
}

export function planFileFor(queueDir: string, planId: string): string {
	if (!/^plan-[\w-]+$/u.test(planId)) {
		throw new Error(`Not a plan id: ${planId}`);
	}
	return join(queueDir, "plans", `${planId}.json`);
}

export async function writePlanRecord(queueDir: string, record: PlanRecord): Promise<string> {
	const file = planFileFor(queueDir, record.id);
	await mkdir(join(queueDir, "plans"), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`);
	await rename(temp, file);
	return file;
}

/** The plan, or undefined when it is missing or unreadable. */
export async function readPlanRecord(queueDir: string, planId: string): Promise<PlanRecord | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(planFileFor(queueDir, planId), "utf8"));
		if (
			typeof value === "object" &&
			value !== null &&
			typeof (value as PlanRecord).prompt === "string" &&
			typeof (value as PlanRecord).decider === "string"
		) {
			return value as PlanRecord;
		}
	} catch {
		// Missing or unreadable: the report says less.
	}
	return undefined;
}
