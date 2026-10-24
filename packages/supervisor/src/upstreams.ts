import { upstreamsOf } from "./store.js";
import type { QueueFile, Task } from "./types.js";

/**
 * WHERE A TASK'S BRANCH STARTS (D-12, D-97).
 *
 * A task that builds on nothing starts from the queue's base; one that builds on one task, from that task's branch; one
 * that builds on several, from a commit merging their branches, made when its branch is first made and kept on the task
 * (`mergedBase`). What the task changed is always measured from where it started, so the merged branches' own changes
 * are never counted as its own. Its pull request targets the first task it names, as D-12 says for one.
 *
 * A follow-up on a pull request Relay opened (D-102, `followsUp`) starts from that pull request's branch as GitHub has
 * it, `origin/<branch>` (fetched before the task is added, with the App's token), whatever the queue holds: the pull
 * request may have moved on since Relay opened it, by a person's push or by another machine. Its own change is
 * measured from there, and it is pushed there.
 */
export interface TaskBase {
	/** What git compares the task's branch with. Undefined only while the merged commit is still to be made. */
	ref?: string;
	/** The branch its pull request targets. */
	pullRequestBase: string;
	/** How the log, its events and its report name where it starts. */
	words: string;
	/** The branches to merge, when it builds on several and the merged commit is not made yet. */
	toMerge?: string[];
	/** It starts from the queue's base. */
	fromQueueBase: boolean;
}

export function taskBase(
	queue: Pick<QueueFile, "tasks" | "baseBranch">,
	task: Pick<Task, "dependsOn" | "mergedBase" | "followsUp">,
): TaskBase {
	if (task.followsUp) {
		const { branch, pullRequest } = task.followsUp;
		return {
			ref: `origin/${branch}`,
			pullRequestBase: branch,
			words: `pull request #${pullRequest.number}'s branch ${branch}`,
			fromQueueBase: false,
		};
	}
	const branches = upstreamsOf(task).flatMap((id) => {
		const upstream = queue.tasks.find((candidate) => candidate.id === id);
		return upstream ? [upstream.branch] : [];
	});
	const [first] = branches;
	if (first === undefined) {
		return { ref: queue.baseBranch, pullRequestBase: queue.baseBranch, words: queue.baseBranch, fromQueueBase: true };
	}
	if (branches.length === 1) {
		return { ref: first, pullRequestBase: first, words: first, fromQueueBase: false };
	}
	const words = `${branches.slice(0, -1).join(", ")} and ${branches.at(-1)}`;
	return task.mergedBase
		? { ref: task.mergedBase, pullRequestBase: first, words, fromQueueBase: false }
		: { pullRequestBase: first, words, toMerge: branches, fromQueueBase: false };
}

/** What git compares a task's branch with, for reading what it changed: where it started, or the queue's base. */
export function branchBaseOf(
	queue: Pick<QueueFile, "tasks" | "baseBranch">,
	task: Pick<Task, "dependsOn" | "mergedBase" | "followsUp">,
): string {
	return taskBase(queue, task).ref ?? queue.baseBranch;
}
