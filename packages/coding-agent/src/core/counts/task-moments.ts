/**
 * THE PROOF EVENTS, FROM A QUEUE RUN (30 Oct 2026; D-72's amendment): the moments of a task's life the site counts for
 * "proven tasks a week", taken from the events a queue run already tells `onTaskEvent` about. Never the task's words.
 *
 * - `attempt.started`, the first one the task's log holds: `relay.task.started`, with where it came from.
 * - `task.verified`: `relay.task.proven` at L1 (Relay's own checks on a clean copy), with where it came from. A level
 *   that rises later (the person's CI, their approval) is `relay.task.level`, counted where the level is kept
 *   (`meta/verify/levels.ts`).
 * - `task.parked`: `relay.task.stopped`, with whose side the structured stop puts it on (E6), and whether an agent had
 *   said it was done first (a `said` line in the task's log).
 *
 * Where it came from: GITHUB for a task relayevals.com's GitHub App handed this machine (its record in
 * `github-tasks.json` names it, or its issue or follow-up), CHAT for a run the person's open Relay started and holds
 * (`--attached-to`), QUEUE for everything else. Every count goes through the opt-out outbox (`sender.ts`), so nothing is
 * sent before the notice, and nothing at all with telemetry off. Never throws.
 */

import { readTaskLog, type Task, type TaskEvent, type TaskLogEntry } from "@relay/supervisor";
import { type GitHubTaskRecord, readGitHubTasks } from "../meta/github/records.js";
import { stopSideCode, type TaskSourceCode } from "./codes.js";
import { type CountsOptions, countTaskProven, countTaskStarted, countTaskStopped } from "./sender.js";

export interface TaskMomentInput {
	task: Task;
	event: TaskEvent;
	/** The queue the run works: the task's log is read from it. */
	queueDir: string;
	/** The agent folder whose `github-tasks.json` says which tasks are GitHub's. */
	agentDir: string;
	/** The run is held by a person's open Relay (`--attached-to`). */
	attached: boolean;
	counts?: CountsOptions;
}

/** Whether a record is this queue task's: by id, else by the issue it works or the pull request it follows up. */
export function isGitHubTaskOf(record: GitHubTaskRecord, task: Task): boolean {
	if (record.taskId !== undefined) return record.taskId === task.id;
	if (record.followUp) return task.followsUp?.pullRequest.number === record.issue;
	return (
		task.source.kind === "issue" &&
		task.source.number === record.issue &&
		task.source.repo.toLowerCase() === record.repo.toLowerCase()
	);
}

/** Where a task came from, as the proof events say it. */
export async function taskSourceOf(
	task: Task,
	input: Pick<TaskMomentInput, "agentDir" | "attached">,
): Promise<TaskSourceCode> {
	const records = await readGitHubTasks(input.agentDir).catch((): GitHubTaskRecord[] => []);
	if (records.some((record) => isGitHubTaskOf(record, task))) return "GITHUB";
	return input.attached ? "CHAT" : "QUEUE";
}

/** Counts the moment one event of a queue run is, when it is one. Resolves when it is in the outbox. */
export async function countTaskMoment(input: TaskMomentInput): Promise<void> {
	try {
		const { task, event } = input;
		switch (event.type) {
			case "attempt.started": {
				// Its first start only: a paused or interrupted attempt starts again without being a new task.
				const log = await readTaskLog(input.queueDir, task.id).catch((): TaskLogEntry[] => []);
				const starts = log.filter((entry) => entry.kind === "state" && entry.state === "running").length;
				if (starts > 1) return;
				countTaskStarted(await taskSourceOf(task, input), input.counts);
				return;
			}
			case "task.verified":
				countTaskProven(1, await taskSourceOf(task, input), input.counts);
				return;
			case "task.parked": {
				const log = await readTaskLog(input.queueDir, task.id).catch((): TaskLogEntry[] => []);
				const saidDone = log.some((entry) => entry.kind === "said");
				countTaskStopped(stopSideCode(task.stop?.whose), saidDone, input.counts);
				return;
			}
			default:
				return;
		}
	} catch {
		// A count is worth less than anything it could disturb.
	}
}
