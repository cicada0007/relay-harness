/**
 * A queue task's E2B sandbox (D-89). One per attempt: it starts from the repository's template (the commit's tracked
 * files with `initialize` done and Relay's Python runtime installed), is brought to the task's worktree as it is here,
 * runs `maintenance`, and then runs the session's kernels (the agent's Python, its `bash()` commands, its file edits,
 * its MCP servers and its subagents' kernels) and its gates. Model calls never leave this process: the kernel asks the
 * host for them over its protocol, as it does on this machine. The sandbox gets no provider key, no token and none of
 * the person's environment variables.
 *
 * The work comes back as files in the task's worktree here, after every cell (`task-sync.ts`), so the supervisor
 * commits it and opens the pull request exactly as it does without a sandbox. `close` brings it back once more, kills
 * the sandbox and says how long it ran and what that cost.
 *
 * Amended in round 3 on 25 Oct 2026 (D-98): a meta-harness arm's sandbox can start from the repository's runnable
 * snapshot (D-100) instead of the queue's own template (`fromSnapshot`). Such a sandbox is first asked whether it has
 * Relay's Python runtime, which every arm in E2B runs on; one that does not, or that E2B cannot start, is a
 * `SnapshotUnusableError`, so the caller starts the queue's own template instead.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";
import { GENERATED_PATHSPECS, type QueueCommands } from "@relay/supervisor";
import type { AutonomousGateRun, AutonomousGateRunner } from "../autonomous.js";
import type { KernelPythonSkill } from "../kernel/bootstrap.js";
import type { KernelChildProcess, KernelLauncher } from "../kernel/shared.js";
import type { TemplateRef } from "./broker.js";
import {
	bringToTree,
	describeRun,
	SANDBOX_KERNEL_DIR,
	SANDBOX_KERNEL_PYTHON,
	SANDBOX_REPO_DIR,
	SANDBOX_SETUP,
	shellQuote,
} from "./check-runner.js";
import type { TaskLease } from "./e2b-control.js";
import { EnvdClient, type EnvdProcess, type FetchLike, type SandboxCommandRun, SandboxError } from "./envd.js";
import { applySyncListing, parseSyncListing, SYNC_SCRIPT } from "./task-sync.js";

const execFileAsync = promisify(execFile);

/** Where the session's tools run instead of this machine (D-89). What `AgentSession` needs of a task's sandbox. */
export interface TaskSandbox {
	/** Starts the session's kernels there. */
	readonly kernel: KernelLauncher;
	/** The task's folder there, which the system prompt names as the working directory. */
	readonly workspaceDir: string;
	/** Brings what changed there back to the worktree here. Never throws. */
	syncWorkspace(): Promise<void>;
	/** Runs one gate command there, then brings back what it changed. */
	readonly runGate: AutonomousGateRunner;
}

/** A task's sandbox as the queue's task runner holds it. */
export interface QueueTaskSandbox extends TaskSandbox {
	readonly id: string;
	/**
	 * Brings the work back once more and kills the sandbox. `synced` is false when the last bring-back failed, so the
	 * worktree may not hold all of the work; the attempt must not be verified on it.
	 */
	close(): Promise<{ seconds: number; usd: number; synced: boolean; failure?: string }>;
}

const STATE_DIR = "/home/user/.relay-task";
const SKILLS_DIR = `${SANDBOX_KERNEL_DIR}/skills`;
const SETUP_TIMEOUT_MS = 5 * 60_000;
const SYNC_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_GATE_TIMEOUT_MS = 20 * 60_000;
const MAX_SYNC_LISTING_CHARS = 8 * 1024 * 1024;
const MAX_GIT_BYTES = 512 * 1024 * 1024;

/**
 * What of Relay's kernel environment goes to the sandbox: the RLM depth, the shell and its prefix, and the session
 * folders, which are moved to folders of the sandbox's own. Everything else, the websearch key and Relay's folder on
 * this machine among it, stays here.
 */
const KERNEL_ENV_NAMES = new Set(["RLM_DEPTH", "RLM_MAX_DEPTH", "RELAY_BASH_COMMAND_PREFIX"]);
const KERNEL_DIR_NAMES = ["RLM_SESSION_DIR", "RLM_HARNESS_STATE_DIR", "RLM_GLOBAL_HARNESS_STATE_DIR"] as const;
/** The harness store a session writes in its own folder, brought back so the host's reviews read it (D-89). */
const HARNESS_STATE_FILE = "harness_state.json";

export interface OpenTaskSandboxInput {
	/** The main checkout, which holds every commit. */
	repo: string;
	/** The task's worktree here. */
	worktree: string;
	taskId: string;
	commands: QueueCommands;
	/** Makes the template for the worktree's commit. */
	template: (head: string) => Promise<TemplateRef>;
	/** Makes the attempt's sandbox from a template. */
	start: (template: TemplateRef) => Promise<TaskLease>;
	signal?: AbortSignal;
	fetch?: FetchLike;
	log?: (line: string) => void;
	/**
	 * Added in round 3 (D-98): the template is the repository's runnable snapshot (D-100), not the queue's own. A start
	 * that fails, or a sandbox without Relay's Python runtime, is then a `SnapshotUnusableError`.
	 */
	fromSnapshot?: boolean;
}

/** The repository's runnable snapshot cannot be started from: the caller starts the queue's own template instead. */
export class SnapshotUnusableError extends SandboxError {}

export class E2BTaskSandbox implements QueueTaskSandbox {
	readonly workspaceDir = SANDBOX_REPO_DIR;
	readonly kernel: KernelLauncher;
	readonly runGate: AutonomousGateRunner;
	private readonly written = new Map<string, string>();
	/** Host folders the kernel's session folders stand for, by their folder in the sandbox. */
	private readonly mirrors = new Map<string, string>();
	private readonly extrasWritten = new Map<string, string>();
	private syncing: Promise<boolean> = Promise.resolve(true);
	private lastSyncFailure: string | undefined;
	private skillsSent: string | undefined;
	private closed = false;

	private constructor(
		private readonly lease: TaskLease,
		private readonly envd: EnvdClient,
		private readonly input: OpenTaskSandboxInput,
	) {
		this.kernel = { python: SANDBOX_KERNEL_PYTHON, launch: (spec) => this.launchKernel(spec) };
		this.runGate = (command, options) => this.gate(command, options);
	}

	get id(): string {
		return this.lease.id;
	}

	/** Starts the attempt's sandbox and brings it to the worktree as it is here. Kills it again if that fails. */
	static async open(input: OpenTaskSandboxInput): Promise<E2BTaskSandbox> {
		const head = (await git(input.worktree, ["rev-parse", "HEAD"])).toString("utf8").trim();
		const template = await input.template(head);
		let lease: TaskLease;
		try {
			lease = await input.start(template);
		} catch (error) {
			input.signal?.throwIfAborted();
			if (input.fromSnapshot) {
				throw new SnapshotUnusableError(`E2B could not start a sandbox from it: ${messageOf(error)}`);
			}
			throw error;
		}
		const sandbox = new E2BTaskSandbox(lease, new EnvdClient(lease.connection, input.fetch), input);
		try {
			if (input.fromSnapshot) await sandbox.hasRuntime();
			await sandbox.prepare(template);
		} catch (error) {
			await lease.finish().catch(() => undefined);
			throw error;
		}
		return sandbox;
	}

	/** A sandbox from a snapshot must have Relay's Python runtime: an arm's kernel and its model proxy run on it. */
	private async hasRuntime(): Promise<void> {
		const { signal } = this.input;
		const run = await this.envd.run(`test -x ${shellQuote(SANDBOX_KERNEL_PYTHON)}`, {
			cwd: "/home/user",
			timeoutMs: SETUP_TIMEOUT_MS,
			...(signal ? { signal } : {}),
		});
		if (run.exitCode !== 0) {
			throw new SnapshotUnusableError(
				"it has no Relay Python runtime, which an arm in E2B runs on (it was made while the runtime could not be read)",
			);
		}
	}

	private async prepare(template: TemplateRef): Promise<void> {
		const { envd, input } = this;
		const { signal } = input;
		const options = { timeoutMs: SETUP_TIMEOUT_MS, ...(signal ? { signal } : {}) };
		const setUp = await envd.run(SANDBOX_SETUP, { cwd: "/home/user", ...options });
		if (setUp.exitCode !== 0) {
			input.log?.(`${input.taskId} preparing its sandbox for browsers failed: ${describeRun(setUp)}`);
		}
		// The worktree as it is, uncommitted work included, as one tree: an attempt that resumes carries on from it.
		await bringToTree(envd, input.repo, template, await worktreeTree(input.worktree), signal, input.log);
		const baseline = await envd.run(
			[
				"git add -A",
				'git -c user.name=relay -c user.email=relay@localhost commit -q --allow-empty -m "relay: where this attempt started"',
				`mkdir -p ${STATE_DIR}`,
				`git rev-parse HEAD > ${STATE_DIR}/baseline`,
				`printf '[]' > ${STATE_DIR}/extras.json`,
			].join(" && "),
			{ cwd: SANDBOX_REPO_DIR, ...options },
		);
		if (baseline.exitCode !== 0) {
			throw new SandboxError(`setting up the task's folder in the sandbox failed: ${describeRun(baseline)}`);
		}
		await envd.upload(`${STATE_DIR}/sync.py`, new TextEncoder().encode(SYNC_SCRIPT), signal);
		const workDir = this.sandboxPath(
			input.commands.workingDirectory ? join(input.worktree, input.commands.workingDirectory) : input.worktree,
		);
		for (const command of input.commands.maintenance) {
			const run = await envd.run(command, { cwd: workDir, ...options });
			if (run.exitCode !== 0) {
				throw new SandboxError(`\`${command}\` failed in the task's sandbox: ${describeRun(run)}`);
			}
		}
	}

	/** Where a path in the worktree here is in the sandbox. A path outside it maps to the task's folder there. */
	sandboxPath(local: string): string {
		const inside = relative(this.input.worktree, local);
		if (!inside) return SANDBOX_REPO_DIR;
		if (inside.startsWith("..") || inside.startsWith(sep)) return SANDBOX_REPO_DIR;
		return `${SANDBOX_REPO_DIR}/${inside.split(sep).join("/")}`;
	}

	syncWorkspace(): Promise<void> {
		return this.sync().then(() => undefined);
	}

	/** Runs one command there, in the task's folder unless told otherwise (D-98: an arm's harness install). */
	runCommand(
		command: string,
		options: { cwd?: string; timeoutMs: number; signal?: AbortSignal; outputLimit?: number },
	): Promise<SandboxCommandRun> {
		return this.envd.run(command, {
			cwd: options.cwd ?? SANDBOX_REPO_DIR,
			timeoutMs: options.timeoutMs,
			...(options.signal ? { signal: options.signal } : {}),
			...(options.outputLimit ? { outputLimit: options.outputLimit } : {}),
		});
	}

	/** Writes a file there (D-98: the model proxy and its settings). */
	upload(path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
		return this.envd.upload(path, content, signal);
	}

	/**
	 * Starts a long-lived process there with its stdin open, streaming its output here (D-98: a harness under the model
	 * proxy, whose calls come back over this stream).
	 */
	startProcess(
		command: string,
		args: string[],
		options: { cwd?: string; envs?: Record<string, string>; signal?: AbortSignal },
		handlers: { onStdout: (chunk: Buffer) => void; onStderr: (chunk: Buffer) => void },
	): Promise<EnvdProcess> {
		return this.envd.start(command, args, { ...options, cwd: options.cwd ?? SANDBOX_REPO_DIR }, handlers);
	}

	/** One bring-back at a time: cells of a parent and its subagents can end together. */
	private sync(): Promise<boolean> {
		this.syncing = this.syncing.then(() => this.syncOnce());
		return this.syncing;
	}

	private async syncOnce(): Promise<boolean> {
		if (this.closed) return true;
		try {
			const listed = await this.envd.run(
				`${SANDBOX_KERNEL_PYTHON} ${STATE_DIR}/sync.py ${SANDBOX_REPO_DIR} ${STATE_DIR} ${STATE_DIR}/extras.json`,
				{ cwd: "/home/user", timeoutMs: SYNC_TIMEOUT_MS, outputLimit: MAX_SYNC_LISTING_CHARS },
			);
			if (listed.exitCode !== 0) {
				throw new SandboxError(`listing the sandbox's changes failed: ${describeRun(listed)}`);
			}
			const listing = parseSyncListing(listed.output);
			const notes = await applySyncListing(this.input.worktree, listing, this.written, (path) =>
				this.envd.download(`${SANDBOX_REPO_DIR}/${path}`),
			);
			for (const note of notes) {
				this.input.log?.(`${this.input.taskId} ${note}`);
			}
			for (const extra of listing.extras) {
				const local = this.mirrors.get(dirname(extra.path));
				if (!local || this.extrasWritten.get(extra.path) === extra.sha) continue;
				await mkdir(local, { recursive: true });
				await writeFile(join(local, HARNESS_STATE_FILE), await this.envd.download(extra.path));
				this.extrasWritten.set(extra.path, extra.sha);
			}
			this.lastSyncFailure = undefined;
			return true;
		} catch (error) {
			this.lastSyncFailure = messageOf(error);
			this.input.log?.(
				`${this.input.taskId} could not bring its sandbox's changes back yet: ${this.lastSyncFailure}`,
			);
			return false;
		}
	}

	private async gate(
		command: string,
		options: { cwd: string; timeoutMs?: number; maxOutputChars: number; signal?: AbortSignal },
	): Promise<AutonomousGateRun> {
		try {
			const run = await this.envd.run(command, {
				cwd: this.sandboxPath(options.cwd),
				timeoutMs: options.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
				outputLimit: options.maxOutputChars,
				...(options.signal ? { signal: options.signal } : {}),
			});
			return {
				status: run.exitCode,
				signal: null,
				stdout: run.output,
				stderr: "",
				timedOut: run.timedOut,
				outputTruncated: false,
			};
		} catch (error) {
			options.signal?.throwIfAborted();
			return {
				status: null,
				signal: null,
				stdout: "",
				stderr: "",
				error: error instanceof Error ? error : new Error(String(error)),
				outputTruncated: false,
			};
		} finally {
			// A gate may write files (snapshots, generated code): the worktree here follows.
			await this.sync();
		}
	}

	private launchKernel(spec: Parameters<KernelLauncher["launch"]>[0]): KernelChildProcess {
		const env: Record<string, string> = {
			RELAY_BASH_SHELL: "/bin/bash",
			PYTHONPATH: SKILLS_DIR,
			PYTHONUNBUFFERED: "1",
		};
		for (const [name, value] of Object.entries(spec.env)) {
			if (KERNEL_ENV_NAMES.has(name)) env[name] = value;
		}
		const folders: string[] = [];
		for (const name of KERNEL_DIR_NAMES) {
			const local = spec.env[name];
			if (!local) continue;
			const there = `${STATE_DIR}/${name.toLowerCase()}-${createHash("sha256").update(local).digest("hex").slice(0, 12)}`;
			env[name] = there;
			folders.push(there);
			if (name === "RLM_HARNESS_STATE_DIR") this.mirrors.set(there, local);
		}
		const cwd = spec.cwd ? this.sandboxPath(spec.cwd) : SANDBOX_REPO_DIR;
		return new RemoteKernelProcess(async (handlers) => {
			await this.sendSkills(spec.pythonSkills);
			const extras = [...this.mirrors.keys()].map((dir) => `${dir}/${HARNESS_STATE_FILE}`);
			await this.envd.upload(`${STATE_DIR}/extras.json`, new TextEncoder().encode(JSON.stringify(extras)));
			const made = await this.envd.run(`mkdir -p ${folders.map(shellQuote).join(" ")} ${SKILLS_DIR}`, {
				cwd: "/home/user",
				timeoutMs: SETUP_TIMEOUT_MS,
			});
			if (made.exitCode !== 0) {
				throw new SandboxError(`making the kernel's folders in the sandbox failed: ${describeRun(made)}`);
			}
			return this.envd.start(
				"/bin/bash",
				["-l", "-c", `exec ${shellQuote(spec.python)} ${spec.args.map(shellQuote).join(" ")}`],
				{ cwd, envs: env },
				handlers,
			);
		});
	}

	/** The session's Python skills, as source on the kernel's path: they need no install (D-89). Sent once per set. */
	private async sendSkills(skills: readonly KernelPythonSkill[]): Promise<void> {
		const sources = skills
			.map((skill) => ({ importName: skill.importName, dir: join(dirname(skill.pyprojectPath), "src") }))
			.sort((left, right) => left.importName.localeCompare(right.importName));
		const identity = JSON.stringify(sources);
		if (sources.length === 0 || this.skillsSent === identity) return;
		const { stdout } = await execFileAsync(
			"tar",
			["-czf", "-", ...sources.flatMap((source) => ["-C", source.dir, source.importName])],
			{ encoding: "buffer", maxBuffer: MAX_GIT_BYTES },
		);
		await this.envd.upload("/home/user/relay-skills.tar.gz", new Uint8Array(stdout));
		const unpacked = await this.envd.run(
			`mkdir -p ${SKILLS_DIR} && tar -xzf /home/user/relay-skills.tar.gz -C ${SKILLS_DIR} && rm -f /home/user/relay-skills.tar.gz`,
			{ cwd: "/home/user", timeoutMs: SETUP_TIMEOUT_MS },
		);
		if (unpacked.exitCode !== 0) {
			throw new SandboxError(`sending the Python skills to the sandbox failed: ${describeRun(unpacked)}`);
		}
		this.skillsSent = identity;
	}

	async close(): Promise<{ seconds: number; usd: number; synced: boolean; failure?: string }> {
		const synced = this.closed ? true : await this.sync();
		this.closed = true;
		const spent = await this.lease.finish();
		return { ...spent, synced, ...(synced || !this.lastSyncFailure ? {} : { failure: this.lastSyncFailure }) };
	}
}

/**
 * The kernel's process in the sandbox, shaped like a child process for the kernel manager: stdin goes over envd's
 * SendInput, stdout and stderr come from its stream, and kill is envd's SendSignal. It has no pid on this machine, so
 * nothing here ever signals or reaps a local process for it.
 */
export class RemoteKernelProcess extends EventEmitter implements KernelChildProcess {
	readonly pid = undefined;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly stdin: Writable;
	private readonly started: Promise<EnvdProcess>;
	private exited = false;

	constructor(
		start: (handlers: {
			onStdout: (chunk: Buffer) => void;
			onStderr: (chunk: Buffer) => void;
		}) => Promise<EnvdProcess>,
	) {
		super();
		this.started = start({
			onStdout: (chunk) => this.stdout.write(chunk),
			onStderr: (chunk) => this.stderr.write(chunk),
		});
		this.stdin = new Writable({
			write: (chunk: Buffer, _encoding, callback) => {
				this.started.then(
					(process) => process.write(chunk).then(() => callback(), callback),
					(error: Error) => callback(error),
				);
			},
		});
		this.started.then(
			(process) => {
				void process.done.then(({ exitCode, error }) => {
					if (error && exitCode === null) {
						this.stderr.write(`[sandbox] ${error}\n`);
						// The stream is gone, perhaps not the process: a kernel nobody can reach is killed.
						void process.kill("SIGNAL_SIGKILL").catch(() => undefined);
					}
					this.finish(exitCode, exitCode === null ? "SIGKILL" : null);
				});
			},
			(error: Error) => {
				// As a child process that could not be spawned: an error, and no exit.
				setImmediate(() => this.emit("error", error));
			},
		);
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		if (this.exited) return false;
		void this.started
			.then((process) => process.kill(signal === "SIGKILL" ? "SIGNAL_SIGKILL" : "SIGNAL_SIGTERM"))
			.catch(() => undefined);
		return true;
	}

	private finish(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.exited) return;
		this.exited = true;
		this.exitCode = code;
		this.signalCode = signal;
		this.stdout.end();
		this.stderr.end();
		this.emit("exit", code, signal);
	}
}

/** The tree of the worktree's files as they are now, committed or not, without touching its index. */
export async function worktreeTree(worktree: string): Promise<string> {
	const index = join(
		(await git(worktree, ["rev-parse", "--absolute-git-dir"])).toString("utf8").trim(),
		"relay-sandbox.index",
	);
	const env = { ...process.env, GIT_INDEX_FILE: index };
	try {
		await execFileAsync("git", ["read-tree", "HEAD"], { cwd: worktree, env });
		// Files running code leaves behind (`__pycache__`) are not the attempt's work (24 Nov 2026).
		await execFileAsync("git", ["add", "-A", "--", ".", ...GENERATED_PATHSPECS], {
			cwd: worktree,
			env,
			maxBuffer: MAX_GIT_BYTES,
		});
		const { stdout } = await execFileAsync("git", ["write-tree"], { cwd: worktree, env });
		return stdout.trim();
	} finally {
		await rm(index, { force: true });
	}
}

async function git(cwd: string, args: string[]): Promise<Buffer> {
	const { stdout } = await execFileAsync("git", args, { cwd, encoding: "buffer", maxBuffer: MAX_GIT_BYTES });
	return stdout;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
