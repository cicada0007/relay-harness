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
import { GENERATED_PATHSPECS } from "@relay/supervisor";

const execFileAsync = promisify(execFile);

/**
 * The whole change between two commits, every file, no renames, no context lines (amended 30 Oct 2026, E5: the test
 * integrity check reads it, `integrity.ts`).
 */
export async function diffCommits(repo: string, base: string, head: string, signal?: AbortSignal): Promise<string> {
	return git(
		repo,
		["diff", "--no-renames", "--no-color", "--no-ext-diff", "-U0", base, head],
		process.env,
		signal,
		false,
	);
}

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
		// Files running code leaves behind (`__pycache__`) are not the attempt's work (24 Nov 2026): a verified branch
		// committed six .pyc files, and its reviewer said it would not merge it.
		await git(worktree, ["add", "-A", "--", ".", ...GENERATED_PATHSPECS], env, signal);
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

/** The paths of `paths` that the repository's ignore rules in `worktree` leave out, so a commit of it would not hold them. */
export async function ignoredPaths(
	worktree: string,
	paths: readonly string[],
	signal?: AbortSignal,
): Promise<string[]> {
	if (paths.length === 0) return [];
	try {
		const out = await git(worktree, ["check-ignore", "--no-index", "--", ...paths], process.env, signal);
		return out.split("\n").filter(Boolean);
	} catch {
		// git check-ignore exits 1 when it ignores none of them.
		signal?.throwIfAborted();
		return [];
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

/**
 * Whether a commit is known to have no file at `path` (D-113). False when it has one, and when the commit cannot be read:
 * only a file git says is absent counts as absent.
 */
export async function missingAtCommit(
	repo: string,
	commit: string,
	path: string,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		const out = await git(repo, ["ls-tree", "-z", "--name-only", commit, "--", path], process.env, signal, false);
		return out.split("\0").filter(Boolean).length === 0;
	} catch {
		signal?.throwIfAborted();
		return false;
	}
}

/**
 * Where a task's stack grew from (D-113): the commit `base` and `commit` both come from, or undefined when it is
 * `commit` itself (the task starts from the base) or git cannot say.
 */
export async function startCommitOf(
	repo: string,
	base: string,
	commit: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	try {
		const start = await git(repo, ["merge-base", base, commit], process.env, signal);
		const own = await git(repo, ["rev-parse", `${commit}^{commit}`], process.env, signal);
		return start && start !== own ? start : undefined;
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
		const path = diffPath(part);
		if (path === undefined) continue;
		files.push({ path, deleted: /^deleted file mode /mu.test(part) });
	}
	return files;
}

/**
 * The path one `diff --git` part changes, from its header, whatever the person's git settings: the `a/` and `b/`
 * prefixes, another one-letter prefix (`diff.mnemonicPrefix`), none (`diff.noPrefix`), and a path git quotes because
 * it holds other than plain characters. For a rename, the path it leaves. Undefined when the part has no header.
 */
export function diffPath(part: string): string | undefined {
	const header = /^diff --git (.+)$/mu.exec(part)?.[1]?.trimEnd();
	if (!header) return undefined;
	if (header.startsWith('"')) {
		const quoted = readQuoted(header);
		return quoted === undefined ? undefined : withoutPrefix(quoted);
	}
	const half = (header.length - 1) / 2;
	if (Number.isInteger(half) && header[half] === " ") {
		const left = withoutPrefix(header.slice(0, half));
		if (left === withoutPrefix(header.slice(half + 1))) return left;
	}
	const after = /^\+\+\+ (.+)$/mu.exec(part)?.[1]?.trimEnd();
	if (after && after !== "/dev/null")
		return withoutPrefix(after.startsWith('"') ? (readQuoted(after) ?? after) : after);
	return withoutPrefix(header.split(" ")[0] ?? header);
}

function withoutPrefix(path: string): string {
	return /^[a-z]\//u.test(path) ? path.slice(2) : path;
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** The first C-quoted string at the start of `text`, as git writes a path it quotes, or undefined. */
function readQuoted(text: string): string | undefined {
	const bytes: number[] = [];
	for (let index = 1; index < text.length; index++) {
		const char = text[index] ?? "";
		if (char === '"') return Buffer.from(bytes).toString("utf8");
		if (char !== "\\") {
			bytes.push(...Buffer.from(char, "utf8"));
			continue;
		}
		const next = text[index + 1] ?? "";
		const octal = /^[0-7]{3}/u.exec(text.slice(index + 1))?.[0];
		if (octal) {
			bytes.push(Number.parseInt(octal, 8));
			index += 3;
		} else if (ESCAPES[next] !== undefined) {
			bytes.push(ESCAPES[next] ?? 0);
			index += 1;
		} else {
			return undefined;
		}
	}
	return undefined;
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
