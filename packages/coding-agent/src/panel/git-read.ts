/** Read-only git calls the panel makes on a repository: a diff, a log, the worktrees. It never writes to a repository. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 8 * 1024 * 1024;

export async function gitOutput(repo: string, args: readonly string[]): Promise<string> {
	const { stdout } = await run("git", ["-C", repo, ...args], {
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
	});
	return stdout;
}

/** The commit a ref names, or undefined when it names none. */
export async function resolveRef(repo: string, ref: string): Promise<string | undefined> {
	try {
		return (await gitOutput(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim() || undefined;
	} catch {
		return undefined;
	}
}

export interface LogEntry {
	sha: string;
	subject: string;
	author: string;
	at: number;
}

const FIELD = "";
const RECORD = "";

/** Commits, newest first. `range` is a revision range; `paths` limits them to those files. */
export async function gitLog(
	repo: string,
	options: { range?: string; paths?: readonly string[]; limit?: number },
): Promise<LogEntry[]> {
	const args = ["log", `--max-count=${options.limit ?? 20}`, `--format=%H${FIELD}%s${FIELD}%an${FIELD}%ct${RECORD}`];
	if (options.range) args.push(options.range);
	if (options.paths && options.paths.length > 0) args.push("--", ...options.paths);
	const output = await gitOutput(repo, args).catch(() => "");
	return output
		.split(RECORD)
		.map((record) => record.trim())
		.filter(Boolean)
		.map((record) => {
			const [sha = "", subject = "", author = "", seconds = "0"] = record.split(FIELD);
			return { sha, subject, author, at: Number.parseInt(seconds, 10) * 1000 };
		});
}

export interface WorktreeEntry {
	path: string;
	head: string;
	branch?: string;
	prunable: boolean;
}

export async function listWorktrees(repo: string): Promise<WorktreeEntry[]> {
	const output = await gitOutput(repo, ["worktree", "list", "--porcelain"]).catch(() => "");
	const entries: WorktreeEntry[] = [];
	let current: WorktreeEntry | undefined;
	for (const line of output.split("\n")) {
		if (line.startsWith("worktree ")) {
			current = { path: line.slice("worktree ".length), head: "", prunable: false };
			entries.push(current);
		} else if (current && line.startsWith("HEAD ")) {
			current.head = line.slice("HEAD ".length);
		} else if (current && line.startsWith("branch ")) {
			current.branch = line.slice("branch ".length).replace(/^refs\/heads\//u, "");
		} else if (current && line.startsWith("prunable")) {
			current.prunable = true;
		}
	}
	return entries;
}
