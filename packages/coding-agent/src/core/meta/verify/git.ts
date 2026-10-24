/**
 * The verifier's git plumbing (D-99). Every check runs on a commit, so a clean copy holds only what the attempt left
 * (D-33): the worktree as it is, new files included and ignored files left out, made into a commit on top of the
 * attempt's base through a throwaway index. A reproducing test is laid over a commit the same way. Nothing in the
 * attempt's worktree, its index or its branch changes, and no ref is written: the commits are reached by their hash
 * alone, as the check machine reaches every commit it checks.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** A file laid over a commit: a reproducing test's. */
export interface FileOverlay {
	path: string;
	content: string;
}

/** Who the verifier's commits say made them. They are never pushed or kept under a name. */
const IDENTITY = {
	GIT_AUTHOR_NAME: "Relay",
	GIT_AUTHOR_EMAIL: "relay@localhost",
	GIT_COMMITTER_NAME: "Relay",
	GIT_COMMITTER_EMAIL: "relay@localhost",
};

/** A commit of `worktree` as it is now, on top of `base`, with `overlay` laid over it. */
export async function snapshotCommit(
	worktree: string,
	base: string,
	message: string,
	overlay: readonly FileOverlay[] = [],
	signal?: AbortSignal,
): Promise<string> {
	return withIndex(async (env, dir) => {
		await git(worktree, ["read-tree", "HEAD"], env, signal);
		await git(worktree, ["add", "-A", "--", "."], env, signal);
		await layOver(worktree, overlay, env, dir, signal);
		const tree = await git(worktree, ["write-tree"], env, signal);
		return git(worktree, ["commit-tree", tree, "-p", base, "-m", message], env, signal);
	});
}

/** A commit of `commit`'s tree in `repo` with `overlay` laid over it, on top of `commit`. */
export async function overlayCommit(
	repo: string,
	commit: string,
	message: string,
	overlay: readonly FileOverlay[],
	signal?: AbortSignal,
): Promise<string> {
	return withIndex(async (env, dir) => {
		await git(repo, ["read-tree", commit], env, signal);
		await layOver(repo, overlay, env, dir, signal);
		const tree = await git(repo, ["write-tree"], env, signal);
		return git(repo, ["commit-tree", tree, "-p", commit, "-m", message], env, signal);
	});
}

/**
 * Makes sure `repo` holds `commit`, which was made in `worktree`. A worktree of the repository shares its objects, so
 * this is a lookup; a separate copy (one brought back from a sandbox) is fetched from by the commit's hash.
 */
export async function ensureCommitIn(
	repo: string,
	worktree: string,
	commit: string,
	signal?: AbortSignal,
): Promise<void> {
	if (await hasCommit(repo, commit, signal)) return;
	await git(
		repo,
		[
			"fetch",
			"-q",
			"--no-tags",
			"--no-write-fetch-head",
			"--upload-pack",
			"git -c uploadpack.allowAnySHA1InWant=true upload-pack",
			worktree,
			commit,
		],
		process.env,
		signal,
	);
}

export async function hasCommit(repo: string, commit: string, signal?: AbortSignal): Promise<boolean> {
	try {
		await git(repo, ["cat-file", "-e", `${commit}^{commit}`], process.env, signal);
		return true;
	} catch {
		signal?.throwIfAborted();
		return false;
	}
}

/** A file's text at a commit, or undefined when the commit has no such file. */
export async function readAtCommit(
	repo: string,
	commit: string,
	path: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	try {
		return await git(repo, ["show", `${commit}:${path}`], process.env, signal, false);
	} catch {
		signal?.throwIfAborted();
		return undefined;
	}
}

/** Every file a commit tracks. */
export async function listAtCommit(repo: string, commit: string, signal?: AbortSignal): Promise<string[]> {
	const out = await git(repo, ["ls-tree", "-r", "-z", "--name-only", commit], process.env, signal, false);
	return out.split("\0").filter(Boolean);
}

/** The files at a commit that hold any of `words` as a whole word, in git's order. */
export async function grepAtCommit(
	repo: string,
	commit: string,
	words: readonly string[],
	signal?: AbortSignal,
): Promise<string[]> {
	if (words.length === 0) return [];
	try {
		const out = await git(
			repo,
			["grep", "-l", "-w", "-F", "-I", ...words.flatMap((word) => ["-e", word]), commit, "--"],
			process.env,
			signal,
		);
		return out
			.split("\n")
			.filter(Boolean)
			.map((line) => line.slice(line.indexOf(":") + 1));
	} catch {
		// git grep exits 1 when nothing matches.
		signal?.throwIfAborted();
		return [];
	}
}

/** One file a diff touches. */
export interface DiffFile {
	path: string;
	deleted: boolean;
}

/** The files a `git diff` touches, from its headers. */
export function diffFiles(diff: string): DiffFile[] {
	const files: DiffFile[] = [];
	for (const part of diff.split(/(?=^diff --git )/mu)) {
		const header = /^diff --git a\/(\S+) b\/(\S+)/u.exec(part);
		if (!header?.[2]) continue;
		files.push({ path: header[2], deleted: /^deleted file mode /mu.test(part) });
	}
	return files;
}

/** The lines a diff adds and removes, headers left out. */
export function changedLines(diff: string): number {
	let count = 0;
	for (const line of diff.split("\n")) {
		if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
			count++;
		}
	}
	return count;
}

async function layOver(
	cwd: string,
	overlay: readonly FileOverlay[],
	env: NodeJS.ProcessEnv,
	dir: string,
	signal?: AbortSignal,
): Promise<void> {
	for (const [index, file] of overlay.entries()) {
		const source = join(dir, `overlay-${index}`);
		await writeFile(source, file.content);
		const blob = await git(cwd, ["hash-object", "-w", "--no-filters", source], env, signal);
		await git(cwd, ["update-index", "--add", "--cacheinfo", `100644,${blob},${file.path}`], env, signal);
	}
}

async function withIndex<T>(work: (env: NodeJS.ProcessEnv, dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), "relay-verify-"));
	try {
		return await work({ ...process.env, ...IDENTITY, GIT_INDEX_FILE: join(dir, "index") }, dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function git(
	cwd: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
	trim = true,
): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		env,
		timeout: 60_000,
		maxBuffer: 64 * 1024 * 1024,
		...(signal ? { signal } : {}),
	});
	return trim ? stdout.trim() : stdout;
}
