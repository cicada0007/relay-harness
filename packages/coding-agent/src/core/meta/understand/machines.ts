/**
 * CLEAN MACHINES FOR THE RUNNABLE SNAPSHOT (D-100): where a repository's recipe is tried, so "it runs" means it ran on
 * a machine that had nothing of this one.
 *
 * The machines are E2B sandboxes, made by the code the queue already uses (D-50, D-89): the check runner builds the
 * repository's template (a fresh sandbox, the commit's files, the setup commands, then a snapshot), and a fresh sandbox
 * from that snapshot is handed out, in which each check runs once. Whose sandboxes they are:
 *
 * - **The person's own E2B account**, when `E2B_API_KEY` is set here (D-89), first. The snapshot is kept with the
 *   queue's other templates (three per repository) and carries Relay's Python runtime, so a queue task's attempt can
 *   start from it.
 * - **Otherwise Relay's sandboxes** (D-50): a signed-in machine whose plan includes them and whose `sandboxChecks`
 *   setting is on, as the queue's own sandbox checks use them. Relay's sandbox service holds Relay's key and keeps the
 *   templates; this machine gets one sandbox's token at a time. They cost the plan's sandbox minutes, not the person's
 *   dollars, and an attempt never starts from them (queue tasks work in E2B only with the person's key).
 *
 * What a try used is measured where the sandbox code can: in the person's own account, each machine's size as E2B
 * reports it, for as long as it ran, at E2B's published prices; in Relay's sandboxes, the minutes its service booked for
 * each check. What cannot be measured is estimated and marked as an estimate: E2B's base size when E2B does not say a
 * machine's size, and a template build's minutes in Relay's sandboxes, which its service does not report.
 *
 * A try says which setup command failed and how, or how each check ended. Trouble with the sandboxes themselves (no
 * key, a refused request, the sandbox minutes used up, a sandbox that stopped answering) is told apart, because it says
 * nothing about the repository.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { QueueCommands } from "@relay/supervisor";
import { APP_NAME } from "../../../config.js";
import type { Slots } from "../../../utils/slot-pool.js";
import type { TemplatePreparation, TemplateRef } from "../../sandbox/broker.js";
import {
	bringToTree,
	type FinishedSandboxCheck,
	type KernelLayer,
	SANDBOX_REPO_DIR,
	SANDBOX_SETUP,
	SandboxCheckRunner,
	type SandboxControl,
	type StartedCheck,
	shellQuote,
	TemplateCommandError,
} from "../../sandbox/check-runner.js";
import { E2B_API_KEY_ENV, E2BApi, type SandboxSize } from "../../sandbox/e2b-api.js";
import { DirectSandboxControl } from "../../sandbox/e2b-control.js";
import { DEFAULT_SANDBOX_SIZE, sandboxUsd } from "../../sandbox/e2b-pricing.js";
import { readKernelLayer } from "../../sandbox/e2b-tasks.js";
import { EnvdClient, type FetchLike, type SandboxCommandRun } from "../../sandbox/envd.js";
import type { RelaySandboxAccess } from "../../sandbox/relay-sandboxes.js";
import type { HereChecks } from "./here.js";
import type { Recipe } from "./recipe.js";

/** Whose E2B sandboxes a recipe is tried in: the person's own account (`E2B_API_KEY`), or Relay's (D-50). */
export type SandboxOwner = "own" | "relay";

/** One command's run in a clean machine. */
export interface MachineRun {
	command: string;
	/** null when it did not exit on its own. */
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	/** The end of its output. */
	output: string;
	/** E6: it failed only tests the blueprint allows to fail (`Recipe.allowedFailures`), named as its runner printed them. */
	allowed?: string[];
}

/**
 * What a try's machines used: dollars for sandboxes in the person's own account, minutes for Relay's, and whether any
 * of it is an estimate rather than what E2B or Relay's sandbox service reported.
 */
export interface MachineUse {
	costUsd: number;
	/** Minutes of Relay's sandboxes, for a try made there. */
	minutes?: number;
	/** True when part of the cost or the minutes is an estimate. */
	estimated?: boolean;
}

/** What one try of a recipe came to. */
export type MachineTry =
	| ({
			state: "tried";
			/** The setup command that failed, when one did. The checks then did not run. */
			setupFailed?: MachineRun;
			/** Each check as it ran, in order, once the setup passed. */
			checks: MachineRun[];
			/** The snapshot with the setup done, once the setup passed. */
			snapshotId?: string;
	  } & MachineUse)
	| ({ state: "trouble"; why: string } & MachineUse);

/** Where recipes are tried. E2B in use; a fake in tests. */
export interface CleanMachines {
	/** Whose sandboxes these are. Unsaid is the person's own. */
	readonly sandboxes?: SandboxOwner;
	/** Sets the repository up at `commit` in a clean machine, keeps a snapshot of it, and runs each check once. */
	tryRecipe(input: { commit: string; recipe: Recipe; signal?: AbortSignal }): Promise<MachineTry>;
	/** Whether a snapshot is still kept, so a record that names one can be used. Unknown counts as kept. */
	hasSnapshot?(snapshotId: string): boolean;
	/**
	 * Deletes a snapshot these machines made in the person's own account, and forgets it. Absent for Relay's sandboxes,
	 * whose service manages its own.
	 */
	readonly dropSnapshot?: (snapshotId: string) => Promise<void>;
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

/** "a clean machine in your E2B account", "a clean machine in Relay's sandboxes". */
export function placeWords(sandboxes: SandboxOwner | undefined): string {
	return sandboxes === "relay" ? "a clean machine in Relay's sandboxes" : "a clean machine in your E2B account";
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
	/** E2B with the person's own key (D-89). */
	api?: E2BApi;
	/** Relay's sandbox service (D-50), used when there is no `api`. */
	broker?: SandboxControl;
	/** Relay's Python runtime, so a queue task can run in a sandbox made from the snapshot (D-89). Own account only. */
	kernel?: KernelLayer;
	fetch?: FetchLike;
	log?: (line: string) => void;
	now?: () => number;
	/**
	 * Added in round 3 (D-98): the machine's E2B pool, which every E2B machine of the meta-harness takes a slot from. Own
	 * account only; Relay's sandboxes are on Relay's plan.
	 */
	slots?: Slots;
}

/** Recipes tried in E2B sandboxes, the person's own or Relay's, with the queue's template builds and check sandboxes. */
export class E2BCleanMachines implements CleanMachines {
	readonly sandboxes: SandboxOwner;
	readonly dropSnapshot?: (snapshotId: string) => Promise<void>;
	private readonly metered: MeteredControl;
	private readonly runner: SandboxCheckRunner;

	constructor(private readonly options: E2BMachinesOptions) {
		const api = options.api;
		let control: SandboxControl;
		if (api) {
			const direct = new DirectSandboxControl({
				api,
				stateDir: join(options.agentDir, "e2b"),
				...(options.log ? { log: options.log } : {}),
				...(options.now ? { now: options.now } : {}),
				...(options.slots ? { slots: options.slots } : {}),
			});
			control = direct;
			this.sandboxes = "own";
			this.dropSnapshot = (snapshotId) => direct.dropTemplate(snapshotId);
		} else if (options.broker) {
			control = options.broker;
			this.sandboxes = "relay";
		} else {
			throw new Error("clean machines need the person's E2B key or Relay's sandbox service");
		}
		this.metered = new MeteredControl(control, () => this.now(), api ? (id) => api.size(id) : undefined);
		this.runner = new SandboxCheckRunner({
			repo: options.repo,
			worktreesDir: join(options.queueDir, "worktrees"),
			repoKey: options.repoKey,
			broker: this.metered,
			// Only a template in the person's own account serves a queue task (D-89).
			...(api && options.kernel ? { kernel: options.kernel } : {}),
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
		const who = this.sandboxes === "relay" ? "Relay's sandboxes" : "E2B";
		const commands: QueueCommands = {
			initialize: setupCommandsOf(recipe),
			maintenance: [],
			gates: recipe.checks,
			...(recipe.workingDirectory ? { workingDirectory: recipe.workingDirectory } : {}),
		};
		const use = new UseMeter(this.sandboxes);
		let template: TemplateRef;
		try {
			template = await this.runner.templateFor({ head: commit, commands, timeoutMs: SETUP_TIMEOUT_MS, signal });
		} catch (error) {
			use.builds(this.metered.takeBuilds());
			signal?.throwIfAborted();
			if (error instanceof TemplateCommandError) {
				return { state: "tried", setupFailed: runOf(error.command, error.run), checks: [], ...use.total() };
			}
			return {
				state: "trouble",
				why: `${who} could not set up a clean machine: ${messageOf(error)}`,
				...use.total(),
			};
		}
		use.builds(this.metered.takeBuilds());
		let started: StartedCheck;
		try {
			started = await this.metered.startCheck(
				{ repo: this.options.repoKey, task: "understand", template: template.id },
				signal,
			);
		} catch (error) {
			signal?.throwIfAborted();
			return {
				state: "trouble",
				why: `${who} could not start a clean machine: ${messageOf(error)}`,
				...use.total(),
			};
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
			const finished = await this.metered.finishCheck(started.id).catch(() => undefined);
			use.check(finished);
		}
		if (failure !== undefined) {
			signal?.throwIfAborted();
			return { state: "trouble", why: `the clean machine stopped answering: ${messageOf(failure)}`, ...use.total() };
		}
		return { state: "tried", checks: runs, snapshotId: template.snapshotId, ...use.total() };
	}

	/**
	 * Whether the person's E2B templates kept on this machine still list the snapshot; an older one is deleted when a
	 * newer is made. Relay's sandbox service keeps its own templates, so a snapshot there counts as kept.
	 */
	hasSnapshot(snapshotId: string): boolean {
		if (this.sandboxes === "relay") return true;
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

/** A template build, from its sandbox's start to its end, and what it cost. */
interface BuildUse {
	seconds: number;
	/** At the size E2B reported, or its base size when it did not say (`measured` false). */
	usd: number;
	/** E2B reported the build sandbox's size. Never for Relay's sandboxes, whose service reports no build. */
	measured: boolean;
}

/**
 * The sandbox control a try goes through, timing each template build from the sandbox it was handed to that sandbox's
 * end (snapshot included), and asking E2B for its size when the person's own key made it. Everything else is passed on.
 */
class MeteredControl implements SandboxControl {
	private readonly open = new Map<string, { startedAt: number; size: Promise<SandboxSize | undefined> }>();
	private ended: BuildUse[] = [];

	constructor(
		private readonly inner: SandboxControl,
		private readonly now: () => number,
		private readonly measure?: (sandboxId: string) => Promise<SandboxSize>,
	) {}

	/** The builds that ended since the last time this was asked. */
	takeBuilds(): BuildUse[] {
		const ended = this.ended;
		this.ended = [];
		return ended;
	}

	async prepareTemplate(body: { repo: string; key: string }, signal?: AbortSignal): Promise<TemplatePreparation> {
		const prepared = await this.inner.prepareTemplate(body, signal);
		if (prepared.state === "build") {
			const id = prepared.sandbox.sandboxId;
			this.open.set(prepared.buildId, {
				startedAt: this.now(),
				size: this.measure ? this.measure(id).catch(() => undefined) : Promise.resolve(undefined),
			});
		}
		return prepared;
	}

	async templateReady(buildId: string, commit: string, signal?: AbortSignal): Promise<TemplateRef> {
		try {
			return await this.inner.templateReady(buildId, commit, signal);
		} finally {
			await this.end(buildId);
		}
	}

	async templateFailed(buildId: string, reason: string, signal?: AbortSignal): Promise<void> {
		try {
			await this.inner.templateFailed(buildId, reason, signal);
		} finally {
			await this.end(buildId);
		}
	}

	startCheck(body: { repo: string; task: string; template: string }, signal?: AbortSignal): Promise<StartedCheck> {
		return this.inner.startCheck(body, signal);
	}

	finishCheck(checkId: string, signal?: AbortSignal): Promise<FinishedSandboxCheck> {
		return this.inner.finishCheck(checkId, signal);
	}

	private async end(buildId: string): Promise<void> {
		const build = this.open.get(buildId);
		if (!build) return;
		this.open.delete(buildId);
		const seconds = Math.max(0, (this.now() - build.startedAt) / 1000);
		const size = await build.size;
		this.ended.push({
			seconds,
			usd: sandboxUsd(seconds, size ?? DEFAULT_SANDBOX_SIZE),
			measured: size !== undefined,
		});
	}
}

/** Adds up what a try's builds and check used, as dollars in the person's account or minutes of Relay's sandboxes. */
class UseMeter {
	private usd = 0;
	private minutes = 0;
	private estimated = false;

	constructor(private readonly sandboxes: SandboxOwner) {}

	builds(builds: readonly BuildUse[]): void {
		for (const build of builds) {
			if (this.sandboxes === "relay") {
				// Relay's sandbox service books a build's minutes and does not say how many: the time it took, rounded up.
				this.minutes += Math.ceil(build.seconds / 60);
				this.estimated = true;
			} else {
				this.usd += build.usd;
				if (!build.measured) this.estimated = true;
			}
		}
	}

	check(finished: FinishedSandboxCheck | undefined): void {
		if (!finished) {
			// A check sandbox that could not be closed ends at its timeout: what it cost is not known here.
			this.estimated = true;
			return;
		}
		if (this.sandboxes === "relay") {
			this.minutes += finished.minutes;
			return;
		}
		this.usd += finished.usd ?? 0;
		if (finished.usd === undefined || finished.estimated) this.estimated = true;
	}

	total(): MachineUse {
		return {
			costUsd: Math.round(this.usd * 1e6) / 1e6,
			...(this.sandboxes === "relay" ? { minutes: this.minutes } : {}),
			...(this.estimated ? { estimated: true } : {}),
		};
	}
}

/** Clean machines when E2B can be used here, or why not, in plain words. */
export type MachinesSetup =
	| {
			machines: CleanMachines;
			/** Where a check that needs what only this machine gives is tried once more (D-100). */
			here?: HereChecks;
	  }
	| { unavailable: string };

export interface OpenMachinesOptions extends Omit<E2BMachinesOptions, "api" | "broker" | "kernel"> {
	env?: NodeJS.ProcessEnv;
	kernel?: KernelLayer;
	/** Relay's sandboxes for this machine (`relaySandboxAccess`), asked only when no E2B key is set here. */
	relay?: () => Promise<RelaySandboxAccess>;
}

/**
 * E2B with the person's key (`E2B_API_KEY`), the way queue tasks in E2B use it (D-89), first; otherwise Relay's
 * sandboxes, the way the queue's sandbox checks use them (D-50). Nothing is started yet.
 */
export async function openE2BMachines(options: OpenMachinesOptions): Promise<MachinesSetup> {
	if (process.platform === "win32") {
		return { unavailable: "trying it in a clean E2B machine needs macOS or Linux here" };
	}
	const api = E2BApi.fromEnv(options.env ?? process.env, options.fetch);
	if (!api) {
		const noKey = `no E2B key is set (${E2B_API_KEY_ENV})`;
		if (!options.relay) {
			return { unavailable: `${noKey}, so it could not be tried in a clean machine` };
		}
		const access = await options.relay();
		if (access.state !== "ok") {
			return {
				unavailable: `${noKey} and ${relayRefusal(access)}, so it could not be tried in a clean machine`,
			};
		}
		return { machines: new E2BCleanMachines({ ...options, broker: access.broker }) };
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

/** Why Relay's sandboxes cannot be used here, in a clause. */
function relayRefusal(access: Exclude<RelaySandboxAccess, { state: "ok" }>): string {
	switch (access.state) {
		case "off":
			return "Relay's sandboxes are off in settings (sandboxChecks)";
		case "signed-out":
			return `this machine is not signed in to Relay, whose sandboxes it could use (${APP_NAME} login)`;
		case "plan":
			return access.freshness === "offline"
				? "Relay could not be reached to ask whether this account's plan includes its sandboxes"
				: "this account's plan does not include Relay's sandboxes";
	}
}

function runOf(command: string, run: SandboxCommandRun): MachineRun {
	return { command, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs, output: run.output };
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
