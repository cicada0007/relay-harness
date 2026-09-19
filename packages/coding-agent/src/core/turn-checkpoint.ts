/**
 * Where a session stood at the end of its latest turn (D-18), so work a stopped process cut short resumes with what it
 * had already used, and can tell whether the worktree moved on without it.
 *
 * The checkpoint sits next to the session file as `<session>.checkpoint.json`. It is replaced after every turn by
 * writing a temporary file, flushing it to disk and renaming it over the old one, so a reader sees one whole
 * checkpoint: the latest, or the one before it.
 */

import { execFile } from "node:child_process";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { promisify } from "node:util";
import { gitWorktreeFingerprint } from "./autonomous.js";

const execFileAsync = promisify(execFile);

export interface WorktreeState {
	head: string;
	/** Digest of uncommitted changes, untracked files included. Absent when git could not read them. */
	changes?: string;
}

export interface TurnCheckpoint {
	version: 1;
	writtenAt: number;
	/** The queue attempt the session was working on, for a queue task's session. */
	attempt?: number;
	/** Turns completed so far. */
	turns: number;
	/** Model spend so far, in US dollars. */
	costUsd: number;
	/**
	 * Tokens so far, by bucket (DASH-07). Absent from a checkpoint written before they were recorded, and from every
	 * later one of an attempt that resumed from such a checkpoint. Read with `tokenBucketsOf`, which refuses a bad one.
	 */
	tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Wall clock used so far. */
	elapsedMs: number;
	/** Size of the session file when the turn ended. */
	sessionBytes: number;
	worktree?: WorktreeState;
	/** Fresh sessions the attempt has started after a stuck one (D-43). */
	handoffs?: number;
}

export function checkpointPathFor(sessionFile: string): string {
	return `${sessionFile.replace(/\.jsonl$/u, "")}.checkpoint.json`;
}

export function writeTurnCheckpoint(sessionFile: string, checkpoint: TurnCheckpoint): void {
	const path = checkpointPathFor(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;
	const descriptor = openSync(temporary, "w");
	try {
		writeSync(descriptor, `${JSON.stringify(checkpoint)}\n`);
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
	renameSync(temporary, path);
}

/** The session's checkpoint, or undefined when there is none or it cannot be read. */
export function readTurnCheckpoint(sessionFile: string): TurnCheckpoint | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(checkpointPathFor(sessionFile), "utf8"));
		return isTurnCheckpoint(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function sessionFileBytes(sessionFile: string): number {
	try {
		return statSync(sessionFile).size;
	} catch {
		return 0;
	}
}

/** HEAD and a digest of uncommitted changes, or undefined outside a git worktree. */
export async function readWorktreeState(cwd: string, signal?: AbortSignal): Promise<WorktreeState | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd, signal, timeout: 10_000 });
		const changes = await gitWorktreeFingerprint(cwd, signal);
		return { head: stdout.trim(), ...(changes ? { changes } : {}) };
	} catch {
		return undefined;
	}
}

/** One sentence on how the worktree changed after the checkpoint, or undefined when it did not or cannot tell. */
export function describeWorktreeDrift(
	saved: WorktreeState | undefined,
	current: WorktreeState | undefined,
): string | undefined {
	if (!saved || !current) {
		return undefined;
	}
	if (saved.head !== current.head) {
		return `HEAD moved from ${saved.head.slice(0, 12)} to ${current.head.slice(0, 12)} after the last completed turn.`;
	}
	if (saved.changes !== undefined && current.changes !== undefined && saved.changes !== current.changes) {
		return "Files in the worktree changed after the last completed turn, probably from a tool that was still running.";
	}
	return undefined;
}

function isTurnCheckpoint(value: unknown): value is TurnCheckpoint {
	if (!value || typeof value !== "object") {
		return false;
	}
	const candidate = value as Partial<TurnCheckpoint>;
	return (
		candidate.version === 1 &&
		typeof candidate.turns === "number" &&
		typeof candidate.costUsd === "number" &&
		typeof candidate.elapsedMs === "number"
	);
}
