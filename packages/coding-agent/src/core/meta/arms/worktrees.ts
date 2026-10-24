/**
 * EACH ARM'S COPY OF THE REPOSITORY (D-98). Every arm works in a git worktree of its own, at the task's base commit,
 * so arms never see each other's work. The base is the task's worktree as it is, uncommitted work included, written as
 * a commit without touching that worktree: an attempt that carries on from earlier work starts every arm there.
 *
 * An arm's change is its worktree as it is, new files included, against the base, read through an index of its own so
 * the arm's own index is never touched. The picked change is applied to the task's worktree as one patch, and the
 * supervisor commits and verifies it there exactly as it does an attempt's work without the meta-harness.
 */

import { execFile, spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { worktreeTree } from "../../sandbox/task-sandbox.js";

const execFileAsync = promisify(execFile);

const MAX_GIT_BYTES = 512 * 1024 * 1024;
/** Commits made here are Relay's own, never the person's, and never signed with their key. */
const RELAY_AUTHOR: NodeJS.ProcessEnv = {
	GIT_AUTHOR_NAME: "relay",
	GIT_AUTHOR_EMAIL: "relay@localhost",
	GIT_COMMITTER_NAME: "relay",
	GIT_COMMITTER_EMAIL: "relay@localhost",
};

/** The worktree as it is, as a commit: HEAD when nothing is uncommitted, else a commit of its files on top of HEAD. */
export async function armBaseCommit(worktree: string): Promise<string> {
	const head = (await git(worktree, ["rev-parse", "HEAD"])).trim();
	const headTree = (await git(worktree, ["rev-parse", "HEAD^{tree}"])).trim();
	const tree = await worktreeTree(worktree);
	if (tree === headTree) return head;
	return commitTree(worktree, tree, head, "relay: where the arms of this attempt start");
}

/** A detached worktree of `repo` at `commit`, at `dir`. Anything an earlier run left there is removed first. */
export async function addArmWorktree(repo: string, dir: string, commit: string): Promise<void> {
	await removeArmWorktree(repo, dir);
	await mkdir(dirname(dir), { recursive: true });
	await git(repo, ["worktree", "add", "--detach", "--quiet", dir, commit]);
}

/** Removes an arm's worktree and git's note of it. Never throws. */
export async function removeArmWorktree(repo: string, dir: string): Promise<void> {
	await git(repo, ["worktree", "remove", "--force", dir]).catch(() => undefined);
	await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	await git(repo, ["worktree", "prune"]).catch(() => undefined);
}

/** An arm's whole change against `base`, as `git diff` shows it, new and deleted files included. */
export async function attemptDiff(worktree: string, base: string): Promise<string> {
	const tree = await worktreeTree(worktree);
	return git(worktree, ["diff", "--no-color", "--no-ext-diff", base, tree]);
}

/** An arm's work as a commit on top of `base`, made without touching its worktree, for checks that need a commit. */
export async function attemptCommit(worktree: string, base: string, message: string): Promise<string> {
	const tree = await worktreeTree(worktree);
	return commitTree(worktree, tree, base, message);
}

/** The paths an arm's change touches, against `base`. */
export async function attemptPaths(worktree: string, base: string): Promise<string[]> {
	const tree = await worktreeTree(worktree);
	const listed = await git(worktree, ["diff", "--name-only", "--no-renames", base, tree]);
	return listed.split("\n").filter((line) => line.length > 0);
}

/**
 * Applies the change from `base` to `commit` to the files of `target`, a worktree whose files are `base` (the task's
 * worktree). Binary files and deletions included; the target's index and HEAD are not touched.
 */
export async function applyAttempt(target: string, base: string, commit: string): Promise<void> {
	const patch = await gitBuffer(target, ["diff", "--binary", "--no-color", "--no-ext-diff", base, commit]);
	if (patch.length === 0) return;
	await gitWithInput(target, ["apply", "--binary", "--whitespace=nowarn", "-"], patch);
}

async function commitTree(cwd: string, tree: string, parent: string, message: string): Promise<string> {
	const { stdout } = await execFileAsync("git", ["commit-tree", tree, "-p", parent, "-m", message], {
		cwd,
		env: { ...process.env, ...RELAY_AUTHOR },
	});
	return stdout.trim();
}

async function git(cwd: string, args: string[]): Promise<string> {
	return (await gitBuffer(cwd, args)).toString("utf8");
}

async function gitBuffer(cwd: string, args: string[]): Promise<Buffer> {
	const { stdout } = await execFileAsync("git", args, { cwd, encoding: "buffer", maxBuffer: MAX_GIT_BYTES });
	return stdout;
}

function gitWithInput(cwd: string, args: string[], input: Buffer): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, { cwd, stdio: ["pipe", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-4000);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`));
		});
		child.stdin.end(input);
	});
}
