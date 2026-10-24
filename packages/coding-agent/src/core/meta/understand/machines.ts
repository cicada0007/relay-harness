/**
 * CLEAN MACHINES FOR THE RUNNABLE SNAPSHOT (D-100): where a repository's recipe is tried, so "it runs" means it ran on
 * a machine that had nothing of this one.
 *
 * The machines are E2B sandboxes in the person's own E2B account, made by the code queue tasks in E2B already use
 * (D-89): the check runner builds the repository's template (a fresh sandbox, the commit's files, the setup commands,
 * Relay's Python runtime, then a snapshot), and the control plane hands out a fresh sandbox from that snapshot, in which
 * each check runs once. The snapshot is kept with the queue's other templates (three per repository), and its id is
 * what every arm and check starts from.
 *
 * A try says which setup command failed and how, or how each check ended. Trouble with E2B itself (no key, a refused
 * request, a sandbox that stopped answering) is told apart, because it says nothing about the repository.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { QueueCommands } from "@relay/supervisor";
import type { TemplateRef } from "../../sandbox/broker.js";
import {
	bringToTree,
	type KernelLayer,
	SANDBOX_REPO_DIR,
	SANDBOX_SETUP,
	SandboxCheckRunner,
	shellQuote,
	TemplateCommandError,
} from "../../sandbox/check-runner.js";
import { E2B_API_KEY_ENV, E2BApi } from "../../sandbox/e2b-api.js";
import { DirectSandboxControl } from "../../sandbox/e2b-control.js";
import { sandboxUsd } from "../../sandbox/e2b-pricing.js";
import { readKernelLayer } from "../../sandbox/e2b-tasks.js";
import { EnvdClient, type FetchLike, type SandboxCommandRun } from "../../sandbox/envd.js";
import type { Recipe } from "./recipe.js";

/** One command's run in a clean machine. */
export interface MachineRun {
	command: string;
	/** null when it did not exit on its own. */
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	/** The end of its output. */
	output: string;
}

/** What one try of a recipe came to. */
export type MachineTry =
	| {
			state: "tried";
			/** The setup command that failed, when one did. The checks then did not run. */
			setupFailed?: MachineRun;
			/** Each check as it ran, in order, once the setup passed. */
			checks: MachineRun[];
			/** The snapshot with the setup done, once the setup passed. */
			snapshotId?: string;
			costUsd: number;
	  }
	| { state: "trouble"; why: string; costUsd: number };

/** Where recipes are tried. E2B in use; a fake in tests. */
export interface CleanMachines {
	/** Sets the repository up at `commit` in a clean machine, keeps a snapshot of it, and runs each check once. */
	tryRecipe(input: { commit: string; recipe: Recipe; signal?: AbortSignal }): Promise<MachineTry>;
	/** Whether a snapshot is still kept, so a record that names one can be used. Unknown counts as kept. */
	hasSnapshot?(snapshotId: string): boolean;
}

/** How long the setup may take, every command together: a template build's own limit (D-89). */
export const SETUP_TIMEOUT_MS = 45 * 60_000;
/** How long one check may take. The check's sandbox lives 30 minutes at most (D-89). */
export const CHECK_TIMEOUT_MS = 20 * 60_000;
/** Short commands Relay runs itself in a sandbox. */
const HOUSEKEEPING_TIMEOUT_MS = 60_000;

/** A Debian package name, as apt-get takes it. */
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,62}$/u;

/** The command that installs a repair's system packages, run first in the clean machine, as root. */
export function systemPackagesCommand(packages: readonly string[]): string | undefined {
	const names = packages.filter((name) => PACKAGE_NAME.test(name));
	if (names.length === 0) return undefined;
	return [
		"sudo -n apt-get update -qq",
		`sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${names.map(shellQuote).join(" ")}`,
	].join(" && ");
}

/** Whether a name is one `systemPackagesCommand` installs. */
export function isPackageName(name: string): boolean {
	return PACKAGE_NAME.test(name);
}

/** Every command a clean machine runs to set the recipe up: its system packages, then its setup. */
export function setupCommandsOf(recipe: Recipe): string[] {
	const packages = systemPackagesCommand(recipe.systemPackages);
	return [...(packages ? [packages] : []), ...recipe.setup];
}

export interface E2BMachinesOptions {
	/** The main checkout, which holds every commit a try needs. */
	repo: string;
	/** The hash that names the repository to E2B's metadata, as the queue's sandbox checks name it (D-50). */
	repoKey: string;
	/** The queue's folder, whose `worktrees/` the check runner is given. */
	queueDir: string;
	/** Relay's agent folder: the templates and the list of live sandboxes are in its `e2b/`. */
	agentDir: string;
	api: E2BApi;
	/** Relay's Python runtime, so a queue task can run in a sandbox made from the snapshot (D-89). */
	kernel?: KernelLayer;
	fetch?: FetchLike;
	log?: (line: string) => void;
	now?: () => number;
}

/** Recipes tried in the person's own E2B account, with D-89's template builds and check sandboxes. */
export class E2BCleanMachines implements CleanMachines {
	readonly control: DirectSandboxControl;
	private readonly runner: SandboxCheckRunner;

	constructor(private readonly options: E2BMachinesOptions) {
		this.control = new DirectSandboxControl({
			api: options.api,
			stateDir: join(options.agentDir, "e2b"),
			...(options.log ? { log: options.log } : {}),
			...(options.now ? { now: options.now } : {}),
		});
		this.runner = new SandboxCheckRunner({
			repo: options.repo,
			worktreesDir: join(options.queueDir, "worktrees"),
			repoKey: options.repoKey,
			broker: this.control,
			...(options.kernel ? { kernel: options.kernel } : {}),
			secrets: [],
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.log ? { log: options.log } : {}),
		});
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	async tryRecipe(input: { commit: string; recipe: Recipe; signal?: AbortSignal }): Promise<MachineTry> {
		const { commit, recipe, signal } = input;
		const commands: QueueCommands = {
			initialize: setupCommandsOf(recipe),
			maintenance: [],
			gates: recipe.checks,
			...(recipe.workingDirectory ? { workingDirectory: recipe.workingDirectory } : {}),
		};
		const buildStarted = this.now();
		let template: TemplateRef;
		try {
			template = await this.runner.templateFor({ head: commit, commands, timeoutMs: SETUP_TIMEOUT_MS, signal });
		} catch (error) {
			signal?.throwIfAborted();
			// A template build is one sandbox for as long as it took; one that was ready already took no time.
			const costUsd = sandboxUsd((this.now() - buildStarted) / 1000);
			if (error instanceof TemplateCommandError) {
				return { state: "tried", setupFailed: runOf(error.command, error.run), checks: [], costUsd };
			}
			return { state: "trouble", why: `E2B could not set up a clean machine: ${messageOf(error)}`, costUsd };
		}
		let costUsd = sandboxUsd((this.now() - buildStarted) / 1000);
		let started: Awaited<ReturnType<DirectSandboxControl["startCheck"]>>;
		try {
			started = await this.control.startCheck({
				repo: this.options.repoKey,
				task: "understand",
				template: template.id,
			});
		} catch (error) {
			signal?.throwIfAborted();
			return { state: "trouble", why: `E2B could not start a clean machine: ${messageOf(error)}`, costUsd };
		}
		const runs: MachineRun[] = [];
		let failure: unknown;
		try {
			const envd = new EnvdClient(started.sandbox, this.options.fetch);
			await envd.run(SANDBOX_SETUP, {
				cwd: "/home/user",
				timeoutMs: HOUSEKEEPING_TIMEOUT_MS,
				...(signal ? { signal } : {}),
			});
			await bringToTree(envd, this.options.repo, template, commit, signal, this.options.log);
			const cwd = recipe.workingDirectory ? `${SANDBOX_REPO_DIR}/${recipe.workingDirectory}` : SANDBOX_REPO_DIR;
			const timeoutMs = Math.min(CHECK_TIMEOUT_MS, started.timeoutMs);
			for (const command of recipe.checks) {
				const run = await envd.run(command, { cwd, timeoutMs, ...(signal ? { signal } : {}) });
				runs.push(runOf(command, run));
			}
		} catch (error) {
			failure = error;
		} finally {
			const finished = await this.control.finishCheck(started.id).catch(() => undefined);
			costUsd += finished?.usd ?? 0;
		}
		if (failure !== undefined) {
			signal?.throwIfAborted();
			return { state: "trouble", why: `the clean machine stopped answering: ${messageOf(failure)}`, costUsd };
		}
		return { state: "tried", checks: runs, snapshotId: template.snapshotId, costUsd };
	}

	/** Whether E2B's templates kept on this machine still list the snapshot; an older one is deleted when a newer is made. */
	hasSnapshot(snapshotId: string): boolean {
		const file = join(this.options.agentDir, "e2b", "templates.json");
		if (!existsSync(file)) return false;
		try {
			const kept: unknown = JSON.parse(readFileSync(file, "utf8"));
			return (
				Array.isArray(kept) &&
				kept.some((entry) => typeof entry === "object" && entry !== null && entry.snapshotId === snapshotId)
			);
		} catch {
			return true;
		}
	}
}

/** Clean machines when E2B can be used here, or why not, in plain words. */
export type MachinesSetup = { machines: CleanMachines } | { unavailable: string };

/** E2B with the person's key (`E2B_API_KEY`), the way queue tasks in E2B use it (D-89). Nothing is started yet. */
export async function openE2BMachines(
	options: Omit<E2BMachinesOptions, "api" | "kernel"> & { env?: NodeJS.ProcessEnv; kernel?: KernelLayer },
): Promise<MachinesSetup> {
	if (process.platform === "win32") {
		return { unavailable: "trying it in a clean E2B machine needs macOS or Linux here" };
	}
	const api = E2BApi.fromEnv(options.env ?? process.env, options.fetch);
	if (!api) {
		return { unavailable: `no E2B key is set (${E2B_API_KEY_ENV}), so it could not be tried in a clean machine` };
	}
	let kernel = options.kernel;
	if (!kernel) {
		try {
			kernel = await readKernelLayer();
		} catch (error) {
			options.log?.(
				`Relay's Python runtime could not be read (${messageOf(error)}), so the snapshot is made without it and Relay's own arm cannot start from it`,
			);
		}
	}
	return { machines: new E2BCleanMachines({ ...options, api, ...(kernel ? { kernel } : {}) }) };
}

function runOf(command: string, run: SandboxCommandRun): MachineRun {
	return { command, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs, output: run.output };
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
