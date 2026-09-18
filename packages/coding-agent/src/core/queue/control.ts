/**
 * Queue controls shared by `relay queue` and `relay panel` (D-54).
 *
 * Each is a locked store transition or a signal to the run working the queue, so the panel can do nothing the CLI
 * cannot, and nothing the engine does not enforce.
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import {
	BLUEPRINT_PATH,
	type Blueprint,
	detectBlueprint,
	loadBlueprintWithWarnings,
	type OmittedCommand,
	type RepoIdentity,
	renderBlueprint,
	runningSupervisorPid,
	writeBlueprint,
} from "@relay/supervisor";
import { APP_NAME } from "../../config.js";

/** How long blueprint detection may spend trying each command. */
export const DETECT_TIMEOUT_MS = 20 * 60 * 1000;

export interface PreparedBlueprint {
	blueprint: Blueprint;
	/** Where a detected blueprint was written; absent when the repository already had one. */
	written?: string;
	omitted: OmittedCommand[];
	/** Names the fields of the existing blueprint that this version passed over (D-64), for the caller to log. */
	warnings: string[];
}

/**
 * Loads the repository's blueprint, or detects one: tries each command on the base branch in a scratch worktree and
 * writes the ones that pass, uncommitted (D-09).
 */
export async function prepareBlueprint(input: {
	identity: RepoIdentity;
	queueDir: string;
	baseBranch: string;
	signal?: AbortSignal;
	log?: (line: string) => void;
}): Promise<PreparedBlueprint> {
	const existing = await loadBlueprintWithWarnings(input.identity.path);
	if (existing) {
		return { blueprint: existing.blueprint, omitted: [], warnings: existing.warnings };
	}
	input.log?.(
		`no ${BLUEPRINT_PATH} yet: detecting how to prepare and verify the repository, trying each command on ${input.baseBranch}`,
	);
	const detected = await detectBlueprint({
		repo: input.identity.path,
		baseBranch: input.baseBranch,
		scratchDir: join(input.queueDir, "worktrees"),
		timeoutMs: DETECT_TIMEOUT_MS,
		...(input.signal ? { signal: input.signal } : {}),
		...(input.log ? { log: input.log } : {}),
	});
	const text = renderBlueprint(detected.blueprint, {
		detectedOn: new Date().toISOString().slice(0, 10),
		sources: detected.sources,
		omitted: detected.omitted,
	});
	const written = await writeBlueprint(input.identity.path, text);
	return { blueprint: detected.blueprint, written, omitted: detected.omitted, warnings: [] };
}

export interface UnattendedStart {
	/** A run was already working the queue, so nothing was started. */
	alreadyRunning?: number;
	pid?: number;
	logFile: string;
}

/**
 * Starts `relay queue run` in the background for the repository at `repoPath`, logging to the queue's
 * `runs/unattended.log`. The child is detached, so it keeps working after the caller exits.
 */
export async function startUnattendedRun(input: {
	repoPath: string;
	queueDir: string;
	deadline?: number;
	spendCapUsd?: number;
	entrypoint?: string;
	execArgv?: readonly string[];
}): Promise<UnattendedStart> {
	const logDir = join(input.queueDir, "runs");
	const logFile = join(logDir, "unattended.log");
	const running = await runningSupervisorPid(input.queueDir);
	if (running) {
		return { alreadyRunning: running, logFile };
	}
	const entrypoint = input.entrypoint ?? process.argv[1];
	if (!entrypoint) {
		throw new Error(`Cannot find the ${APP_NAME} entry point to start an unattended run.`);
	}
	mkdirSync(logDir, { recursive: true });
	const forwarded = [
		...(input.deadline === undefined ? [] : ["--until", new Date(input.deadline).toISOString()]),
		...(input.spendCapUsd === undefined ? [] : ["--spend-cap", String(input.spendCapUsd)]),
	];
	const output = openSync(logFile, "a");
	try {
		const child = spawn(
			process.execPath,
			[...(input.execArgv ?? process.execArgv), entrypoint, "queue", "run", ...forwarded],
			{
				cwd: input.repoPath,
				detached: true,
				stdio: ["ignore", output, output],
				env: process.env,
			},
		);
		child.unref();
		return { ...(child.pid === undefined ? {} : { pid: child.pid }), logFile };
	} finally {
		closeSync(output);
	}
}

/**
 * Asks the run working the queue to stop, as Ctrl+C does: its running attempts go back to the queue and resume on the
 * next run (D-40). Returns the pid signalled, or undefined when no run is working the queue.
 */
export async function stopQueueRun(queueDir: string): Promise<number | undefined> {
	const pid = await runningSupervisorPid(queueDir);
	if (pid === undefined) {
		return undefined;
	}
	try {
		process.kill(pid, "SIGTERM");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			return undefined;
		}
		throw error;
	}
	return pid;
}
