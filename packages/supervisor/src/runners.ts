/**
 * CHECKS ON YOUR OWN RUNNERS (D-69). Two more places a check can run, beside this machine and a Relay sandbox:
 *
 * - `SshCheckRunner`: a host reached with the person's own `ssh`, its config, agent and keys. Relay sends the commit's
 *   tracked files, runs `initialize`, `maintenance` and the gates there with one `ssh` call each, brings back the JUnit
 *   files and browser results with one `tar`, and removes exactly the folder it made.
 * - `CommandCheckRunner`: a command of the person's, run with `sh -c` in a clean checkout of the commit, that runs the
 *   checks its own way (Modal, a script, a remote job). Its exit code is the verdict.
 *
 * actions-runner.ts adds the third, a workflow on GitHub Actions (D-70).
 *
 * Neither is sent an environment variable from the person's environment store, a secret or a Relay credential, and
 * neither books sandbox minutes. Pass or fail comes from what ran, exactly as for the other runners: a runner that was
 * reached and whose stage failed fails the check. Only a runner that could not be used sends the check to this
 * machine, and the result says why (`check.fallback`).
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_RUNNER_WORKDIR } from "./blueprint.js";
import {
	BROWSER_RESULTS_DIR,
	type CheckFile,
	type CheckRequest,
	type CheckResult,
	type CheckRunner,
	capFiles,
	collectCheckFiles,
	discardWorktree,
	gatesNeedServices,
	junitXmlFiles,
	LocalCheckRunner,
	type RunnerKind,
	type RunnerUse,
	runInOrder,
} from "./checks.js";
import { type CommandOptions, commandSucceeded, type GateReport, type GateRun, runCommand } from "./gates.js";
import { addDetachedWorktree } from "./git.js";
import type { DockerRunner } from "./services.js";
import type { QueueCommands } from "./supervisor.js";

const execFileAsync = promisify(execFile);

/** Why a check ran on this machine instead of the runner the blueprint names (D-69). */
export const RUNNERS_NEED_TEAM = "Checks on your own runners need the Team plan.";
export const RUNNER_SERVICES = "services aren't supported on runners yet.";

/** The one gate a command runner's check shows: the command's exit code is the verdict (D-69). */
export const RUNNER_COMMAND_GATE = "runner command";

/** How much of a runner's command the report shows. It comes from the committed blueprint. */
const SHOWN_COMMAND_CHARS = 60;
/** The preflight's own `ConnectTimeout` is ten seconds; this is the backstop for the whole call. */
const PREFLIGHT_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
const CLEANUP_TIMEOUT_MS = 30_000;
const MAX_REASON_CHARS = 200;

/** Every `ssh` call after the preflight: no prompts, a dead connection noticed within a minute. */
const SSH_OPTIONS = [
	"-o",
	"BatchMode=yes",
	"-o",
	"ConnectTimeout=10",
	"-o",
	"ServerAliveInterval=15",
	"-o",
	"ServerAliveCountMax=4",
];

/** How the report names checks that ran on a host over ssh: `on devbox (ssh)`. */
export function sshWhere(host: string): string {
	return `on ${host} (ssh)`;
}

/** How the report names checks a person's command ran: `by your command (modal run ci/relay_checks.py)`. */
export function commandWhere(command: string): string {
	const shown = command.replace(/\s+/gu, " ").trim();
	return `by your command (${shown.length > SHOWN_COMMAND_CHARS ? `${shown.slice(0, SHOWN_COMMAND_CHARS)}…` : shown})`;
}

/** How the report names checks a GitHub Actions run made: `on GitHub Actions (relay-checks.yml, run #123)` (D-70). */
export function actionsWhere(workflow: string, runNumber?: number): string {
	return `on GitHub Actions (${workflow}${runNumber === undefined ? "" : `, run #${runNumber}`})`;
}

/** Whether a check's `where` names one of the person's own runners rather than this machine or a sandbox. */
export function isRunnerWhere(where: string): boolean {
	return (
		(where.startsWith("on ") && where.endsWith(" (ssh)")) ||
		where.startsWith("by your command (") ||
		where.startsWith("on GitHub Actions (")
	);
}

/**
 * A runner's `where` without what is particular to one check: an Actions run's number. A report on several tasks names
 * the runner once, as the same workflow for every task.
 */
export function runnerFamily(where: string): string {
	return where.startsWith("on GitHub Actions (") ? where.replace(/, run #\d+\)$/u, ")") : where;
}

/** The runner's place left unused: every check runs on this machine, with `reason` (D-69). */
export class RunnerNotUsed implements CheckRunner {
	constructor(
		private readonly local: CheckRunner,
		private readonly kind: RunnerKind,
		private readonly reason: string,
	) {}

	async check(request: CheckRequest): Promise<CheckResult> {
		const result = await this.local.check(request);
		return { ...result, fallback: this.reason, fallbackFrom: this.kind };
	}
}

export interface RunnerOptions {
	/** The main checkout, which holds every commit a check needs. */
	repo: string;
	/** Where clean checkouts go: the command runner's, and those of checks that fall back to this machine. */
	worktreesDir: string;
	/** Caps the whole check: the blueprint's `timeout`. Without it, each command has the check's own timeout. */
	timeoutMs?: number;
	/** Starts the blueprint's services for a check that falls back to this machine (REPO-08). Tests replace it. */
	docker?: DockerRunner;
	log?: (line: string) => void;
}

export interface SshCheckRunnerOptions extends RunnerOptions {
	/** Handed to `ssh` as the blueprint writes it: an alias from ~/.ssh/config, or user@host. */
	host: string;
	/** The folder on the host that holds Relay's checks. `~/.relay-checks` without one. */
	workdir?: string;
	/** The repository's folder under `workdir`: `<owner>-<name>`. */
	repoFolder: string;
}

/** Checks on a host over ssh (D-69). */
export class SshCheckRunner implements CheckRunner {
	private readonly local: LocalCheckRunner;

	constructor(private readonly options: SshCheckRunnerOptions) {
		this.local = localRunner(options);
	}

	async check(request: CheckRequest): Promise<CheckResult> {
		const { host, repo } = this.options;
		const { signal } = request;
		if (gatesNeedServices(request.commands)) {
			return this.fallback(request, RUNNER_SERVICES);
		}
		const startedAt = Date.now();
		const deadline = this.options.timeoutMs === undefined ? undefined : startedAt + this.options.timeoutMs;
		const reached = await runCommand(
			sshCommand(["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"], host, "true"),
			repo,
			{ timeoutMs: PREFLIGHT_TIMEOUT_MS, ...(signal ? { signal } : {}) },
		);
		if (!commandSucceeded(reached)) {
			signal?.throwIfAborted();
			return this.fallback(request, `${host} could not be reached: ${firstLine(reached)}`);
		}

		const base = (this.options.workdir ?? DEFAULT_RUNNER_WORKDIR).replace(/\/+$/u, "");
		const parent = `${base}/${safeName(this.options.repoFolder)}`;
		const dir = `${parent}/${safeName(`${request.task.id}-${request.attempt}-${request.head.slice(0, 7)}`)}`;
		const where = sshWhere(host);
		const place = `a clean copy of commit ${request.head.slice(0, 12)} on ${host} (ssh)`;
		const scratch = await mkdtemp(join(tmpdir(), "relay-ssh-check-"));
		let unusable: string | undefined;
		try {
			const tree = join(scratch, "tree.tar");
			await execFileAsync("git", ["archive", "--format=tar", "-o", tree, request.head], { cwd: repo });
			const sent = await runCommand(
				`${this.ssh(
					`mkdir -p ${remotePath(parent)} && rm -rf ${remotePath(dir)} && mkdir ${remotePath(dir)} && tar -xf - -C ${remotePath(dir)}`,
				)} < ${shellQuote(tree)}`,
				scratch,
				this.commandOptions(request, deadline, TRANSFER_TIMEOUT_MS),
			);
			if (!commandSucceeded(sent)) {
				signal?.throwIfAborted();
				unusable = `${host} could not take the commit's files: ${firstLine(sent)}`;
			} else {
				const { commands } = request;
				const workDir = commands.workingDirectory
					? `${dir}/${commands.workingDirectory.replace(/^\/+|\/+$/gu, "")}`
					: dir;
				const runHere = async (command: string): Promise<GateRun> => {
					const run = await runCommand(
						this.ssh(`cd ${remotePath(workDir)} || exit 1\n${command}`),
						scratch,
						this.commandOptions(request, deadline),
					);
					return { ...run, command };
				};
				const use = (): RunnerUse => ({ kind: "ssh", target: host, durationMs: Date.now() - startedAt });
				for (const [stage, list] of [
					["initialize", commands.initialize],
					["maintenance", commands.maintenance],
				] as const) {
					const report = await runInOrder(list, runHere);
					if (!report.passed) {
						return { where, place, failedStage: stage, report, files: [], runner: use() };
					}
				}
				const report = await runInOrder(commands.gates, runHere, commands.allowedFailures);
				const files = signal?.aborted ? [] : await this.collect(request, workDir, scratch, report);
				return { where, place, report, files: capFiles(files), runner: use() };
			}
		} finally {
			// Exactly the folder made above, never anything above it: also after a failure, a timeout or a stop.
			const removed = await runCommand(this.ssh(`rm -rf ${remotePath(dir)}`), scratch, {
				timeoutMs: CLEANUP_TIMEOUT_MS,
			});
			if (!commandSucceeded(removed)) {
				this.options.log?.(`${request.task.id} could not remove ${dir} on ${host}: ${firstLine(removed)}`);
			}
			await rm(scratch, { recursive: true, force: true });
		}
		return this.fallback(request, unusable);
	}

	/**
	 * The gates' JUnit files and browser results, fetched in one `tar` of the paths that exist (D-45, D-51). Browser
	 * results are handed to the last test gate that ran, since one fetch cannot tell which gate wrote them.
	 */
	private async collect(
		request: CheckRequest,
		workDir: string,
		scratch: string,
		report: GateReport,
	): Promise<CheckFile[]> {
		const junit = request.commands.junit ?? {};
		const paths = [
			...new Set([
				...report.runs.flatMap((run) => {
					const declared = junit[run.command];
					return declared ? [declared] : [];
				}),
				BROWSER_RESULTS_DIR,
			]),
		];
		const archive = join(scratch, "files.tar");
		const fetched = await runCommand(
			`${this.ssh(
				[
					`cd ${remotePath(workDir)} || exit 1`,
					"set --",
					`for path in ${paths.map(shellQuote).join(" ")}; do if [ -e "$path" ]; then set -- "$@" "$path"; fi; done`,
					'if [ "$#" -gt 0 ]; then exec tar -cf - -- "$@"; fi',
				].join("\n"),
			)} > ${shellQuote(archive)}`,
			scratch,
			{ timeoutMs: TRANSFER_TIMEOUT_MS, ...(request.signal ? { signal: request.signal } : {}) },
		);
		if (!commandSucceeded(fetched)) {
			this.options.log?.(
				`${request.task.id} could not bring the check's files back from ${this.options.host}: ${firstLine(fetched)}`,
			);
			return [];
		}
		if (((await stat(archive).catch(() => undefined))?.size ?? 0) === 0) {
			return [];
		}
		const unpacked = join(scratch, "files");
		await mkdir(unpacked);
		try {
			await execFileAsync("tar", ["-xf", archive, "-C", unpacked]);
		} catch (error) {
			this.options.log?.(`${request.task.id} could not unpack the check's files: ${messageOf(error)}`);
			return [];
		}
		const browserGate = browserGateOf(report, request.commands);
		const files: CheckFile[] = [];
		const seen = new Set<string>();
		for (const run of report.runs) {
			if (run.command === browserGate) {
				files.push(...(await collectCheckFiles(unpacked, run.command, junit, seen)));
				continue;
			}
			const declared = junit[run.command];
			for (const path of declared ? await junitXmlFiles(join(unpacked, declared)) : []) {
				files.push({
					command: run.command,
					kind: "junit",
					path: relative(unpacked, path),
					content: await readFile(path),
				});
			}
		}
		return files;
	}

	/** `ssh <options> <host> 'sh -c <script>'`, as one line of local shell. */
	private ssh(script: string): string {
		return sshCommand(SSH_OPTIONS, this.options.host, `sh -c ${shellQuote(script)}`);
	}

	private commandOptions(request: CheckRequest, deadline: number | undefined, limitMs?: number): CommandOptions {
		let timeoutMs = Math.min(request.timeoutMs, limitMs ?? Number.POSITIVE_INFINITY);
		if (deadline !== undefined) {
			timeoutMs = Math.max(1, Math.min(timeoutMs, deadline - Date.now()));
		}
		return { timeoutMs, ...(request.signal ? { signal: request.signal } : {}) };
	}

	private async fallback(request: CheckRequest, reason: string | undefined): Promise<CheckResult> {
		const result = await this.local.check(request);
		return { ...result, fallback: reason ?? `${this.options.host} could not be used`, fallbackFrom: "ssh" };
	}
}

export interface CommandCheckRunnerOptions extends RunnerOptions {
	/** The blueprint's command, run with `sh -c` from the root of a clean checkout. */
	command: string;
}

/** Checks a person's command runs its own way, in a clean checkout of the commit (D-69). */
export class CommandCheckRunner implements CheckRunner {
	private readonly local: LocalCheckRunner;

	constructor(private readonly options: CommandCheckRunnerOptions) {
		this.local = localRunner(options);
	}

	async check(request: CheckRequest): Promise<CheckResult> {
		const { repo, worktreesDir, command } = this.options;
		const { task, head, commands, signal } = request;
		if (gatesNeedServices(commands)) {
			const result = await this.local.check(request);
			return { ...result, fallback: RUNNER_SERVICES, fallbackFrom: "command" };
		}
		const startedAt = Date.now();
		const dir = join(worktreesDir, `${task.id}.runner`);
		const scratch = await mkdtemp(join(tmpdir(), "relay-runner-"));
		const artifacts = join(scratch, "artifacts");
		const checks = join(scratch, "checks.json");
		await mkdir(artifacts);
		await writeFile(
			checks,
			`${JSON.stringify(
				{
					initialize: commands.initialize,
					maintenance: commands.maintenance,
					gates: commands.gates,
					...(commands.workingDirectory ? { working_directory: commands.workingDirectory } : {}),
				},
				null,
				2,
			)}\n`,
		);
		await discardWorktree(repo, dir);
		try {
			await addDetachedWorktree(repo, dir, head);
			// Relay's own environment and these, never the person's environment store (D-68) or the run's extra variables.
			const run = await runCommand(command, dir, {
				timeoutMs: this.options.timeoutMs ?? request.timeoutMs,
				...(signal ? { signal } : {}),
				env: {
					RELAY_HEAD: head,
					RELAY_BASE: request.base,
					RELAY_TASK: task.id,
					RELAY_ATTEMPT: String(request.attempt),
					RELAY_ARTIFACTS: artifacts,
					RELAY_CHECKS: checks,
				},
			});
			const gate: GateRun = { ...run, command: RUNNER_COMMAND_GATE };
			const files = signal?.aborted
				? []
				: await collectCheckFiles(
						artifacts,
						RUNNER_COMMAND_GATE,
						{ [RUNNER_COMMAND_GATE]: "junit" },
						new Set(),
						"browser",
					);
			const where = commandWhere(command);
			return {
				where,
				place: `a clean checkout of commit ${head.slice(0, 12)}, run ${where}`,
				report: { passed: commandSucceeded(gate), runs: [gate] },
				files: capFiles(files),
				runner: {
					kind: "command",
					target: command.trim().split(/\s+/u)[0] ?? command,
					durationMs: Date.now() - startedAt,
				},
			};
		} finally {
			await discardWorktree(repo, dir);
			await rm(scratch, { recursive: true, force: true });
		}
	}
}

function localRunner(options: RunnerOptions): LocalCheckRunner {
	return new LocalCheckRunner({
		repo: options.repo,
		worktreesDir: options.worktreesDir,
		...(options.docker ? { docker: options.docker } : {}),
		...(options.log ? { log: options.log } : {}),
	});
}

/** The gate browser results are handed to: the last test gate that ran, or the last gate when none is a test. */
function browserGateOf(report: GateReport, commands: QueueCommands): string | undefined {
	const ran = report.runs.map((run) => run.command);
	const tests = commands.tests;
	return [...ran].reverse().find((command) => tests === undefined || tests.includes(command)) ?? ran.at(-1);
}

function sshCommand(options: readonly string[], host: string, remote: string): string {
	return ["ssh", ...options, host, remote].map(shellQuote).join(" ");
}

/** A path on the host as one word of POSIX shell, with a leading `~` left for the host's own `$HOME`. */
function remotePath(path: string): string {
	if (path === "~") return '"$HOME"';
	if (path.startsWith("~/")) return `"$HOME"/${shellQuote(path.slice(2))}`;
	return shellQuote(path);
}

function shellQuote(text: string): string {
	return /^[\w./=@:-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/** One folder name: a task id, a repository's name. Nothing in it can climb out of the folder above. */
function safeName(text: string): string {
	const name = text.replace(/[^\w.-]/gu, "-");
	return name === "." || name === ".." ? name.replaceAll(".", "-") : name;
}

/** The first line of what a failed `ssh` said: never a key or a whole environment, only its own error. */
function firstLine(run: GateRun): string {
	const line = run.output
		.split("\n")
		.map((text) => text.trim())
		.find(Boolean);
	if (line) {
		return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS)}…` : line;
	}
	return run.timedOut ? "ssh timed out" : `ssh exited ${run.exitCode ?? "without a code"}`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
