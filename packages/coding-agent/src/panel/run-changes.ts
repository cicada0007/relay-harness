/**
 * A run's changes (DASHBOARD §4 Runs, §10 `diff?commit=`, DASH-09): the branch each of its tasks worked on, the commits
 * on it, and one commit's diff at a time, fetched when a person opens it (§9: "diffs fetched per commit").
 *
 * The branches are the ones the run's own `attempt.started` records name, so a run's diff route shows only commits on
 * its tasks' branches: a commit that none of them reaches is refused, whatever else the repository holds. The panel
 * reads git and never writes to the repository.
 */

import type { QueueFile } from "@relay/supervisor";
import type { PanelCommitDiff, PanelEvent, PanelRunCommits } from "./api-types.js";
import { gitCapped, gitLog, gitOutput, gitSucceeds, resolveRef } from "./git-read.js";
import { HttpError } from "./http.js";

/** An abbreviated or whole SHA-1 (7 to 40 hex digits), or a whole SHA-256 (64). */
const COMMIT = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/u;
/** A branch or base name as the engine writes them; anything else is not asked of git. */
const REF_NAME = /^[A-Za-z0-9._/-]+$/u;
/** The most of one commit's patch a page is sent; the rest is cut, and the answer says so. */
export const MAX_COMMIT_DIFF_BYTES = 256 * 1024;
/** The most of its file list, one line per file. A commit that touched more files says so. */
const MAX_FILE_LIST_BYTES = 64 * 1024;
/** Commits listed per branch. */
const MAX_BRANCH_COMMITS = 50;

/** A task the run attempted: the branch and base its latest attempt in the run named, and the commits it recorded. */
export interface RunTaskBranch {
	taskId: string;
	branch: string;
	base?: string;
	/** Each commit an attempt of the run recorded, by attempt. */
	recorded: Map<string, number>;
}

/** The `commit` a diff is asked for: hex only, of a length a commit can have. Anything else is refused before git. */
export function commitParam(value: string | null): string {
	const sha = (value ?? "").trim().toLowerCase();
	if (!sha) throw new HttpError(400, "Say which commit: ?commit=<sha>.");
	if (!COMMIT.test(sha)) {
		throw new HttpError(400, "A commit is 7 to 40 hexadecimal characters, or 64 for a SHA-256 repository.");
	}
	return sha;
}

/**
 * The tasks a run attempted, from its log, in the order they first started. A task whose attempt record names no branch
 * (a log written before it did) takes the one its queue gives it.
 */
export function runTaskBranches(events: readonly PanelEvent[], file: QueueFile | undefined): RunTaskBranch[] {
	const tasks = new Map<string, RunTaskBranch>();
	for (const event of events) {
		const { taskId } = event;
		if (!taskId) continue;
		if (event.type === "attempt.started") {
			const branch =
				typeof event.branch === "string" ? event.branch : file?.tasks.find((task) => task.id === taskId)?.branch;
			if (!branch || !refName(branch)) continue;
			const task = tasks.get(taskId) ?? { taskId, branch, recorded: new Map<string, number>() };
			task.branch = branch;
			const base = typeof event.base === "string" && refName(event.base) ? event.base : undefined;
			if (base) task.base = base;
			tasks.set(taskId, task);
		}
		if (event.type === "attempt.finished" && typeof event.commit === "string" && COMMIT.test(event.commit)) {
			const task = tasks.get(taskId);
			const attempt = event.attempt;
			if (task && typeof attempt === "number") task.recorded.set(event.commit, attempt);
		}
	}
	return [...tasks.values()];
}

/** Each task branch of a run with its commits since its base, newest first. */
export async function runCommits(
	repoPath: string,
	branches: readonly RunTaskBranch[],
	titles: ReadonlyMap<string, string>,
): Promise<PanelRunCommits> {
	const tasks: PanelRunCommits["tasks"] = [];
	for (const task of branches) {
		const title = titles.get(task.taskId);
		const tip = await resolveRef(repoPath, `refs/heads/${task.branch}`);
		const view: PanelRunCommits["tasks"][number] = {
			taskId: task.taskId,
			...(title === undefined ? {} : { title }),
			branch: task.branch,
			...(task.base ? { base: task.base } : {}),
			exists: tip !== undefined,
			commits: [],
			more: false,
		};
		tasks.push(view);
		if (!tip) continue;
		const base = task.base ? await resolveRef(repoPath, task.base) : undefined;
		// Without its base, the branch's history reaches back through everything it started from; only the commits
		// this run's attempts recorded are its own, then.
		const listed = base
			? await gitLog(repoPath, { range: `${base}..${tip}`, limit: MAX_BRANCH_COMMITS + 1 })
			: (
					await Promise.all(
						[...task.recorded.keys()].map((sha) => gitLog(repoPath, { range: `${sha}^!`, limit: 1 })),
					)
				).flat();
		view.more = listed.length > MAX_BRANCH_COMMITS;
		view.commits = listed.slice(0, MAX_BRANCH_COMMITS).map((commit) => {
			const attempt = task.recorded.get(commit.sha);
			return {
				sha: commit.sha,
				subject: commit.subject,
				author: commit.author,
				at: commit.at,
				...(attempt === undefined ? {} : { attempt }),
			};
		});
	}
	return { tasks };
}

/**
 * One commit, when one of the run's task branches reaches it: its message, the files it changed, and its patch, cut at
 * MAX_COMMIT_DIFF_BYTES. A commit the repository does not hold, or that no task branch of the run reaches, is a 404.
 */
export async function commitDiff(
	repoPath: string,
	branches: readonly RunTaskBranch[],
	sha: string,
): Promise<PanelCommitDiff> {
	const commit = await resolveRef(repoPath, sha);
	if (!commit) throw new HttpError(404, `The repository has no commit ${sha}.`);
	const on: string[] = [];
	for (const branch of new Set(branches.map((task) => task.branch))) {
		if (await gitSucceeds(repoPath, ["merge-base", "--is-ancestor", commit, `refs/heads/${branch}`])) on.push(branch);
	}
	if (on.length === 0) throw new HttpError(404, `Commit ${sha} is not on any of this run's task branches.`);
	const [meta, numstat, patch] = await Promise.all([
		gitOutput(repoPath, ["show", "-s", "--format=%H%x00%P%x00%an%x00%at%x00%B", commit]),
		gitCapped(
			repoPath,
			["show", "--format=", "--numstat", "--no-color", "--no-ext-diff", "--no-textconv", commit],
			MAX_FILE_LIST_BYTES,
		),
		gitCapped(
			repoPath,
			["show", "--format=", "--patch", "--no-color", "--no-ext-diff", "--no-textconv", commit],
			MAX_COMMIT_DIFF_BYTES,
		),
	]);
	const [full = commit, parents = "", author = "", seconds = "0", ...message] = meta.split("\0");
	const text = message.join("\0").trimEnd();
	const newline = text.indexOf("\n");
	const subject = newline < 0 ? text : text.slice(0, newline);
	const body = newline < 0 ? "" : text.slice(newline + 1).trim();
	return {
		sha: full.trim(),
		parents: parents.split(" ").filter(Boolean),
		subject,
		...(body ? { body } : {}),
		author,
		at: Number.parseInt(seconds, 10) * 1000,
		branches: on,
		files: numstat.text
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => {
				const [added = "-", deleted = "-", ...path] = line.split("\t");
				return {
					path: path.join("\t"),
					...(added === "-" ? {} : { added: Number.parseInt(added, 10) }),
					...(deleted === "-" ? {} : { deleted: Number.parseInt(deleted, 10) }),
				};
			}),
		filesTruncated: numstat.truncated,
		patch: patch.text,
		truncated: patch.truncated,
	};
}

function refName(name: string): boolean {
	return REF_NAME.test(name) && !name.startsWith("-") && !name.includes("..");
}
