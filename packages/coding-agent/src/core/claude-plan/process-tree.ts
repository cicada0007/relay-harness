/**
 * Starts the Claude Code child in its own process group (POSIX) so Relay can kill the whole tree on dispose, and kills
 * it: `kill(-pgid)` on POSIX, `taskkill /T /F` on Windows. Used as the SDK's `spawnClaudeCodeProcess`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import type { SdkSpawnedProcess, SdkSpawnOptions } from "./sdk-types.js";

/** A started child plus how to kill its tree. */
export interface ClaudeProcessHandle {
	readonly pid: number | undefined;
	/** Resolves when the child has exited (immediately if it already has). */
	exited(): Promise<void>;
	readonly hasExited: boolean;
	/** Kills the child's whole process tree. Safe to call more than once and after exit. */
	killTree(signal?: NodeJS.Signals): void;
}

export type ClaudeProcessSpawner = (options: SdkSpawnOptions) => SdkSpawnedProcess;

/** Wraps any spawned process (the default spawn, a test sandbox) with tree-kill and exit tracking. */
export function trackClaudeProcess(child: SdkSpawnedProcess & { pid?: number }): ClaudeProcessHandle {
	let exited = child.exitCode !== null || (child.signalCode ?? null) !== null;
	const waiters: Array<() => void> = [];
	const onExit = () => {
		exited = true;
		for (const waiter of waiters.splice(0)) waiter();
	};
	if (!exited) child.once("exit", onExit);
	return {
		get pid() {
			return child.pid;
		},
		get hasExited() {
			return exited;
		},
		exited() {
			return exited ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve));
		},
		killTree(signal: NodeJS.Signals = "SIGKILL") {
			killProcessTree(child.pid, signal, () => {
				if (!exited) child.kill(signal);
			});
		},
	};
}

/** Kills a process tree by root pid. `fallback` runs when the group kill is unavailable or fails. */
export function killProcessTree(
	pid: number | undefined,
	signal: NodeJS.Signals = "SIGKILL",
	fallback?: () => void,
): void {
	if (pid === undefined) {
		fallback?.();
		return;
	}
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
			killer.on("error", () => fallback?.());
		} catch {
			fallback?.();
		}
		return;
	}
	try {
		// Negative pid: the process group the child leads (spawned with detached: true).
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			fallback?.();
		}
	}
}

/**
 * The default `spawnClaudeCodeProcess`: like the SDK's own spawn, but detached into a new process group on POSIX so the
 * tree can be killed as one, and never attached to Relay's terminal signals.
 */
export function spawnClaudeProcessGroup(
	options: SdkSpawnOptions,
	onStderr?: (data: string) => void,
): SdkSpawnedProcess & { pid?: number } {
	const child: ChildProcess = spawn(options.command, options.args, {
		cwd: options.cwd,
		env: options.env as NodeJS.ProcessEnv,
		stdio: ["pipe", "pipe", "pipe"],
		detached: process.platform !== "win32",
		windowsHide: true,
	});
	child.stderr?.on("data", (chunk: Buffer) => onStderr?.(chunk.toString()));
	const onAbort = () => killProcessTree(child.pid, "SIGTERM", () => child.kill("SIGTERM"));
	if (options.signal.aborted) onAbort();
	else options.signal.addEventListener("abort", onAbort, { once: true });
	child.once("exit", () => options.signal.removeEventListener("abort", onAbort));
	return child as unknown as SdkSpawnedProcess & { pid?: number };
}
