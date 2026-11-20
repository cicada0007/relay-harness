/**
 * Is this folder ready for a task? Checked before a task starts (1 Nov 2026, the developer-grade round).
 *
 * Starting a task in a repository with no commits ended on git's own words: "I couldn't start it: Command failed: git
 * rev-parse --abbrev-ref HEAD fatal: ambiguous argument 'HEAD' …" (founder screenshots 1 and 4). A task works from the
 * last commit on a branch, in a clean copy, so each of these is found first and said in one sentence, with a one-key
 * fix where the fix is safe and is exactly what the person would type. Nothing is ever changed without that key.
 *
 * - not a git repository: blocks; `g` runs `git init` here.
 * - no commits yet: blocks; `c` commits what is here as the first commit (git add -A respects .gitignore).
 * - detached HEAD: blocks; no key (which branch is the person's call).
 * - uncommitted changes: asks; `c` commits them first, Enter starts from the last commit without them. Relay's own
 *   files in `.relay/` (its blueprint, its .gitignore, the rules first run writes) are not the person's changes and
 *   are not counted (20 Nov 2026: after the first task, every task asked about "2 uncommitted changes" that were
 *   `.relay/.gitignore` and `.relay/blueprint.yaml`).
 * - no remote: a note only; the work stays on this machine and no pull request is opened.
 */

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { isHomeFolder } from "../utils/git.js";

const execFileAsync = promisify(execFile);

export type RepoIssue =
	| { kind: "home" }
	| { kind: "not-git" }
	| { kind: "no-commits" }
	| { kind: "detached" }
	| { kind: "dirty"; files: number }
	| { kind: "no-remote" };

export interface RepoPreflight {
	/** The first thing that stops (or questions) a start, if any. */
	issue?: RepoIssue;
	/** Worth saying, never stops a start. */
	notes: RepoIssue[];
}

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

export const runGit: GitRunner = async (cwd, args) => {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		maxBuffer: 16 * 1024 * 1024,
		timeout: 30_000,
	});
	return stdout;
};

async function succeeds(git: GitRunner, cwd: string, args: string[]): Promise<string | undefined> {
	try {
		return await git(cwd, args);
	} catch {
		return undefined;
	}
}

export async function preflightRepo(
	cwd: string,
	git: GitRunner = runGit,
	home: string = homedir(),
): Promise<RepoPreflight> {
	// The home folder is never a project (`isHomeFolder`, the one rule the status line and T01 use too): no `git init`
	// offered there, even when ~ itself has a .git.
	if (isHomeFolder(cwd, home)) return { issue: { kind: "home" }, notes: [] };
	const inside = await succeeds(git, cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (inside?.trim() !== "true") return { issue: { kind: "not-git" }, notes: [] };
	if ((await succeeds(git, cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])) === undefined) {
		return { issue: { kind: "no-commits" }, notes: [] };
	}
	const notes: RepoIssue[] = [];
	const remotes = (await succeeds(git, cwd, ["remote"]))?.trim() ?? "";
	if (remotes === "") notes.push({ kind: "no-remote" });
	if ((await succeeds(git, cwd, ["symbolic-ref", "--quiet", "HEAD"])) === undefined) {
		return { issue: { kind: "detached" }, notes };
	}
	const status = (await succeeds(git, cwd, ["status", "--porcelain", "--untracked-files=normal"])) ?? "";
	const files = status.split("\n").filter((line) => line.trim() !== "" && !isRelayOwnPath(statusPath(line))).length;
	if (files > 0) return { issue: { kind: "dirty", files }, notes };
	return { notes };
}

/** The path a `git status --porcelain` line is about (the new one of a rename), without git's quotes. */
export function statusPath(line: string): string {
	const rest = line.slice(3);
	const path = rest.includes(" -> ") ? rest.slice(rest.lastIndexOf(" -> ") + 4) : rest;
	return path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}

/** Whether a repository path is in Relay's own `.relay/` folder (or is the folder, as untracked). */
export function isRelayOwnPath(path: string): boolean {
	return path === ".relay" || path === ".relay/" || path.startsWith(".relay/");
}

export interface RepoIssueWords {
	/** One sentence: what is wrong and why it matters to the task. */
	sentence: string;
	/** The one safe key that fixes it, and what that key does. */
	key?: { key: string; does: string };
	/** Enter starts anyway (the issue only asks). */
	startAnyway?: boolean;
}

export function repoIssueWords(issue: RepoIssue): RepoIssueWords {
	switch (issue.kind) {
		case "home":
			return {
				sentence:
					"This is your home folder, not a project. Open the repository you want changed (cd into it, or git clone it) and start the task there.",
			};
		case "not-git":
			return {
				sentence:
					"This folder isn't a git repository. Relay works on a git repository so every change can be checked and undone.",
				key: { key: "g", does: "run git init here" },
			};
		case "no-commits":
			return {
				sentence: "This repo has no commits yet. Relay works from your last commit.",
				key: { key: "c", does: "make a first commit of what's here" },
			};
		case "detached":
			return {
				sentence:
					"This repo is on a detached HEAD, so there is no branch to start from. Switch to a branch (git switch main), then start again.",
			};
		case "dirty":
			return {
				sentence: `You have ${issue.files} uncommitted change${issue.files === 1 ? "" : "s"}. Relay starts from your last commit, so ${issue.files === 1 ? "it isn't" : "they aren't"} part of this task.`,
				key: { key: "c", does: "commit them first" },
				startAnyway: true,
			};
		case "no-remote":
			return {
				sentence: "This repo has no remote, so the work stays on this machine and no pull request is opened.",
			};
	}
}

/** The fix behind the issue's key. Throws with git's message when git refuses (shown as one line by the caller). */
export async function fixRepoIssue(cwd: string, issue: RepoIssue, git: GitRunner = runGit): Promise<void> {
	switch (issue.kind) {
		case "not-git":
			await git(cwd, ["init", "-q"]);
			return;
		case "no-commits":
			await git(cwd, ["add", "-A"]);
			await git(cwd, ["commit", "-q", "--allow-empty", "-m", "First commit"]);
			return;
		case "dirty":
			await git(cwd, ["add", "-A"]);
			await git(cwd, ["commit", "-q", "-m", "Work in progress, before a Relay task"]);
			return;
		default:
			throw new Error("Relay cannot fix this one with a key");
	}
}

/** git's refusal as one line: its first `fatal:`/`error:` line, without the command echo. */
export function gitFailureLine(error: unknown): string {
	const text =
		error instanceof Error ? `${(error as { stderr?: string }).stderr ?? ""}\n${error.message}` : String(error);
	const line =
		text
			.split("\n")
			.map((each) => each.trim())
			.find((each) => /^(fatal|error):/u.test(each)) ?? text.split("\n").find((each) => each.trim() !== "");
	return (line ?? "git failed").replace(/^(fatal|error):\s*/u, "");
}
