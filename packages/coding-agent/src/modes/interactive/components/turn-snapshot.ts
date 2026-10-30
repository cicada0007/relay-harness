/**
 * M04 · THE PRE-TURN SNAPSHOT `/undo files` restores (match the canvas, 30 Oct 2026). Each time a message is sent in
 * the chat, the repository's worktree is recorded as it stood, with git and nothing else:
 *
 * - the tracked files, as a commit object `git stash create` makes (the worktree is not touched, nothing is stashed);
 *   HEAD when nothing was changed;
 * - the untracked files there were, so files the turn created can be told apart;
 * - where each remote branch pointed, so a push the turn made can be listed as an effect.
 *
 * `/undo files` puts every file the turn changed back as it was in the snapshot, Bash edits included (a file is
 * compared, not a tool's report), and removes files the turn created. Effects are never reverted: a push is listed.
 * Outside a git repository there is no snapshot, and /undo says so.
 */

import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

export interface TurnSnapshot {
	/** The commit the tracked files are kept in. */
	commit: string;
	/** "snap_9f2c": what /undo shows. */
	label: string;
	/** The repository's top folder. */
	root: string;
	untracked: string[];
	/** Remote branch → the commit it pointed at. */
	remotes: Record<string, string>;
	takenAt: number;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function lines(text: string): string[] {
	return text.split("\n").filter((line) => line.length > 0);
}

function remotes(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of lines(git(root, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/remotes"]))) {
		const [name, commit] = line.split(" ");
		if (name && commit && !name.endsWith("/HEAD")) out[name] = commit;
	}
	return out;
}

/** Records the worktree at `cwd` as it is now. Undefined outside a git repository or when git fails. */
export function takeTurnSnapshot(cwd: string, now = Date.now()): TurnSnapshot | undefined {
	try {
		const root = git(cwd, ["rev-parse", "--show-toplevel"]);
		const commit = git(root, ["stash", "create"]) || git(root, ["rev-parse", "HEAD"]);
		return {
			commit,
			label: `snap_${commit.slice(0, 4)}`,
			root,
			untracked: lines(git(root, ["ls-files", "--others", "--exclude-standard"])),
			remotes: remotes(root),
			takenAt: now,
		};
	} catch {
		return undefined;
	}
}

/** The files that differ from the snapshot now: changed tracked files, and files created since. */
export function changedSince(snapshot: TurnSnapshot): { changed: string[]; created: string[] } {
	const changed = lines(git(snapshot.root, ["diff", "--name-only", snapshot.commit]));
	const before = new Set(snapshot.untracked);
	const created = lines(git(snapshot.root, ["ls-files", "--others", "--exclude-standard"])).filter(
		(path) => !before.has(path),
	);
	return { changed, created };
}

/** What the turn did that can't be undone, in the canvas's words: "pushed relay/231". */
export function effectsSince(snapshot: TurnSnapshot): string[] {
	const now = remotes(snapshot.root);
	const effects: string[] = [];
	for (const [name, commit] of Object.entries(now)) {
		if (snapshot.remotes[name] !== commit) effects.push(`pushed ${name.replace(/^[^/]+\//u, "")}`);
	}
	return effects;
}

/** Puts every changed file back as it was in the snapshot and removes the files created since. Says how many. */
export function restoreTurnSnapshot(snapshot: TurnSnapshot): number {
	const { changed, created } = changedSince(snapshot);
	for (const path of changed) {
		const inSnapshot = (() => {
			try {
				git(snapshot.root, ["cat-file", "-e", `${snapshot.commit}:${path}`]);
				return true;
			} catch {
				return false;
			}
		})();
		if (inSnapshot) git(snapshot.root, ["checkout", snapshot.commit, "--", path]);
		else if (existsSync(join(snapshot.root, path))) rmSync(join(snapshot.root, path), { force: true });
	}
	for (const path of created) rmSync(join(snapshot.root, path), { force: true });
	// `checkout <commit> -- path` also stages the file; leave the index as the worktree's own again.
	if (changed.length > 0) {
		try {
			git(snapshot.root, ["reset", "-q", "--", ...changed]);
		} catch {
			// A path git no longer knows needs no unstaging.
		}
	}
	return changed.length + created.length;
}

/** The latest snapshot per repository folder, as the chat took them. */
const latest = new Map<string, TurnSnapshot>();

export function rememberTurnSnapshot(cwd: string, snapshot: TurnSnapshot | undefined): void {
	if (snapshot) latest.set(cwd, snapshot);
}

export function latestTurnSnapshot(cwd: string): TurnSnapshot | undefined {
	return latest.get(cwd);
}

export function forgetTurnSnapshots(): void {
	latest.clear();
}
