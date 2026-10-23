/**
 * A WORKFLOW'S RUNS (D-97): what each run did, kept beside the queue, and how its tasks went, read from the queue.
 *
 * Every run of a workflow, whatever fired it, is one line in `<queue>/workflows/runs.jsonl`: when, what fired it, the
 * version of the file it worked from, and the tasks it added. Nothing of it goes into the repository. How the tasks went
 * is never copied there: it is read from the queue each time, so it is what the queue says now.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { QueueFile, Task } from "@relay/supervisor";

export type WorkflowFiredBy = "schedule" | "issue-label" | "manual";

/** planned: it added tasks. nothing: there was nothing to do. refused: a limit or the plan said no. failed: it broke. */
export type WorkflowRunOutcome = "planned" | "nothing" | "refused" | "failed";

export interface WorkflowRunRecord {
	run: string;
	workflow: string;
	at: number;
	firedBy: WorkflowFiredBy;
	outcome: WorkflowRunOutcome;
	/** SHA-256 of the workflow file the run worked from; absent when the file could not be read. */
	file?: string;
	taskIds: string[];
	/** The plan its request became (D-47), when the Decider planned one. */
	planId?: string;
	/** What planning cost, in US dollars. */
	planUsd?: number;
	/** Why it did nothing, was refused or failed, or what it found. One line. */
	detail?: string;
}

export function workflowRunsFile(queueDir: string): string {
	return join(queueDir, "workflows", "runs.jsonl");
}

export async function appendWorkflowRun(queueDir: string, record: WorkflowRunRecord): Promise<void> {
	await mkdir(join(queueDir, "workflows"), { recursive: true });
	await appendFile(workflowRunsFile(queueDir), `${JSON.stringify(record)}\n`);
}

/** Every run recorded for the queue, oldest first; a line that cannot be read is passed over. */
export async function readWorkflowRuns(queueDir: string, workflow?: string): Promise<WorkflowRunRecord[]> {
	const text = await readFile(workflowRunsFile(queueDir), "utf8").catch(() => "");
	const runs: WorkflowRunRecord[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value = JSON.parse(line) as WorkflowRunRecord;
			if (typeof value.run === "string" && typeof value.workflow === "string" && Array.isArray(value.taskIds)) {
				if (workflow === undefined || value.workflow === workflow) runs.push(value);
			}
		} catch {
			// A torn line from a run that died while writing it.
		}
	}
	return runs.sort((a, b) => a.at - b.at);
}

/** One task of a run, as the queue has it now. */
export interface WorkflowRunTask {
	id: string;
	title: string;
	status: Task["status"];
	attempts: number;
	costUsd: number;
	pullRequest?: string;
	parkedReason?: string;
	/** The check its last attempt failed on, when one failed. */
	failingCommand?: string;
	/** A budget one of its attempts ran out of. */
	budgetHit?: "turns" | "spend" | "time";
	/** Its last attempt changed nothing. */
	changedNothing?: boolean;
}

export interface WorkflowRunView extends WorkflowRunRecord {
	tasks: WorkflowRunTask[];
	/** Every task it added is verified, parked or removed, or it added none. */
	finished: boolean;
	spendUsd: number;
	verified: number;
	parked: number;
}

/** Each run with how its tasks went, as the queue says now, newest first. */
export function viewWorkflowRuns(
	runs: readonly WorkflowRunRecord[],
	queue: Pick<QueueFile, "tasks">,
): WorkflowRunView[] {
	const byId = new Map(queue.tasks.map((task) => [task.id, task]));
	return [...runs]
		.sort((a, b) => b.at - a.at)
		.map((record) => {
			const tasks = record.taskIds.flatMap((id) => {
				const task = byId.get(id);
				return task ? [runTask(task)] : [];
			});
			const done = tasks.filter(
				(task) => task.status === "verified" || task.status === "parked" || task.status === "removed",
			);
			return {
				...record,
				tasks,
				finished: record.outcome !== "planned" || done.length === tasks.length,
				spendUsd: tasks.reduce((sum, task) => sum + task.costUsd, record.planUsd ?? 0),
				verified: tasks.filter((task) => task.status === "verified").length,
				parked: tasks.filter((task) => task.status === "parked").length,
			};
		});
}

function runTask(task: Task): WorkflowRunTask {
	const last = [...task.history].reverse().find((entry) => entry.outcome !== "interrupted");
	const budgetHit = task.history.find((entry) => entry.budget !== undefined)?.budget;
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		attempts: task.attempts,
		costUsd: task.history.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0),
		...(task.pullRequest ? { pullRequest: task.pullRequest.url } : {}),
		...(task.parkedReason ? { parkedReason: task.parkedReason } : {}),
		...(last?.failingCommand ? { failingCommand: last.failingCommand } : {}),
		...(budgetHit ? { budgetHit } : {}),
		...(last?.outcome === "no_changes" ? { changedNothing: true } : {}),
	};
}

/** A run in one line: "24 Oct 02:00 · schedule · 2 tasks: 1 verified, 1 set aside · $3.10". */
export function describeRun(run: WorkflowRunView): string {
	const when = new Date(run.at).toLocaleString(undefined, {
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
	const by =
		run.firedBy === "manual" ? "run by hand" : run.firedBy === "schedule" ? "on its schedule" : "on its label";
	const what =
		run.outcome === "planned"
			? `${run.tasks.length === 1 ? "1 task" : `${run.tasks.length} tasks`}: ${taskCounts(run)}`
			: run.outcome === "nothing"
				? `nothing to do${run.detail ? ` (${run.detail})` : ""}`
				: `${run.outcome === "refused" ? "refused" : "failed"}: ${run.detail ?? "no reason recorded"}`;
	const spend = run.spendUsd > 0 ? ` · $${run.spendUsd.toFixed(2)}` : "";
	return `${when} · ${by} · ${what}${spend}`;
}

function taskCounts(run: WorkflowRunView): string {
	const waiting = run.tasks.filter((task) => task.status === "queued" || task.status === "running").length;
	const removed = run.tasks.filter((task) => task.status === "removed").length;
	const parts = [
		run.verified > 0 ? `${run.verified} verified` : undefined,
		run.parked > 0 ? `${run.parked} set aside` : undefined,
		removed > 0 ? `${removed} removed` : undefined,
		waiting > 0 ? `${waiting} still to run` : undefined,
	].filter(Boolean);
	return parts.join(", ") || "none left in the queue";
}
