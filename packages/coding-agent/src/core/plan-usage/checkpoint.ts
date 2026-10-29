/**
 * AN ARM'S WORK, KEPT AT A PLAN LIMIT (D-104, the canvas's T21: "checkpointed on relay/stream-exports-claude · picks up
 * from that commit after the reset · nothing is lost, nothing is redone").
 *
 * When an arm's plan refuses it, everything in its copy is committed on top of the task's base commit, without
 * touching the copy, and the local branch `relay/<task>-<arm>` is moved to that commit. It is never pushed. When the
 * window resets the arm goes on in the same copy; when the process stopped meanwhile, the next run lays the branch's
 * files into the arm's fresh copy first (`restoreCheckpoint`), so it still picks up from there.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { attemptCommit, attemptDiff } from "../meta/arms/worktrees.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	return stdout.trim();
}

/** The branch an arm's work is kept on at a plan limit: `relay/<task>-<arm>`. */
export function checkpointBranch(taskId: string, armId: string): string {
	return `relay/${taskId}-${armId}`;
}

/** Commits what the arm's copy holds on top of `base` and moves its checkpoint branch there. Returns the commit. */
export async function checkpointArm(worktree: string, base: string, branch: string, why: string): Promise<string> {
	const commit = await attemptCommit(worktree, base, `relay: checkpoint at a plan limit\n\n${why}`);
	await git(worktree, ["update-ref", `refs/heads/${branch}`, commit]);
	return commit;
}

/**
 * Lays an arm's checkpoint into its copy when the copy is fresh (nothing changed from `base`) and the checkpoint was
 * made on the same base. Returns whether it did.
 */
export async function restoreCheckpoint(worktree: string, base: string, branch: string): Promise<boolean> {
	const commit = await git(worktree, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => "");
	if (!commit) return false;
	const parent = await git(worktree, ["rev-parse", `${commit}^`]).catch(() => "");
	const baseCommit = await git(worktree, ["rev-parse", base]).catch(() => base);
	if (parent !== baseCommit) return false;
	if ((await attemptDiff(worktree, base)).trim()) return false;
	await git(worktree, ["read-tree", "-m", "-u", base, commit]);
	await git(worktree, ["reset", "-q"]);
	return true;
}

/** Removes an arm's checkpoint branch, once its task no longer needs it. Never throws. */
export async function dropCheckpoint(repo: string, branch: string): Promise<void> {
	await git(repo, ["update-ref", "-d", `refs/heads/${branch}`]).catch(() => undefined);
}
