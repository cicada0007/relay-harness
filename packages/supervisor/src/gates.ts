import { spawn } from "node:child_process";
import { ranNoTests } from "./failing-tests.js";

const MAX_OUTPUT_CHARS = 8000;

export interface GateRun {
	command: string;
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	output: string;
	/**
	 * E6 (D-99's amendment of 30 Oct 2026): the run failed only tests the blueprint allows to fail (`allowed_failures`),
	 * each named as the runner printed it. Such a run does not fail the change it checked (`gatePassed`).
	 */
	allowed?: string[];
}

export interface GateReport {
	passed: boolean;
	runs: GateRun[];
}

export interface CommandOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	env?: Record<string, string>;
	/** Receives output as it arrives, for progress display. */
	onOutput?: (chunk: string) => void;
}

/** Runs gates in order and stops at the first failure. */
export async function runGates(commands: string[], cwd: string, options: CommandOptions): Promise<GateReport> {
	const runs: GateRun[] = [];
	for (const command of commands) {
		const run = await runCommand(command, cwd, options);
		runs.push(run);
		if (!commandSucceeded(run)) {
			return { passed: false, runs };
		}
	}
	return { passed: true, runs };
}

/**
 * A command that ran to the end and exited 0. A test run that ran no tests (`ranNoTests`, 24 Nov 2026) did not: it
 * proves nothing, and counting it made "main is green" and "proven" out of "Ran 0 tests".
 */
export function commandSucceeded(run: Pick<GateRun, "exitCode" | "timedOut" | "output">): boolean {
	return run.exitCode === 0 && !run.timedOut && !ranNoTests(run.output ?? "");
}

/** How a command that did not succeed ended: "timed out", "ran no tests", "exited 1". */
export function runEnding(run: Pick<GateRun, "exitCode" | "timedOut" | "output">): string {
	if (run.timedOut) return "timed out";
	if (run.exitCode === 0 && ranNoTests(run.output ?? "")) return "ran no tests";
	return `exited ${run.exitCode ?? "without a code"}`;
}

/** A gate that passed: it exited 0, or it failed only tests the blueprint allows to fail (E6). */
export function gatePassed(run: GateRun): boolean {
	return commandSucceeded(run) || (run.allowed !== undefined && run.allowed.length > 0);
}

export function formatGateFailure(report: GateReport): string {
	const failed = report.runs.at(-1);
	if (!failed) {
		return "No check ran.";
	}
	const exit = runEnding(failed);
	return `Check \`${failed.command}\` ${exit}.\n\n${failed.output}`.trimEnd();
}

/** Runs a shell command in its own process group, keeping only the tail of its output. */
export function runCommand(command: string, cwd: string, options: CommandOptions): Promise<GateRun> {
	const { timeoutMs, signal, env, onOutput } = options;
	const startedAt = Date.now();
	return new Promise((resolve) => {
		const child = spawn(command, {
			cwd,
			shell: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			env: env ? { ...process.env, ...env } : process.env,
		});
		let output = "";
		let timedOut = false;
		let settled = false;
		const append = (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			output = (output + text).slice(-MAX_OUTPUT_CHARS);
			onOutput?.(text);
		};
		const kill = () => {
			if (child.pid === undefined) {
				return;
			}
			try {
				process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
			} catch {
				// The process group already exited.
			}
		};
		const finish = (exitCode: number | null, extra = "") => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", kill);
			resolve({
				command,
				exitCode,
				timedOut,
				durationMs: Date.now() - startedAt,
				output: `${output}${extra}`.slice(-MAX_OUTPUT_CHARS),
			});
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		signal?.addEventListener("abort", kill, { once: true });
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		child.on("close", (code) => finish(code));
		child.on("error", (error) => finish(null, `\n${error.message}`));
	});
}
