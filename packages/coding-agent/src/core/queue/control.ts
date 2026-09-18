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
 *
 * With `attachedTo`, the run is still started this way but lives only as long as that process (Free, D-64): it is
 * passed `--attached-to <pid>` and stops once the process is gone (`stopWhenAsked`). It is detached all the same, on
 * purpose: in the panel's own process group, the Ctrl+C that stops the panel would reach the run as well, and the
 * panel's SIGTERM after it would count as the second signal, which forces the run out without handing its attempts
 * back to the queue.
 */
export async function startUnattendedRun(input: {
	repoPath: string;
	queueDir: string;
	deadline?: number;
	spendCapUsd?: number;
	/** The pid of the process the run is attached to: it stops when that process is gone. */
	attachedTo?: number;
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
		...(input.attachedTo === undefined ? [] : ["--attached-to", String(input.attachedTo)]),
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

/** How often an attached run looks for its panel: a panel that died without shutting down is noticed this soon. */
export const ATTACHED_WATCH_MS = 2_000;

export interface RunStop {
	/** Aborted once the run has been asked to stop. The run hands its running attempts back to the queue. */
	readonly signal: AbortSignal;
	/** Stops listening: the run is over. */
	dispose(): void;
}

/**
 * HOW A RUN WORKING IN THIS PROCESS IS ASKED TO STOP.
 *
 * The first Ctrl+C or SIGTERM — `relay queue stop`, the panel's Stop, the panel shutting down — stops it gently: the
 * run aborts and its running attempts go back to the queue, to resume on the next run (D-40). A second signal forces
 * the exit.
 *
 * ── A RUN ATTACHED TO THE PANEL (Free, D-64) ──
 *
 * With `attachedTo`, the run also stops gently once that process is gone, however it went. The panel stops its runs
 * itself when it shuts down on Ctrl+C, SIGTERM or the terminal closing; this watch is what holds when it cannot — a
 * SIGKILL, a crash. It is a gentle stop, not a signal, so it never counts towards the second signal that forces the
 * exit.
 */
export function stopWhenAsked(options: {
	log: (line: string) => void;
	attachedTo?: number;
	watchMs?: number;
}): RunStop {
	const controller = new AbortController();
	let signals = 0;
	const onSignal = () => {
		signals++;
		if (signals === 1) {
			options.log("stopping: running attempts go back to the queue (signal again to force)");
			controller.abort();
			return;
		}
		process.exit(130);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	const { attachedTo } = options;
	const stopWatching =
		attachedTo === undefined
			? undefined
			: watchAttachedProcess(
					attachedTo,
					() => {
						if (controller.signal.aborted) return;
						options.log(
							`the panel this run is attached to (pid ${attachedTo}) has closed: stopping, and running attempts go back to the queue`,
						);
						controller.abort();
					},
					options.watchMs,
				);
	return {
		signal: controller.signal,
		dispose() {
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
			stopWatching?.();
		},
	};
}

/** Calls `onGone` once, when the process `pid` is gone. Returns a function that stops watching. */
export function watchAttachedProcess(pid: number, onGone: () => void, intervalMs = ATTACHED_WATCH_MS): () => void {
	const timer = setInterval(() => {
		if (attachedProcessAlive(pid)) return;
		clearInterval(timer);
		onGone();
	}, intervalMs);
	// The run's own work keeps it alive; the watch must not keep a finished run from exiting.
	timer.unref();
	return () => clearInterval(timer);
}

/**
 * Whether the process this run is attached to is still there: the panel, which started it.
 *
 * ── IT MUST BE THE PARENT, SO A REUSED PID IS NOT THE PANEL ──
 *
 * The panel spawns its runs itself, so it is their parent, and only a parent counts. When a process dies, the system
 * hands its children to init (or a subreaper) at once, so `process.ppid` stops naming the panel the moment it is gone:
 * before its pid could be given to anything else, and even while it lingers unreaped, when `kill(pid, 0)` would still
 * succeed. A pid that is not this run's parent is never taken for the panel, so `--attached-to` cannot tie a run to
 * some other long-lived process either.
 *
 * `kill(pid, 0)` is kept for Windows, which does not reparent: there the parent pid never changes, and a run notices
 * its panel is gone only by the pid disappearing.
 */
export function attachedProcessAlive(pid: number): boolean {
	if (process.ppid !== pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: alive, and another user's. Only ESRCH says it is gone.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * THE RUNS THE PANEL HOLDS OPEN (Free, D-64).
 *
 * On Free, work runs only while something the person has open is running it. A run started from the panel is attached
 * to the panel's process, and the panel keeps here the run it started for each queue. When it shuts down it stops
 * them as `relay queue stop` does, so each running attempt goes back to the queue. A panel that could not shut down —
 * SIGKILL, a crash — is covered by the run, which watches the panel's pid (`stopWhenAsked`).
 */
export class AttachedRuns {
	/** Queue folder to the pid of the run this panel started there. */
	private readonly runs = new Map<string, number>();

	/** @param holder The process the runs are attached to: the panel's own. */
	constructor(readonly holder: number = process.pid) {}

	add(queueDir: string, pid: number): void {
		this.runs.set(queueDir, pid);
	}

	/** Whether `pid`, working the queue in `queueDir`, is a run this panel started attached to itself. */
	holds(queueDir: string, pid: number): boolean {
		return this.runs.get(queueDir) === pid;
	}

	/**
	 * Stops every attached run still working its queue. Returns the pids signalled; never rejects.
	 *
	 * A run that has not taken its queue's lock yet — started a moment before the panel closed — is not signalled: its
	 * pid is not yet the lock's, and a signal before it listens would end it without a word. It stops itself instead, as
	 * it would after a SIGKILL: it refuses to start once its panel is gone, and its watch stops it if the panel goes
	 * after that.
	 */
	async stopAll(): Promise<number[]> {
		const stopped: number[] = [];
		for (const [queueDir, pid] of [...this.runs]) {
			this.runs.delete(queueDir);
			// Only the run this panel started: one begun since, from a terminal, belongs to whoever began it.
			if ((await runningSupervisorPid(queueDir)) !== pid) continue;
			const signalled = await stopQueueRun(queueDir).catch(() => undefined);
			if (signalled !== undefined) stopped.push(signalled);
		}
		return stopped;
	}
}
