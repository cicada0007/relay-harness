/**
 * What Understand's rules read of a repository (D-100): its tracked files at one commit with their sizes, and which of
 * them mention a name. Both come from git, so uncommitted files never count and nothing is checked out.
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
	return {
		files: () => {
			listing ??= listFiles(repo, commit);
			return listing;
		},
		mentioning: (word, limit) => filesMentioning(repo, commit, word, limit),
	};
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
