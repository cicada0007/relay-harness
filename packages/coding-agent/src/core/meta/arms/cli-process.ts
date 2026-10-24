/**
 * A harness CLI on this machine (D-98): the person's own `claude` or `codex`, started in an arm's worktree, read line by
 * line as it prints, and stopped, with everything it started, when the arm must stop. Relay never ships either; it
 * finds the person's install on their PATH.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** How long a harness has to stop after it is asked, before it is killed. */
const STOP_GRACE_MS = 5_000;
const MAX_STDERR_CHARS = 8_000;

/** Where `name` is on the PATH of `env`, or undefined when it is not installed. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (isAbsolute(name)) return executable(name) ? name : undefined;
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (executable(candidate)) return candidate;
	}
	return undefined;
}

function executable(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export interface CliRun {
	/** Settles when the process has exited and its output has been read. */
	readonly done: Promise<CliExit>;
	/** Asks the process and everything it started to stop, then kills them. Safe to call twice. */
	stop(): void;
}

export interface CliExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	/** The tail of what it wrote to stderr. */
	stderr: string;
	/** Why it could not be started, when it could not. */
	error?: string;
}

export interface StartCliInput {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** Receives each line of stdout as it comes. */
	onLine: (line: string) => void;
	/**
	 * Added 25 Oct 2026 (round 3). Written to its standard input, which is then closed: a declared harness that reads
	 * its prompt there (`declared.ts`). Without it, its standard input is closed from the start.
	 */
	stdin?: string;
}

/** Starts the CLI in a process group of its own, so a stop reaches its children too. */
export function startCli(input: StartCliInput): CliRun {
	const options = { cwd: input.cwd, env: input.env, detached: process.platform !== "win32" };
	const child =
		input.stdin === undefined
			? spawn(input.command, input.args, { ...options, stdio: ["ignore", "pipe", "pipe"] })
			: spawn(input.command, input.args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
	if (input.stdin !== undefined && child.stdin) {
		// A harness that stops reading early (or never starts) must not fail the run.
		child.stdin.on("error", () => undefined);
		child.stdin.end(input.stdin);
	}
	let stderr = "";
	let pending = "";
	let stopping: NodeJS.Timeout | undefined;
	let exited = false;
	const signalGroup = (signal: NodeJS.Signals) => {
		if (child.pid === undefined) return;
		try {
			process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
		} catch {
			// Already gone.
		}
	};
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		pending += chunk;
		let newline = pending.indexOf("\n");
		while (newline >= 0) {
			input.onLine(pending.slice(0, newline));
			pending = pending.slice(newline + 1);
			newline = pending.indexOf("\n");
		}
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
	});
	const done = new Promise<CliExit>((resolve) => {
		child.on("error", (error) => {
			exited = true;
			resolve({ code: null, signal: null, stderr, error: error.message });
		});
		child.on("close", (code, signal) => {
			exited = true;
			if (stopping) clearTimeout(stopping);
			if (pending) input.onLine(pending);
			pending = "";
			// A harness's own children may outlive it; the arm's copy is not theirs to keep working in.
			signalGroup("SIGKILL");
			resolve({ code, signal, stderr });
		});
	});
	return {
		done,
		stop: () => {
			if (exited || stopping) return;
			signalGroup("SIGTERM");
			stopping = setTimeout(() => signalGroup("SIGKILL"), STOP_GRACE_MS);
			stopping.unref?.();
		},
	};
}

/** Runs a short command of the CLI (its version, its login) and returns its output and exit code. */
export function runCliOnce(
	command: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 30_000);
		timer.unref?.();
		child.stdout.on("data", (chunk: Buffer) => {
			stdout = (stdout + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({ code: null, stdout, stderr, error: error.message });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}
