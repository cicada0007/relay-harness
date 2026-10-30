/**
 * THE GITHUB TASKS THIS MACHINE TOOK (D-102), kept in `<agentDir>/github-tasks.json`.
 *
 * One record per issue relayevals.com handed over (`github.issue`), from the moment the command is applied to the pull
 * request or the reason it stopped. The sync agent is its only writer, and every change is one read, change and write
 * under an in-process lock, written to a temporary file and renamed into place, so a crash leaves the old file or the
 * new one, never half of either. A record is what the snapshot's `github` block is built from, so a crash between
 * finishing the work and reporting it loses nothing: the next sync says it again.
 *
 * WHAT IS KEPT is the ids relayevals.com sent (the task's ref, the repository's `owner/name`, the issue's number, the
 * comment that asked), where the work is on this machine (the repository's folder, its queue and the queue task), and
 * how it ended. Never the issue's text: that is the queue task's brief, kept with the queue as every brief is.
 *
 * A FOLLOW-UP ON A PULL REQUEST Relay opened (`github.pull_request`, 25 Oct 2026) is a record too: `issue` is then the
 * pull request's number, `followUp` says so, and `review` is the review that asked, when one did. A record
 * relayevals.com told this machine to stop (`github.stop`: the machine had gone quiet, and another one has the task
 * now) is `stopped` with `cancel` until its queue task is cancelled.
 *
 * A finished record is kept a week, so the site hears its end however long the machine was offline, then dropped.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * accepted  the command was applied; nothing else has happened yet
 * queued    the issue is a task in the repository's queue, and a run was started on it
 * opened    its pull request is open
 * stopped   it ended without one, with `reason`
 */
export type GitHubTaskState = "accepted" | "queued" | "opened" | "stopped";

export interface GitHubTaskRecord {
	/** relayevals.com's id for the task: `gt_` and 24 hex characters. */
	ref: string;
	/** `owner/name` on GitHub. */
	repo: string;
	issue: number;
	/** The comment that asked, for a mention. */
	comment?: number;
	/** A follow-up on the pull request `issue` names, which Relay opened: worked on its branch and pushed to it. */
	followUp?: true;
	/** The review that asked for changes, for a follow-up from a review. */
	review?: number;
	/** The GitHub login that asked. */
	by: string;
	state: GitHubTaskState;
	receivedAt: number;
	updatedAt: number;
	/** The repository's folder on this machine, once it is found or cloned. */
	repoPath?: string;
	queueKey?: string;
	taskId?: string;
	/** When a run was last started on its queue, so a run that ended early is started again, but not every sync. */
	runStartedAt?: number;
	/** How many times a run was started again because the last one ended with the task still waiting. */
	restarts?: number;
	/** How many times getting it ready failed for a reason that may pass (the site or GitHub out of reach). */
	tries?: number;
	pullRequest?: string;
	/** Why it stopped, in Relay's words, one line. */
	reason?: string;
	/** relayevals.com told this machine to stop it; its queue task, if it has one under way, is still to be cancelled. */
	cancel?: true;
	/**
	 * The revision of the requirements the issue was told (30 Oct 2026): 1 for Understand's first list, one more for
	 * each correction a reply on the issue asked for and Understand wrote. Unset is 1.
	 */
	revision?: number;
	/**
	 * A reply on the issue that corrects the requirements (`github.requirements`, 30 Oct 2026), until Understand has
	 * written them again with it: the comment's id and who wrote it (never its text: that is read from GitHub into the
	 * queue task's brief), when it was asked, whether the brief has it yet, and how often the attempt was paused for it.
	 */
	correction?: GitHubCorrection;
}

export interface GitHubCorrection {
	comment: number;
	by: string;
	/** When it was asked, epoch ms: a list written after this is the corrected one. */
	at: number;
	/** The comment was read and added to the queue task's brief, and the attempt under way was paused. */
	applied?: true;
	/** How many times an attempt under way was paused so Understand writes the list again. */
	pauses?: number;
}

export const GITHUB_TASKS_FILE = "github-tasks.json";

/** A finished record is kept this long, then dropped. */
export const KEEP_FINISHED_MS = 7 * 24 * 60 * 60 * 1000;

/** At most this many records are kept: the snapshot sends at most 50. */
const MAX_RECORDS = 50;

export const GITHUB_TASK_REF = /^gt_[0-9a-f]{24}$/u;

export function githubTasksPath(agentDir: string): string {
	return join(agentDir, GITHUB_TASKS_FILE);
}

const STATES: readonly GitHubTaskState[] = ["accepted", "queued", "opened", "stopped"];

function isRecord(value: unknown): value is GitHubTaskRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.ref === "string" &&
		GITHUB_TASK_REF.test(record.ref) &&
		typeof record.repo === "string" &&
		typeof record.issue === "number" &&
		typeof record.by === "string" &&
		typeof record.state === "string" &&
		STATES.includes(record.state as GitHubTaskState) &&
		typeof record.receivedAt === "number" &&
		typeof record.updatedAt === "number"
	);
}

/** Every record, newest first. A missing or unreadable file is none. */
export async function readGitHubTasks(agentDir: string): Promise<GitHubTaskRecord[]> {
	let value: unknown;
	try {
		value = JSON.parse(await readFile(githubTasksPath(agentDir), "utf8"));
	} catch {
		return [];
	}
	const tasks = (value as { tasks?: unknown })?.tasks;
	return (Array.isArray(tasks) ? tasks.filter(isRecord) : []).sort((a, b) => b.receivedAt - a.receivedAt);
}

async function write(agentDir: string, records: readonly GitHubTaskRecord[]): Promise<void> {
	const file = githubTasksPath(agentDir);
	await mkdir(dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify({ version: 1, tasks: records }, null, "\t")}\n`, { mode: 0o600 });
	await rename(temporary, file);
}

/** One change at a time per agent folder, in this process. */
const locks = new Map<string, Promise<unknown>>();

/**
 * Reads every record, lets `change` change them, drops finished ones older than a week, keeps the newest 50, and writes
 * them back. Resolves with what `change` returned.
 */
export function changeGitHubTasks<T>(
	agentDir: string,
	change: (records: GitHubTaskRecord[]) => T | Promise<T>,
	now: number = Date.now(),
): Promise<T> {
	const previous = locks.get(agentDir) ?? Promise.resolve();
	const next = previous.then(async () => {
		const records = await readGitHubTasks(agentDir);
		const answer = await change(records);
		const kept = records
			.filter(
				(record) =>
					(record.state !== "opened" && record.state !== "stopped") || now - record.updatedAt <= KEEP_FINISHED_MS,
			)
			.sort((a, b) => b.receivedAt - a.receivedAt)
			.slice(0, MAX_RECORDS);
		await write(agentDir, kept);
		return answer;
	});
	// The chain waits for this change however it ends, and never holds a rejection nobody would see.
	const settled = next.then(
		() => undefined,
		() => undefined,
	);
	locks.set(agentDir, settled);
	void settled.then(() => {
		if (locks.get(agentDir) === settled) locks.delete(agentDir);
	});
	return next;
}

/** Changes the one record `ref`, when there is one. Resolves with the record as it is after the change. */
export function updateGitHubTask(
	agentDir: string,
	ref: string,
	change: (record: GitHubTaskRecord) => void,
	now: number = Date.now(),
): Promise<GitHubTaskRecord | undefined> {
	return changeGitHubTasks(
		agentDir,
		(records) => {
			const record = records.find((candidate) => candidate.ref === ref);
			if (!record) return undefined;
			change(record);
			record.updatedAt = now;
			return { ...record };
		},
		now,
	);
}
