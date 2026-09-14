import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
/** A git command still running after this is killed, so a hung fetch or push cannot stall a long run. */
const GIT_TIMEOUT_MS = 15 * 60 * 1000;
const CLONE_TIMEOUT_MS = 60 * 60 * 1000;
/** Credential helpers are configured for this URL only, so a GitHub token is never offered to another host. */
const GITHUB_CREDENTIAL_HELPER_KEY = "credential.https://github.com.helper";

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		maxBuffer: MAX_BUFFER,
		timeout: GIT_TIMEOUT_MS,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	return stdout.trim();
}

export async function repoRoot(cwd: string): Promise<string> {
	return git(cwd, ["rev-parse", "--show-toplevel"]);
}

export async function currentBranch(cwd: string): Promise<string> {
	return git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export interface SupervisorPaths {
	repo: string;
	/** Queue, lock and event log. Lives under the git dir so it never shows up in any worktree's status. */
	stateDir: string;
	/** Task worktrees. Kept outside the repository for the same reason. */
	worktreesDir: string;
}

export async function resolveSupervisorPaths(
	cwd: string,
	overrides: Partial<Omit<SupervisorPaths, "repo">> = {},
): Promise<SupervisorPaths> {
	const repo = await repoRoot(cwd);
	const commonDir = resolve(repo, await git(repo, ["rev-parse", "--git-common-dir"]));
	const mainRepo = basename(commonDir) === ".git" ? dirname(commonDir) : repo;
	return {
		repo: mainRepo,
		stateDir: overrides.stateDir ?? join(commonDir, "relay-supervisor"),
		worktreesDir: overrides.worktreesDir ?? join(dirname(mainRepo), `.${basename(mainRepo)}-supervisor`),
	};
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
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
	const remoteBase = base.match(/^origin\/(.+)$/)?.[1];
	if (remoteBase) {
		await git(repo, ["fetch", "--quiet", "origin", remoteBase]).catch(() => undefined);
	}
	await git(repo, ["worktree", "add", "-b", branch, path, base]);
	return true;
}

/** Commits everything in a supervisor-owned worktree. Returns the commit sha, or undefined when there was nothing to commit. */
export async function commitAll(worktree: string, message: string): Promise<string | undefined> {
	await git(worktree, ["add", "-A"]);
	if (!(await git(worktree, ["diff", "--cached", "--name-only"]))) {
		return undefined;
	}
	await git(worktree, ["commit", "-m", message]);
	return git(worktree, ["rev-parse", "HEAD"]);
}

export async function headCommit(worktree: string): Promise<string> {
	return git(worktree, ["rev-parse", "HEAD"]);
}

/** How many commits `head` has that `base` does not. */
export async function commitsAhead(repo: string, base: string, head: string): Promise<number> {
	return Number.parseInt(await git(repo, ["rev-list", "--count", `${base}..${head}`]), 10) || 0;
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
	const remoteBase = base.match(/^origin\/(.+)$/)?.[1];
	if (remoteBase) {
		await git(repo, ["fetch", "--quiet", "origin", remoteBase]).catch(() => undefined);
	}
	await git(repo, ["worktree", "add", "--detach", path, base]);
}

export async function fetchOrigin(repo: string): Promise<void> {
	await git(repo, ["fetch", "--quiet", "--prune", "origin"]);
}

export async function removeWorktree(repo: string, path: string): Promise<void> {
	await git(repo, ["worktree", "remove", "--force", path]);
}

export async function pushBranch(repo: string, branch: string): Promise<void> {
	await git(repo, ["push", "--quiet", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
}

/**
 * Clones with a repository-local credential helper for github.com, so every later fetch and push in the clone and its
 * worktrees authenticates the same way, and no other host is ever offered the token.
 */
export async function cloneRepository(url: string, dir: string, credentialHelper?: string): Promise<void> {
	const config = credentialHelper
		? ["-c", `${GITHUB_CREDENTIAL_HELPER_KEY}=`, "-c", `${GITHUB_CREDENTIAL_HELPER_KEY}=${credentialHelper}`]
		: [];
	await execFileAsync("git", ["clone", "--quiet", ...config, url, dir], {
		maxBuffer: MAX_BUFFER,
		timeout: CLONE_TIMEOUT_MS,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
}

/**
 * Points a clone at exactly one credential helper for github.com, replacing inherited helpers for that host only.
 * A helper an older version set for every host is removed.
 */
export async function setCredentialHelper(repo: string, helper: string): Promise<void> {
	for (const key of ["credential.helper", GITHUB_CREDENTIAL_HELPER_KEY]) {
		await git(repo, ["config", "--local", "--unset-all", key]).catch(() => undefined);
	}
	await git(repo, ["config", "--local", "--add", GITHUB_CREDENTIAL_HELPER_KEY, ""]);
	await git(repo, ["config", "--local", "--add", GITHUB_CREDENTIAL_HELPER_KEY, helper]);
}

/** Hash of the worktree's uncommitted state plus HEAD, so two identical states compare equal. */
export async function worktreeFingerprint(worktree: string): Promise<string> {
	const [head, status, diff] = await Promise.all([
		git(worktree, ["rev-parse", "HEAD"]),
		git(worktree, ["status", "--porcelain=v1", "-uall"]),
		git(worktree, ["diff", "HEAD", "--binary"]),
	]);
	return createHash("sha256").update(head).update("\0").update(status).update("\0").update(diff).digest("hex");
}
