/**
 * EACH ARM'S COPY OF THE REPOSITORY (D-98). Every arm works in a git worktree of its own, at the task's base commit,
 * so arms never see each other's work. The base is the task's worktree as it is, uncommitted work included, written as
 * a commit without touching that worktree: an attempt that carries on from earlier work starts every arm there.
 *
 * An arm's change is its worktree as it is, new files included, against the base, read through an index of its own so
 * the arm's own index is never touched. The picked change is applied to the task's worktree as one patch, and the
 * supervisor commits and verifies it there exactly as it does an attempt's work without the meta-harness.
 *
 * Amended 25 Oct 2026: an arm's own notes (`ARM_NOTES_FILE`, where an arm that plans first writes its plan) are never
 * part of its change, and the base of an attempt with uncommitted work is the same commit every time it is made from
 * the same files on the same HEAD, so a later run can tell that an arm an earlier run finished started where it would.
 *
 * The verifier's one repair try (D-99, D-103, amended 25 Oct 2026) works in a copy of the arm's worktree
 * (`copyArmWorktree`), so the attempt as it first finished is still there when the repair does worse; should the repair
 * have changed the first copy all the same, it is put back as it was (`restoreArmFiles`).
 *
 * Amended 29 Oct 2026: the picked change can be applied with paths left out (`applyAttempt`'s `leaveOut`), so a
 * lockfile an install made, which the repository did not have, stays out of the task's change.
 */

import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { worktreeTree } from "../../sandbox/task-sandbox.js";
import { ARM_NOTES_FILE } from "./strategy.js";

const execFileAsync = promisify(execFile);

const MAX_GIT_BYTES = 512 * 1024 * 1024;
/** Commits made here are Relay's own, never the person's, and never signed with their key. */
const RELAY_AUTHOR: NodeJS.ProcessEnv = {
	GIT_AUTHOR_NAME: "relay",
	GIT_AUTHOR_EMAIL: "relay@localhost",
	GIT_COMMITTER_NAME: "relay",
	GIT_COMMITTER_EMAIL: "relay@localhost",
};

/** Every path of a change but the arm's own notes, as `git diff` takes paths. */
const CHANGE_PATHS = ["--", ".", `:(exclude)${ARM_NOTES_FILE}`];

/**
 * The worktree as it is, as a commit: HEAD when nothing is uncommitted, else a commit of its files on top of HEAD,
 * dated as HEAD is, so the same files on the same HEAD are always the same commit.
 */
export async function armBaseCommit(worktree: string): Promise<string> {
	const head = (await git(worktree, ["rev-parse", "HEAD"])).trim();
	const headTree = (await git(worktree, ["rev-parse", "HEAD^{tree}"])).trim();
	const tree = await worktreeTree(worktree);
	if (tree === headTree) return head;
	const date = `${(await git(worktree, ["log", "-1", "--format=%ct", "HEAD"])).trim()} +0000`;
	return commitTree(worktree, tree, head, "relay: where the arms of this attempt start", {
		GIT_AUTHOR_DATE: date,
		GIT_COMMITTER_DATE: date,
	});
}

/** Whether `dir` is a worktree whose HEAD is `commit`: an arm's copy an earlier run left, still at its base. */
export async function armWorktreeAt(dir: string, commit: string): Promise<boolean> {
	try {
		return (await git(dir, ["rev-parse", "HEAD"])).trim() === commit;
	} catch {
		return false;
	}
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

/**
 * A fresh copy of an arm's worktree for the repair try, at `to`: a detached worktree of `repo` at `base`, with the files
 * `from` holds now laid over it and left uncommitted, as the arm left them. Ignored files (installs, builds) are not
 * copied, so the copy is readied again. Returns the commit of what `from` held, on top of `base`.
 */
export async function copyArmWorktree(repo: string, from: string, base: string, to: string): Promise<string> {
	const state = await attemptCommit(from, base, "relay: an arm's work, copied for one more try");
	await addArmWorktree(repo, to, base);
	await git(to, ["read-tree", "-m", "-u", base, state]);
	await git(to, ["reset", "-q"]);
	return state;
}

/** The tree of a commit. */
export async function treeOf(cwd: string, commit: string): Promise<string> {
	return (await git(cwd, ["rev-parse", `${commit}^{tree}`])).trim();
}

/**
 * Puts `worktree`'s files back to `commit`'s, through an index of its own, so its own index and HEAD are not touched:
 * files `commit` lacks are removed, and every file it has is written as it has it.
 */
export async function restoreArmFiles(worktree: string, commit: string): Promise<void> {
	const now = await worktreeTree(worktree);
	const extra = await git(worktree, ["diff", "--name-only", "--no-renames", "-z", "--diff-filter=D", now, commit]);
	for (const path of extra.split("\0").filter(Boolean)) {
		await rm(join(worktree, path), { force: true });
	}
	const dir = await mkdtemp(join(tmpdir(), "relay-restore-"));
	const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
	try {
		await execFileAsync("git", ["read-tree", commit], { cwd: worktree, env });
		await execFileAsync("git", ["checkout-index", "-a", "-f"], { cwd: worktree, env, maxBuffer: MAX_GIT_BYTES });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** An arm's whole change against `base`, as `git diff` shows it, new and deleted files included, its notes left out. */
export async function attemptDiff(worktree: string, base: string): Promise<string> {
	const tree = await worktreeTree(worktree);
	return git(worktree, ["diff", "--no-color", "--no-ext-diff", base, tree, ...CHANGE_PATHS]);
}

/** An arm's work as a commit on top of `base`, made without touching its worktree, for checks that need a commit. */
export async function attemptCommit(worktree: string, base: string, message: string): Promise<string> {
	const tree = await worktreeTree(worktree);
	return commitTree(worktree, tree, base, message);
}

/** The paths an arm's change touches, against `base`. */
export async function attemptPaths(worktree: string, base: string): Promise<string[]> {
	const tree = await worktreeTree(worktree);
	const listed = await git(worktree, ["diff", "--name-only", "--no-renames", base, tree, ...CHANGE_PATHS]);
	return listed.split("\n").filter((line) => line.length > 0);
}

/**
 * Applies the change from `base` to `commit` to the files of `target`, a worktree whose files are `base` (the task's
 * worktree). Binary files and deletions included, the arm's own notes and the paths in `leaveOut` left out; the
 * target's index and HEAD are not touched.
 */
export async function applyAttempt(
	target: string,
	base: string,
	commit: string,
	leaveOut: readonly string[] = [],
): Promise<void> {
	const patch = await gitBuffer(target, [
		"diff",
		"--binary",
		"--no-color",
		"--no-ext-diff",
		base,
		commit,
		...CHANGE_PATHS,
		...leaveOut.map((path) => `:(exclude,literal)${path}`),
	]);
	if (patch.length === 0) return;
	await gitWithInput(target, ["apply", "--binary", "--whitespace=nowarn", "-"], patch);
}

/** The files of a worktree git does not track and does not ignore. */
export async function untrackedPaths(worktree: string): Promise<string[]> {
	const listed = await git(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
	return listed.split("\0").filter((path) => path.length > 0);
}

/** The files the change from `base` to `commit` adds: new paths, not in `base`. */
export async function addedPaths(cwd: string, base: string, commit: string): Promise<string[]> {
	const listed = await git(cwd, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", base, commit]);
	return listed.split("\0").filter((path) => path.length > 0);
}

/**
 * The change from `base` to `commit` as a patch `git apply` takes, binary files and deletions included, an arm's own
 * notes left out (round 3: the closest attempt's work, kept when none was handed over).
 */
export async function attemptPatch(cwd: string, base: string, commit: string): Promise<Buffer> {
	return gitBuffer(cwd, ["diff", "--binary", "--no-color", "--no-ext-diff", base, commit, ...CHANGE_PATHS]);
}

/**
 * Points the local branch `name` of `repo` at `commit`, made or moved; never pushed (round 3). Git refuses a name it
 * does not take and a branch checked out in a worktree, and so does this.
 */
export async function keepBranch(repo: string, name: string, commit: string): Promise<void> {
	await git(repo, ["check-ref-format", "--branch", name]);
	await git(repo, ["branch", "--force", "--no-track", name, commit]);
}

async function commitTree(
	cwd: string,
	tree: string,
	parent: string,
	message: string,
	dates: NodeJS.ProcessEnv = {},
): Promise<string> {
	const { stdout } = await execFileAsync("git", ["commit-tree", tree, "-p", parent, "-m", message], {
		cwd,
		env: { ...process.env, ...RELAY_AUTHOR, ...dates },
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
