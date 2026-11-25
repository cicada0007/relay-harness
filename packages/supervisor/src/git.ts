import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { GENERATED_PATHSPECS } from "./generated-paths.js";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
/** A git command still running after this is killed, so a hung fetch or push cannot stall a long run. */
const GIT_TIMEOUT_MS = 15 * 60 * 1000;
/** Credential helpers are passed for this URL only, so a GitHub token is never offered to another host. */
const GITHUB_CREDENTIAL_HELPER_KEY = "credential.https://github.com.helper";

async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		maxBuffer: MAX_BUFFER,
		timeout: GIT_TIMEOUT_MS,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
	});
	return stdout.trim();
}

export async function repoRoot(cwd: string): Promise<string> {
	return git(cwd, ["rev-parse", "--show-toplevel"]);
}

export async function currentBranch(cwd: string): Promise<string> {
	return git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

/** The main checkout of the repository `cwd` is in, even when `cwd` is inside one of its worktrees. */
export async function mainCheckout(cwd: string): Promise<string> {
	const root = await repoRoot(cwd);
	const commonDir = resolve(root, await git(root, ["rev-parse", "--git-common-dir"]));
	return basename(commonDir) === ".git" ? dirname(commonDir) : root;
}

export async function originUrl(repo: string): Promise<string | undefined> {
	return git(repo, ["remote", "get-url", "origin"]).then(
		(url) => url || undefined,
		() => undefined,
	);
}

/**
 * Where new task branches start (D-27): the remote default branch when origin has one, so a task begins from what is
 * published; otherwise the branch the checkout is on.
 */
export async function defaultBaseBranch(repo: string): Promise<string> {
	const remoteHead = await git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(
		() => "",
	);
	return remoteHead || currentBranch(repo);
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
	try {
		await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
		return true;
	} catch {
		return false;
	}
}

/**
 * Creates the task worktree on its branch, or reuses it so a retry sees the previous attempt's work.
 * Returns whether a new worktree was created. A remote base such as `origin/main` is fetched first,
 * so a task started hours into a run begins from the current remote state.
 */
export async function ensureWorktree(repo: string, path: string, branch: string, base: string): Promise<boolean> {
	if (existsSync(join(path, ".git"))) {
		return false;
	}
	await git(repo, ["worktree", "prune"]);
	if (await branchExists(repo, branch)) {
		await git(repo, ["worktree", "add", path, branch]);
		return true;
	}
	await fetchRemoteBase(repo, base);
	await git(repo, ["worktree", "add", "-b", branch, path, base]);
	return true;
}

/** D-97: two branches a task builds on change the same lines, so no commit can hold both as they are. */
export class MergeConflictError extends Error {
	constructor(
		readonly branches: readonly string[],
		readonly conflicting: string,
	) {
		super(
			`${conflicting} does not merge cleanly with ${branches.slice(0, branches.indexOf(conflicting)).join(" and ")}`,
		);
		this.name = "MergeConflictError";
	}
}

/**
 * D-97: a commit merging `branches`, made without a checkout. Each branch is merged into what the ones before it made
 * (`git merge-tree --write-tree`, then `git commit-tree` with both as parents), so the result holds every branch. Throws
 * MergeConflictError naming the first branch that does not merge cleanly; nothing is written to any branch either way.
 */
export async function mergeCommitOf(repo: string, branches: readonly string[], message: string): Promise<string> {
	const [first, ...rest] = branches;
	if (first === undefined) {
		throw new Error("Nothing to merge.");
	}
	let head = await git(repo, ["rev-parse", "--verify", `${first}^{commit}`]);
	for (const branch of rest) {
		const other = await git(repo, ["rev-parse", "--verify", `${branch}^{commit}`]);
		let tree: string;
		try {
			tree = (await git(repo, ["merge-tree", "--write-tree", "--no-messages", head, other])).split("\n")[0] ?? "";
		} catch (error) {
			// Exit 1 is git's answer that the merge has conflicts; anything else is git failing.
			if ((error as { code?: unknown }).code === 1) {
				throw new MergeConflictError(branches, branch);
			}
			throw error;
		}
		head = await git(repo, ["commit-tree", tree, "-p", head, "-p", other, "-m", message]);
	}
	return head;
}

/**
 * What a task's own setup (`initialize`, `maintenance`) left in its worktree: each file it added or changed, with
 * the content it left there. Read right after setup, so `commitAll` can leave those files out of the task's commit
 * while they are still as setup left them (first-run fixes, 30 Oct 2026): `npm install` writing package-lock.json is
 * not the task's change. A file the agent then changes is the agent's, and goes in.
 */
export async function filesSetupLeft(worktree: string): Promise<Map<string, string>> {
	const left = new Map<string, string>();
	// Not through git(): its trim would take the leading space of the first entry's status.
	const { stdout: listed } = await execFileAsync("git", ["status", "--porcelain", "--untracked-files=all", "-z"], {
		cwd: worktree,
		maxBuffer: MAX_BUFFER,
		timeout: GIT_TIMEOUT_MS,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	for (const entry of listed.split("\0")) {
		if (entry.length < 4) continue;
		const path = entry.slice(3);
		// A rename's second path follows its entry; setup does not rename, and a skipped path only goes in the commit.
		try {
			left.set(path, await git(worktree, ["hash-object", "--", path]));
		} catch {
			// Gone or not a file: nothing to leave out.
		}
	}
	return left;
}

/**
 * Commits everything in a supervisor-owned worktree. Returns the commit sha, or undefined when there was nothing to
 * commit. Files in `leaveOut` (from `filesSetupLeft`) stay out while their content is still what setup left, and so do
 * the files running code leaves behind (`__pycache__`, `.pytest_cache`: `GENERATED_PATHSPECS`, 24 Nov 2026).
 */
export async function commitAll(
	worktree: string,
	message: string,
	leaveOut?: ReadonlyMap<string, string>,
): Promise<string | undefined> {
	await git(worktree, ["add", "-A", "--", ".", ...GENERATED_PATHSPECS]);
	for (const [path, hash] of leaveOut ?? []) {
		const now = await git(worktree, ["hash-object", "--", path]).catch(() => undefined);
		if (now === hash) await git(worktree, ["reset", "-q", "--", path]).catch(() => undefined);
	}
	if (!(await git(worktree, ["diff", "--cached", "--name-only"]))) {
		return undefined;
	}
	await git(worktree, ["commit", "-m", message]);
	return git(worktree, ["rev-parse", "HEAD"]);
}

export async function headCommit(worktree: string): Promise<string> {
	return git(worktree, ["rev-parse", "HEAD"]);
}

/**
 * The commit `base` names now, fetched first when it is a remote branch (D-27), so it is what a clean checkout of it
 * would hold. Undefined when git cannot say.
 */
export async function baseCommit(repo: string, base: string): Promise<string | undefined> {
	await fetchRemoteBase(repo, base);
	return git(repo, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).then(
		(sha) => sha || undefined,
		() => undefined,
	);
}

/** The commit `ref` names in `repo` as it stands, without fetching anything, or undefined when git cannot say. */
export async function commitOf(repo: string, ref: string): Promise<string | undefined> {
	return git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(
		(sha) => sha || undefined,
		() => undefined,
	);
}

/**
 * The paths in the checkout that git ignores, relative to its root, each as the ignore pattern matched it: a folder is
 * listed once, with a trailing slash, rather than file by file (`node_modules/`, `packages/a/dist/`).
 */
export async function ignoredPaths(worktree: string): Promise<string[]> {
	const listed = await git(worktree, [
		"status",
		"--porcelain=v1",
		"-z",
		"--ignored=matching",
		"--untracked-files=normal",
	]);
	return listed
		.split("\0")
		.filter((entry) => entry.startsWith("!! "))
		.map((entry) => entry.slice(3));
}

/** Whether git ignores `path` (relative to the checkout's root) as it is on disk now, a symbolic link included. */
export async function isIgnored(worktree: string, path: string): Promise<boolean> {
	return git(worktree, ["check-ignore", "--quiet", "--no-index", "--", path]).then(
		() => true,
		() => false,
	);
}

/** The newest commit `left` and `right` share, or undefined when they share none or git cannot say. */
export async function mergeBase(repo: string, left: string, right: string): Promise<string | undefined> {
	return git(repo, ["merge-base", left, right]).then(
		(sha) => sha || undefined,
		() => undefined,
	);
}

/**
 * How many paths in the checkout differ from its last commit: staged, unstaged and untracked, as `git status` lists
 * them. Zero is a clean working tree (LOGIN_BUILD §4.1).
 */
export async function workingTreeChanges(repo: string): Promise<number> {
	const status = await git(repo, ["status", "--porcelain=v1", "--untracked-files=normal"]);
	return status.split("\n").filter((line) => line.trim()).length;
}

/** How many commits `head` has that `base` does not. */
export async function commitsAhead(repo: string, base: string, head: string): Promise<number> {
	return Number.parseInt(await git(repo, ["rev-list", "--count", `${base}..${head}`]), 10) || 0;
}

/**
 * Every path the worktree has changed since it left `base`: committed, staged, unstaged and untracked, relative to the
 * repository root, sorted.
 */
export async function changedFilesSince(worktree: string, base: string): Promise<string[]> {
	const mergeBase = await git(worktree, ["merge-base", base, "HEAD"]);
	const [tracked, untracked] = await Promise.all([
		git(worktree, ["diff", "--name-only", "--no-renames", mergeBase]),
		git(worktree, ["ls-files", "--others", "--exclude-standard"]),
	]);
	const paths = new Set([...tracked.split("\n"), ...untracked.split("\n")].filter(Boolean));
	return [...paths].sort();
}

/** Paths `head` changes compared with where it left `base`, relative to the repository root, sorted. */
export async function changedFilesBetween(repo: string, base: string, head: string): Promise<string[]> {
	const output = await git(repo, ["diff", "--name-only", "--no-renames", `${base}...${head}`]);
	return output.split("\n").filter(Boolean).sort();
}

export interface FileChangeStatus {
	path: string;
	status: "added" | "modified" | "deleted" | "changed";
}

/** Paths `head` changes compared with where it left `base`, with how each changed, sorted by path. */
export async function fileChangesBetween(repo: string, base: string, head: string): Promise<FileChangeStatus[]> {
	const output = await git(repo, ["diff", "--name-status", "--no-renames", `${base}...${head}`]);
	return output
		.split("\n")
		.filter(Boolean)
		.map((line): FileChangeStatus => {
			const [code = "", ...rest] = line.split("\t");
			const status = code.startsWith("A")
				? "added"
				: code.startsWith("D")
					? "deleted"
					: code.startsWith("M")
						? "modified"
						: "changed";
			return { path: rest.join("\t"), status };
		})
		.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/**
 * How much `head` changes compared with where it left `base` (TEAM-14): the files it touches and the lines it adds and
 * deletes, as `git diff --numstat` counts them. A binary file counts as a file with no lines.
 */
export interface DiffSize {
	files: number;
	added: number;
	deleted: number;
}

export async function diffSizeBetween(repo: string, base: string, head: string): Promise<DiffSize> {
	const output = await git(repo, ["diff", "--numstat", "--no-renames", `${base}...${head}`]);
	const size: DiffSize = { files: 0, added: 0, deleted: 0 };
	for (const line of output.split("\n")) {
		if (!line.trim()) continue;
		const [added = "-", deleted = "-"] = line.split("\t");
		size.files++;
		// A binary file is `-` in both columns.
		size.added += Number.parseInt(added, 10) || 0;
		size.deleted += Number.parseInt(deleted, 10) || 0;
	}
	return size;
}

/** The unified diff `head` makes to where it left `base`, without the `exclude` paths, cut to `maxChars`. */
export async function diffBetween(
	repo: string,
	base: string,
	head: string,
	maxChars: number,
	exclude: readonly string[] = [],
): Promise<string> {
	const output = await git(repo, [
		"diff",
		"--no-renames",
		"--no-color",
		`${base}...${head}`,
		"--",
		".",
		...exclude.map((path) => `:(exclude)${path}`),
	]);
	return output.length > maxChars
		? `${output.slice(0, maxChars)}\n[${output.length - maxChars} more characters of the diff are left out]`
		: output;
}

/** The commits `head` has that `base` does not, oldest first, as short sha and subject. */
export async function commitsBetween(
	repo: string,
	base: string,
	head: string,
): Promise<Array<{ sha: string; subject: string }>> {
	const output = await git(repo, ["log", "--reverse", "--format=%h%x09%s", `${base}..${head}`]);
	return output
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [sha = "", ...subject] = line.split("\t");
			return { sha, subject: subject.join("\t") };
		});
}

/**
 * Commits only `paths`, even when git ignores them and whatever else is staged or changed. Returns the new commit.
 * The supervisor uses it for files it writes itself, such as a task's report.
 */
export async function commitFiles(worktree: string, paths: readonly string[], message: string): Promise<string> {
	await git(worktree, ["add", "--force", "--", ...paths]);
	await git(worktree, ["commit", "--quiet", "-m", message, "--", ...paths]);
	return git(worktree, ["rev-parse", "HEAD"]);
}

/**
 * Points the task branch at the worktree's current commit and checks it out, in case the agent switched branches or
 * detached HEAD. The commit does not change, so uncommitted work stays as it is.
 */
export async function checkoutBranchAtHead(worktree: string, branch: string): Promise<void> {
	const current = await git(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
	if (current !== branch) {
		await git(worktree, ["checkout", "--quiet", "-B", branch]);
	}
}

/** A throwaway worktree on no branch, for running commands against a commit or the base without creating a task branch. */
export async function addDetachedWorktree(repo: string, path: string, base: string): Promise<void> {
	await git(repo, ["worktree", "prune"]);
	await fetchRemoteBase(repo, base);
	await git(repo, ["worktree", "add", "--detach", path, base]);
}

export async function removeWorktree(repo: string, path: string): Promise<void> {
	await git(repo, ["worktree", "remove", "--force", path]);
}

/**
 * Adds `pattern` to the repository's `info/exclude`, which every worktree of it shares, unless it is there already. It is
 * for files relay's own commands write that no commit should carry (D-45).
 */
export async function excludeFromCommits(repo: string, pattern: string): Promise<void> {
	const commonDir = resolve(repo, await git(repo, ["rev-parse", "--git-common-dir"]));
	const file = join(commonDir, "info", "exclude");
	const current = await readFile(file, "utf8").catch(() => "");
	if (current.split("\n").some((line) => line.trim() === pattern)) {
		return;
	}
	await mkdir(dirname(file), { recursive: true });
	await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`);
}

export interface PushCredential {
	/** A git credential helper, used for https://github.com only and never written to git config. */
	helper: string;
	/** Environment the helper reads, for example the token. */
	env: Record<string, string>;
}

/**
 * Pushes a task branch to origin. With a credential, the helper replaces any other github.com helper for this one
 * command, so the token comes from the environment and never lands in config, the remote URL or argv (D-26).
 */
export async function pushBranch(
	repo: string,
	branch: string,
	credential?: PushCredential,
	/** What to push to it: the local branch of the same name, or a commit (D-70). */
	source = `refs/heads/${branch}`,
): Promise<void> {
	const config = credential
		? ["-c", `${GITHUB_CREDENTIAL_HELPER_KEY}=`, "-c", `${GITHUB_CREDENTIAL_HELPER_KEY}=${credential.helper}`]
		: [];
	await git(repo, [...config, "push", "--quiet", "origin", `${source}:refs/heads/${branch}`], credential?.env);
}

/**
 * Fetches one branch of origin into its remote-tracking ref, `origin/<branch>`, and returns the commit it is at (D-102:
 * a follow-up on a pull request starts there). With a credential, as `pushBranch` takes one, so a private repository
 * cloned with a GitHub App's token can be fetched too; the token never lands in config, the remote URL or argv.
 */
export async function fetchRemoteBranch(repo: string, branch: string, credential?: PushCredential): Promise<string> {
	const config = credential
		? ["-c", `${GITHUB_CREDENTIAL_HELPER_KEY}=`, "-c", `${GITHUB_CREDENTIAL_HELPER_KEY}=${credential.helper}`]
		: [];
	await git(
		repo,
		[...config, "fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
		credential?.env,
	);
	return git(repo, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`]);
}

async function fetchRemoteBase(repo: string, base: string): Promise<void> {
	const remoteBase = base.match(/^origin\/(.+)$/u)?.[1];
	if (remoteBase) {
		await git(repo, ["fetch", "--quiet", "origin", remoteBase]).catch(() => undefined);
	}
}
