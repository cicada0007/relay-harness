/**
 * Read-only git calls the panel makes on a repository: a diff, a log, one commit, the worktrees. It never writes to a
 * repository.
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 8 * 1024 * 1024;
const NEWLINE = 0x0a;

function gitEnv(): NodeJS.ProcessEnv {
	return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

export async function gitOutput(repo: string, args: readonly string[]): Promise<string> {
	const { stdout } = await run("git", ["-C", repo, ...args], {
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER,
		env: gitEnv(),
	});
	return stdout;
}

/** Whether a git command exits 0: `merge-base --is-ancestor` answers this way. Any failure is a no. */
export async function gitSucceeds(repo: string, args: readonly string[]): Promise<boolean> {
	try {
		await run("git", ["-C", repo, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: gitEnv() });
		return true;
	} catch {
		return false;
	}
}

/**
 * A git command's output, read up to `maxBytes` and no further (DASH-09): a commit that rewrote a lockfile is megabytes
 * of patch, and a page shows the start of it. Past the cap, git is stopped rather than read to the end, and the text is
 * cut after its last whole line.
 */
export function gitCapped(
	repo: string,
	args: readonly string[],
	maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", ["-C", repo, ...args], { env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		let size = 0;
		let truncated = false;
		let stderr = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), GIT_TIMEOUT_MS);
		child.stdout.on("data", (chunk: Buffer) => {
			if (truncated) return;
			const room = maxBytes - size;
			if (chunk.length > room) {
				chunks.push(chunk.subarray(0, room));
				size = maxBytes;
				truncated = true;
				child.kill();
				return;
			}
			chunks.push(chunk);
			size += chunk.length;
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 4096) stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (!truncated && code !== 0) {
				reject(new Error(stderr.trim() || `git ${args[0] ?? ""} did not finish.`));
				return;
			}
			let bytes = Buffer.concat(chunks);
			if (truncated) {
				// Whole lines only: a newline never falls inside a UTF-8 character.
				const end = bytes.lastIndexOf(NEWLINE);
				if (end >= 0) bytes = bytes.subarray(0, end + 1);
			}
			resolve({ text: bytes.toString("utf8"), truncated });
		});
	});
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
