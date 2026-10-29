/**
 * What Understand's rules read of a repository (D-100): its tracked files at one commit with their sizes, which of them
 * mention a name, (amended 25 Oct 2026, round 3) each text file's lines, for the repository's size, and (amended 30 Oct
 * 2026, E4) a file's text, for the task's requirements. All come from git, so uncommitted files never count and nothing is checked out.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RepoFacts } from "./rules.js";

const execFileAsync = promisify(execFile);

/** Long enough for a large repository's listing; a search that takes longer counts as finding nothing. */
const LIST_TIMEOUT_MS = 30_000;
const GREP_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 64 * 1024 * 1024;

/** The repository at `commit`, as git has it. Each answer is read once. */
export function gitRepoFacts(repo: string, commit: string): RepoFacts {
	let listing: Promise<Map<string, number>> | undefined;
	let counting: Promise<Map<string, number>> | undefined;
	return {
		files: () => {
			listing ??= listFiles(repo, commit);
			return listing;
		},
		mentioning: (word, limit) => filesMentioning(repo, commit, word, limit),
		lines: () => {
			counting ??= linesByFile(repo, commit);
			return counting;
		},
		read: (path) => readFileAt(repo, commit, path),
	};
}

/** A tracked file's text at the commit (`git show`), or undefined when git does not have it there. */
async function readFileAt(repo: string, commit: string, path: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["show", `${commit}:${path}`], {
			cwd: repo,
			maxBuffer: MAX_BUFFER,
			timeout: GREP_TIMEOUT_MS,
		});
		return stdout;
	} catch {
		return undefined;
	}
}

/**
 * `git grep -c -z -I -e ''`: every text file at the commit with its number of lines (an empty pattern matches every line;
 * binary files are passed over). Throws when git fails or takes longer than a listing may.
 */
async function linesByFile(repo: string, commit: string): Promise<Map<string, number>> {
	const lines = new Map<string, number>();
	let stdout: string;
	try {
		({ stdout } = await execFileAsync("git", ["grep", "-c", "-z", "-I", "--no-color", "-e", "", commit, "--"], {
			cwd: repo,
			maxBuffer: MAX_BUFFER,
			timeout: LIST_TIMEOUT_MS,
		}));
	} catch (error) {
		// git grep exits 1 when no file has a line, which is no lines at all; anything else is trouble.
		if ((error as { code?: unknown }).code === 1 && !(error as { killed?: boolean }).killed) return lines;
		throw error;
	}
	const prefix = `${commit}:`;
	// With -z each file is `<commit>:<path>\0<lines>\n`, so a path may hold any character.
	for (const line of stdout.split("\n")) {
		const nul = line.indexOf("\0");
		if (nul < 0) continue;
		const path = line.slice(0, nul);
		lines.set(path.startsWith(prefix) ? path.slice(prefix.length) : path, Number(line.slice(nul + 1)) || 0);
	}
	return lines;
}

/** `git ls-tree -r -l`: every blob at the commit, by path, with its size. */
async function listFiles(repo: string, commit: string): Promise<Map<string, number>> {
	const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "-l", "-z", commit], {
		cwd: repo,
		maxBuffer: MAX_BUFFER,
		timeout: LIST_TIMEOUT_MS,
	});
	const files = new Map<string, number>();
	for (const entry of stdout.split("\0")) {
		const tab = entry.indexOf("\t");
		if (tab < 0) continue;
		const [, type, , size] = entry.slice(0, tab).split(/\s+/u);
		if (type !== "blob") continue;
		files.set(entry.slice(tab + 1), Number(size) || 0);
	}
	return files;
}

/** `git grep -l -w -F`: the files at the commit that mention `word` as a whole word. */
async function filesMentioning(repo: string, commit: string, word: string, limit: number): Promise<string[]> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["grep", "-l", "-w", "-F", "-I", "--no-color", "-e", word, commit, "--"],
			{ cwd: repo, maxBuffer: MAX_BUFFER, timeout: GREP_TIMEOUT_MS },
		);
		const prefix = `${commit}:`;
		return stdout
			.split("\n")
			.filter(Boolean)
			.map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line))
			.slice(0, limit);
	} catch {
		// git grep exits 1 when nothing matches; a search that fails or times out finds nothing either.
		return [];
	}
}
