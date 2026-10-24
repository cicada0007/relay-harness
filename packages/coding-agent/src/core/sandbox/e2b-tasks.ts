/**
 * QUEUE TASKS IN E2B (D-89). With the switch on and an E2B key in `E2B_API_KEY`, every attempt of a `relay queue` task
 * works in a sandbox of its own in the person's E2B account, and the task's checks run in a fresh one, so a pass means
 * it passed on a clean machine. The chat in a terminal is untouched: it works on this machine, as it always has.
 *
 * THE SWITCH: `RELAY_E2B_TASKS`. `1` turns it on and `0` off; unset takes the `e2bTasks` setting from the global
 * settings, then `E2B_TASKS_DEFAULT`, which is false. Off, a queue run is exactly what it was. On without a key, it says
 * so in one sentence and runs as it was.
 *
 * Amended in round 3 on 25 Oct 2026 (D-98), for the meta-harness only: an arm's sandbox and the verifier's checks can
 * start from the repository's runnable snapshot (D-100) when this machine still keeps it (`openAt` with `snapshotId`,
 * `checksFrom`), and fall back to the queue's own template, saying why, when it is gone or cannot be started; and every
 * sandbox takes a slot of the machine's E2B pool (`slots`).
 */

import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CheckRunner, QueueCommands, RunRequest, Task } from "@relay/supervisor";
import type { Slots } from "../../utils/slot-pool.js";
import { resolveRuntimeIdentity, resolveRuntimeSource } from "../kernel/bootstrap.js";
import type { TemplateRef } from "./broker.js";
import { type KernelLayer, SandboxCheckRunner } from "./check-runner.js";
import { E2B_API_KEY_ENV, E2BApi } from "./e2b-api.js";
import { DirectSandboxControl } from "./e2b-control.js";
import { DEFAULT_SANDBOX_SIZE, hourlyRateText, sandboxUsd, usdText } from "./e2b-pricing.js";
import type { FetchLike } from "./envd.js";
import { E2BTaskSandbox, type QueueTaskSandbox, SnapshotUnusableError } from "./task-sandbox.js";

const execFileAsync = promisify(execFile);

export const E2B_TASKS_ENV = "RELAY_E2B_TASKS";
export const E2B_TASKS_DEFAULT = false;

/** Whether queue tasks are to run in E2B: the switch, then the setting, then the default. */
export function e2bTasksEnabled(setting: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[E2B_TASKS_ENV]?.trim();
	if (value === "1") return true;
	if (value === "0") return false;
	return setting ?? E2B_TASKS_DEFAULT;
}

/** The one sentence a run says when E2B is on but cannot be used, and runs as before. */
export const NO_E2B_KEY_NOTE = `E2B is on for queue tasks, but no E2B key is set (${E2B_API_KEY_ENV}), so tasks run on this machine as before`;
export const E2B_WINDOWS_NOTE =
	"E2B is on for queue tasks, but it needs macOS or Linux here, so tasks run on this machine as before";

/** The fewest verified tasks whose times make an estimate, as the window's plan uses (D-83). */
const MIN_TIMED_TASKS = 3;

export interface E2BTasksOptions {
	/** The main checkout. */
	repo: string;
	/** A hash naming the repository, as sandbox checks name it (D-50). */
	repoKey: string;
	/** The queue's folder: its worktrees sit in `worktrees/`. */
	queueDir: string;
	agentDir: string;
	commands: QueueCommands;
	runtime?: string;
	/** The blueprint's secret names. A check that needs them runs on this machine, as sandbox checks always have. */
	secrets: readonly string[];
	api: E2BApi;
	/** Relay's Python runtime, which every task template carries. */
	kernel: KernelLayer;
	fetch?: FetchLike;
	log?: (line: string) => void;
	/** Added in round 3 (D-98): the machine's E2B pool, while the meta-harness is on. */
	slots?: Slots;
}

/** One queue run's use of E2B: the check runner, and a sandbox for each task attempt. */
export class E2BTasks {
	readonly control: DirectSandboxControl;
	readonly checks: SandboxCheckRunner;

	constructor(private readonly options: E2BTasksOptions) {
		this.control = new DirectSandboxControl({
			api: options.api,
			stateDir: join(options.agentDir, "e2b"),
			...(options.log ? { log: options.log } : {}),
			...(options.slots ? { slots: options.slots } : {}),
		});
		this.checks = new SandboxCheckRunner({
			repo: options.repo,
			worktreesDir: join(options.queueDir, "worktrees"),
			repoKey: options.repoKey,
			broker: this.control,
			kernel: options.kernel,
			...(options.runtime ? { runtime: options.runtime } : {}),
			secrets: options.secrets,
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.log ? { log: options.log } : {}),
		});
	}

	/**
	 * Opens the attempt's sandbox. The task runner closes it when the attempt ends, however it ends. A meta-harness arm
	 * gives the repository's runnable snapshot (round 3, D-98), which its sandbox starts from when it can.
	 */
	async open(request: RunRequest, snapshotId?: string): Promise<QueueTaskSandbox> {
		return this.openAt({
			worktree: request.cwd,
			taskId: request.task.id,
			signal: request.signal,
			...(snapshotId ? { snapshotId } : {}),
		});
	}

	/**
	 * Opens a sandbox brought to `worktree`, whose work comes back there: an attempt's, or one arm's of a task the
	 * meta-harness works (D-98). Whoever opens it closes it.
	 *
	 * With `snapshotId` (round 3, D-98), the repository's runnable snapshot (D-100) is the template, its setup done in
	 * place of `initialize`, while this machine still keeps it with the templates; when it is gone, E2B cannot start it,
	 * or it lacks Relay's Python runtime, the queue's own template is used instead and the log says why.
	 */
	async openAt(input: {
		worktree: string;
		taskId: string;
		signal?: AbortSignal;
		snapshotId?: string;
	}): Promise<E2BTaskSandbox> {
		const { log } = this.options;
		if (input.snapshotId) {
			const kept = this.control.keptTemplate(input.snapshotId);
			if (!kept) {
				log?.(
					`${input.taskId}'s sandbox starts from the queue's own template: the repository's snapshot ${input.snapshotId} is no longer kept on this machine`,
				);
			} else {
				try {
					const sandbox = await this.openFrom(input, async () => kept, true);
					log?.(`${input.taskId}'s sandbox started from the repository's snapshot ${input.snapshotId}`);
					return sandbox;
				} catch (error) {
					if (!(error instanceof SnapshotUnusableError)) throw error;
					log?.(
						`${input.taskId}'s sandbox starts from the queue's own template: the repository's snapshot ${input.snapshotId} cannot be used, as ${error.message}`,
					);
				}
			}
		}
		return this.openFrom(
			input,
			(head) =>
				this.checks.templateFor({
					head,
					commands: this.options.commands,
					timeoutMs: 45 * 60_000,
					...(input.signal ? { signal: input.signal } : {}),
				}),
			false,
		);
	}

	private openFrom(
		input: { worktree: string; taskId: string; signal?: AbortSignal },
		template: (head: string) => Promise<TemplateRef>,
		fromSnapshot: boolean,
	): Promise<E2BTaskSandbox> {
		const options = this.options;
		return E2BTaskSandbox.open({
			repo: options.repo,
			worktree: input.worktree,
			taskId: input.taskId,
			commands: options.commands,
			template,
			start: (from) =>
				this.control.startTask({ repo: options.repoKey, task: input.taskId, template: from.id }, input.signal),
			...(input.signal ? { signal: input.signal } : {}),
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.log ? { log: options.log } : {}),
			...(fromSnapshot ? { fromSnapshot: true } : {}),
		});
	}

	/**
	 * The check machine for a meta-harness task whose repository has a runnable snapshot (round 3, D-98): each check in a
	 * fresh sandbox from that snapshot while this machine keeps it, else as the queue's checks run, saying why once.
	 */
	checksFrom(snapshotId: string): CheckRunner {
		let told = false;
		return {
			check: (request) => {
				const kept = this.control.keptTemplate(snapshotId);
				if (kept) return this.checks.checkFrom(request, kept);
				if (!told) {
					told = true;
					this.options.log?.(
						`checks start from the queue's own template: the repository's snapshot ${snapshotId} is no longer kept on this machine`,
					);
				}
				return this.checks.check(request);
			},
		};
	}
}

/** Relay's Python runtime as the template's kernel layer: its identity hash, and its directory as a tarball. */
export async function readKernelLayer(): Promise<KernelLayer> {
	return {
		identity: await resolveRuntimeIdentity(),
		tarball: async () => {
			const { dir } = await resolveRuntimeSource();
			const { stdout } = await execFileAsync(
				"tar",
				["-czf", "-", "--exclude", "__pycache__", "-C", dir, "pyproject.toml", "requirements.lock.txt", "src"],
				{ encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
			);
			return new Uint8Array(stdout);
		},
	};
}

/**
 * What the run says it costs, before it starts (D-89): the rate, and a figure for the waiting tasks when this queue has
 * verified enough tasks to know how long one takes, from the middle of their times.
 */
export function e2bEstimateNote(tasks: readonly Task[]): string {
	const rate = `${hourlyRateText()} a sandbox (${DEFAULT_SANDBOX_SIZE.cpuCount} vCPUs, ${DEFAULT_SANDBOX_SIZE.memoryMB} MB) by E2B's published prices`;
	const waiting = tasks.filter((task) => task.status === "queued").length;
	const times = tasks
		.filter((task) => task.status === "verified" && task.history.length > 0)
		.map((task) =>
			task.history.reduce((sum, attempt) => sum + Math.max(0, attempt.finishedAt - attempt.startedAt), 0),
		)
		.sort((left, right) => left - right);
	if (waiting === 0 || times.length < MIN_TIMED_TASKS) {
		return `E2B bills each sandbox by the second, about ${rate}`;
	}
	const middle = times[Math.floor(times.length / 2)] ?? 0;
	const estimate = sandboxUsd((middle / 1000) * waiting);
	const minutes = Math.max(1, Math.round(middle / 60_000));
	return `E2B bills each sandbox by the second, about ${rate}: ${waiting} waiting ${waiting === 1 ? "task" : "tasks"} at about ${minutes} min each, the middle of the ${times.length} this queue verified, comes to about ${usdText(estimate)}, plus their checks`;
}

/** What a run uses of E2B, or the sentence it says when it runs as before. */
export type E2BTasksSetup =
	| { state: "off" }
	| { state: "unavailable"; note: string }
	| { state: "on"; tasks: E2BTasks };

/** Sets up a run's E2B tasks when the switch is on, and kills sandboxes a run that died left behind. */
export async function setUpE2BTasks(
	input: Omit<E2BTasksOptions, "api" | "kernel"> & { enabled: boolean; env?: NodeJS.ProcessEnv; kernel?: KernelLayer },
): Promise<E2BTasksSetup> {
	if (!input.enabled) {
		return { state: "off" };
	}
	if (process.platform === "win32") {
		return { state: "unavailable", note: E2B_WINDOWS_NOTE };
	}
	const api = E2BApi.fromEnv(input.env ?? process.env, input.fetch);
	if (!api) {
		return { state: "unavailable", note: NO_E2B_KEY_NOTE };
	}
	let kernel: KernelLayer;
	try {
		kernel = input.kernel ?? (await readKernelLayer());
	} catch (error) {
		return {
			state: "unavailable",
			note: `E2B is on for queue tasks, but Relay's Python runtime could not be read (${error instanceof Error ? error.message : String(error)}), so tasks run on this machine as before`,
		};
	}
	const tasks = new E2BTasks({ ...input, api, kernel });
	const killed = await tasks.control.killLeftovers();
	if (killed > 0) {
		input.log?.(`killed ${killed} E2B ${killed === 1 ? "sandbox" : "sandboxes"} an earlier run left behind`);
	}
	return { state: "on", tasks };
}
