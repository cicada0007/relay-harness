/**
 * THE RUNNABLE SNAPSHOT (D-100): whether a repository's own checks run in a clean machine, found once per repository
 * and kept until what decides it changes.
 *
 * In a mined set of 150 real repositories, 46 could not run their own tests in a clean machine. Every arm and every
 * check depends on the repository running, so Understand finds out once:
 *
 * 1. **The recipe.** The blueprint's commands, or what setup's detection reads in the repository's files (`recipe.ts`).
 * 2. **One try in a clean machine.** The setup, a snapshot of the machine with it done, then each check once in a fresh
 *    machine from that snapshot (`machines.ts`).
 * 3. **One repair.** When the setup or a check failed, the fast model reads the failing command's output and may change
 *    the system packages, the setup or the checks. Its proposal is held to setup's guard (REPO-02, REPO-05): no command
 *    of its own may be one that cannot fail, that skips tests, or that fetches and runs a package, and every check that
 *    passed stays. It is tried once more in a fresh machine, and kept only when more of it passed.
 * 4. **The verdict.** Runnable when the setup passed and at least one check did. The checks that passed are the clean
 *    checks every arm gets; one that failed is left out with its reason, as setup leaves out a command that fails today
 *    (D-09). Not runnable says why in plain words, and the task still runs: its arms just get no clean checks.
 *
 * The record is kept beside the queue, in `runnable.json`: the commands, the snapshot's id, the git ids of the files
 * that decide the recipe, every try, what it cost, and when. It is reused while those files are unchanged and the
 * snapshot is still kept. Trouble with E2B itself is never kept, so the next task tries again.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { addDetachedWorktree, guardProposal, narrowingReason, removeWorktree } from "@relay/supervisor";
import { writeFileAtomicSync } from "../../../utils/atomic-write.js";
import type { Runnable } from "../types.js";
import {
	type CleanMachines,
	isPackageName,
	type MachineRun,
	type MachinesSetup,
	type MachineTry,
	systemPackagesCommand,
} from "./machines.js";
import { MAX_SYSTEM_PACKAGES, type ModelReply, outcomeOf, type RepairAnswer, type UnderstandModel } from "./model.js";
import { blueprintRecipe, changedSetupFiles, detectedRecipe, type Recipe, setupFingerprint } from "./recipe.js";

/** The record's file, in the queue's folder. */
export const RUNNABLE_FILE = "runnable.json";
/** Bumped when how a snapshot is made changes, so older records are made again. */
export const SNAPSHOT_RECIPE = 1;
/** What the repair's model call needs left of the task's budget before it is asked. */
export const REPAIR_RESERVE_USD = 0.05;
/** How much of a failing command's output a record keeps. */
const KEPT_OUTPUT_CHARS = 2_000;

/** One command as a try ran it. */
export interface TriedCommand {
	command: string;
	passed: boolean;
	/** `passed`, `exit 1`, `timed out`. */
	outcome: string;
	durationMs: number;
	/** The end of its output, when it failed. */
	output?: string;
}

/** One try of a recipe in a clean machine. */
export interface SnapshotTry {
	systemPackages: string[];
	setup: string[];
	checks: string[];
	/** The setup command that failed, when one did. */
	setupFailed?: TriedCommand;
	/** Each check as it ran, once the setup passed. */
	checkRuns: TriedCommand[];
	/** The repair's reason, for the try that came from one. */
	repair?: string;
}

/** What Understand keeps about one repository: whether it runs in a clean machine, and from what. */
export interface SnapshotRecord {
	version: 1;
	/** SNAPSHOT_RECIPE when it was made. */
	recipe: number;
	/** When it was made. */
	at: string;
	/** The commit it was tried on. */
	commit: string;
	ok: boolean;
	/** Why it is not runnable, when it is not. */
	why?: string;
	/** What the snapshot installed with apt-get before the setup. */
	systemPackages: string[];
	setup: string[];
	/** The checks that passed in the clean machine: the clean checks every arm gets. */
	checks: string[];
	/** The checks that failed there, with why. */
	leftOut: { command: string; why: string }[];
	workingDirectory?: string;
	/** The E2B snapshot every arm and check starts from, once the setup passed. */
	snapshotId?: string;
	from: Recipe["from"];
	/** What the recipe was read from. */
	read: string;
	/** The git id of each file that decides the recipe, at `commit`. */
	files: Record<string, string>;
	/** The kept try is the repair's. */
	repaired: boolean;
	tries: SnapshotTry[];
	/** What making it cost: the clean machines and the repair's model call. */
	costUsd: number;
}

/** The record as the meta-harness's parts see it. System packages are only ever installed in the snapshot. */
export function runnableOf(record: SnapshotRecord): Runnable {
	return {
		ok: record.ok,
		...(record.snapshotId && record.ok ? { snapshotId: record.snapshotId } : {}),
		checks: record.ok ? [...record.checks] : [],
		...(record.why ? { why: record.why } : {}),
		...(record.ok ? { setup: [...record.setup] } : {}),
		...(record.workingDirectory ? { workingDirectory: record.workingDirectory } : {}),
	};
}

export function recordPath(queueDir: string): string {
	return join(queueDir, RUNNABLE_FILE);
}

/** The repository's record, or undefined when there is none or it cannot be read. */
export function readSnapshotRecord(queueDir: string): SnapshotRecord | undefined {
	const file = recordPath(queueDir);
	if (!existsSync(file)) return undefined;
	try {
		const value = JSON.parse(readFileSync(file, "utf8")) as Partial<SnapshotRecord>;
		if (
			value.version !== 1 ||
			typeof value.ok !== "boolean" ||
			typeof value.commit !== "string" ||
			!Array.isArray(value.checks) ||
			typeof value.files !== "object" ||
			value.files === null
		) {
			return undefined;
		}
		return value as SnapshotRecord;
	} catch {
		return undefined;
	}
}

export function writeSnapshotRecord(queueDir: string, record: SnapshotRecord): void {
	mkdirSync(queueDir, { recursive: true });
	writeFileAtomicSync(recordPath(queueDir), `${JSON.stringify(record, null, 2)}\n`);
}

/** Why a record cannot be reused now, or undefined when it can. */
export function staleReason(
	record: SnapshotRecord,
	files: Record<string, string>,
	machines?: Pick<CleanMachines, "hasSnapshot">,
): string | undefined {
	if (record.recipe !== SNAPSHOT_RECIPE) return "it was made by an older Relay";
	const changed = changedSetupFiles(record.files, files);
	if (changed.length > 0) {
		return `${listOf(changed.slice(0, 4))}${changed.length > 4 ? ` and ${changed.length - 4} more` : ""} changed since it was made`;
	}
	if (record.snapshotId && machines?.hasSnapshot && !machines.hasSnapshot(record.snapshotId)) {
		return "its E2B snapshot is no longer kept";
	}
	return undefined;
}

export interface MakeSnapshotInput {
	commit: string;
	recipe: Recipe;
	files: Record<string, string>;
	/** A checkout of the commit, for the files the repair's model call is shown. */
	contextDir: string;
	signal?: AbortSignal;
}

export interface MakeSnapshotDeps {
	machines: CleanMachines;
	/** Absent, or unable to answer, and nothing is repaired. */
	model?: UnderstandModel;
	/** What may still be spent; the repair is asked only when REPAIR_RESERVE_USD is left. */
	budgetLeftUsd: number;
	log?: (line: string) => void;
	now?: () => number;
}

/** A record made, or trouble with the machines themselves, which says nothing about the repository. */
export type MadeSnapshot = { record: SnapshotRecord } | { trouble: string; costUsd: number };

/** Tries the recipe in a clean machine, repairs it once when it fails, and says whether the repository runs. */
export async function makeSnapshot(input: MakeSnapshotInput, deps: MakeSnapshotDeps): Promise<MadeSnapshot> {
	const { recipe, signal } = input;
	const log = deps.log;
	const now = deps.now ?? Date.now;
	const base = {
		version: 1 as const,
		recipe: SNAPSHOT_RECIPE,
		commit: input.commit,
		...(recipe.workingDirectory ? { workingDirectory: recipe.workingDirectory } : {}),
		from: recipe.from,
		read: recipe.read,
		files: input.files,
	};
	if (recipe.checks.length === 0) {
		return {
			record: {
				...base,
				at: new Date(now()).toISOString(),
				ok: false,
				why: `${recipe.from === "blueprint" ? `${recipe.read} lists` : "the repository's files name"} no test, lint or build command, so there is nothing to check`,
				systemPackages: [],
				setup: [...recipe.setup],
				checks: [],
				leftOut: [],
				repaired: false,
				tries: [],
				costUsd: 0,
			},
		};
	}
	log?.(`trying this repository's setup and checks in a clean E2B machine: ${describeRecipe(recipe)}`);
	let costUsd = 0;
	const first = await deps.machines.tryRecipe({ commit: input.commit, recipe, ...(signal ? { signal } : {}) });
	costUsd += first.costUsd;
	if (first.state === "trouble") return { trouble: first.why, costUsd };
	const tries: SnapshotTry[] = [tryOf(recipe, first)];
	let kept: { recipe: Recipe; result: Extract<MachineTry, { state: "tried" }>; repaired: boolean } = {
		recipe,
		result: first,
		repaired: false,
	};
	const firstFailure = first.setupFailed
		? { stage: "setup" as const, run: first.setupFailed }
		: firstFailed(first.checks)
			? { stage: "check" as const, run: firstFailed(first.checks) as MachineRun }
			: undefined;
	if (firstFailure) {
		log?.(`\`${firstFailure.run.command}\` failed in the clean machine (${outcomeOf(firstFailure.run)})`);
		const repaired = await repairOnce(
			{ ...input, failure: firstFailure, first },
			{ ...deps, budgetLeftUsd: deps.budgetLeftUsd - costUsd },
		);
		costUsd += repaired.costUsd;
		if (repaired.recipe) {
			log?.(`trying the repaired setup in a fresh clean machine: ${describeRecipe(repaired.recipe)}`);
			const second = await deps.machines.tryRecipe({
				commit: input.commit,
				recipe: repaired.recipe,
				...(signal ? { signal } : {}),
			});
			costUsd += second.costUsd;
			if (second.state === "trouble") {
				log?.(`the repaired setup could not be tried: ${second.why}`);
			} else {
				tries.push({ ...tryOf(repaired.recipe, second), repair: repaired.because });
				if (score(second) > score(first)) {
					kept = { recipe: repaired.recipe, result: second, repaired: true };
				} else {
					log?.("the repair did not make more of it pass, so the first try stands");
				}
			}
		}
	}
	const result = kept.result;
	const passed = result.setupFailed ? [] : result.checks.filter(passedRun).map((run) => run.command);
	const failed = result.setupFailed ? [] : result.checks.filter((run) => !passedRun(run));
	const ok = !result.setupFailed && passed.length > 0;
	const record: SnapshotRecord = {
		...base,
		at: new Date(now()).toISOString(),
		ok,
		...(ok ? {} : { why: whyNot(result) }),
		systemPackages: [...kept.recipe.systemPackages],
		setup: [...kept.recipe.setup],
		checks: passed,
		leftOut: failed.map((run) => ({ command: run.command, why: `${outcomeOf(run)} in a clean machine` })),
		...(ok && result.snapshotId ? { snapshotId: result.snapshotId } : {}),
		repaired: kept.repaired,
		tries,
		costUsd,
	};
	log?.(
		ok
			? `this repository runs in a clean machine: ${passed.length} of ${kept.recipe.checks.length} checks pass there${record.snapshotId ? ` (snapshot ${record.snapshotId})` : ""}`
			: `this repository does not run in a clean machine: ${record.why}`,
	);
	return { record };
}

/** The one repair: the model's proposal, held to setup's guard, as the recipe to try next; or nothing, with why. */
async function repairOnce(
	input: MakeSnapshotInput & {
		failure: { stage: "setup" | "check"; run: MachineRun };
		first: Extract<MachineTry, { state: "tried" }>;
	},
	deps: MakeSnapshotDeps,
): Promise<{ recipe?: Recipe; because?: string; costUsd: number }> {
	const log = deps.log;
	if (!deps.model) {
		log?.("no model to repair the setup with, so it is not repaired");
		return { costUsd: 0 };
	}
	if (deps.budgetLeftUsd < REPAIR_RESERVE_USD) {
		log?.("the task's budget leaves nothing for a repair, so the setup is not repaired");
		return { costUsd: 0 };
	}
	const passed = input.first.checks.filter(passedRun).map((run) => run.command);
	const alsoFailed = input.first.checks.filter((run) => !passedRun(run) && run !== input.failure.run);
	const reply = await deps.model
		.repair({ dir: input.contextDir, recipe: input.recipe, failed: input.failure, passed, alsoFailed }, input.signal)
		.catch((error: unknown): ModelReply<RepairAnswer> => {
			input.signal?.throwIfAborted();
			return { error: error instanceof Error ? error.message : String(error), costUsd: 0 };
		});
	if (!reply.value) {
		log?.(`the setup is not repaired: ${reply.error ?? "the model gave no answer"}`);
		return { costUsd: reply.costUsd };
	}
	if (!reply.value.fix) {
		log?.(
			`${reply.model ?? "the model"} sees nothing to repair in the setup${reply.value.because ? `: ${reply.value.because}` : ""}`,
		);
		return { costUsd: reply.costUsd };
	}
	const accepted = acceptRepair(input.recipe, passed, reply.value);
	if ("refused" in accepted) {
		log?.(`the repair ${reply.model ? `${reply.model} proposed ` : ""}is not tried: ${accepted.refused}`);
		return { costUsd: reply.costUsd };
	}
	log?.(`${reply.model ?? "the model"} proposed a repair${reply.value.because ? `: ${reply.value.because}` : ""}`);
	return { recipe: accepted.recipe, because: reply.value.because, costUsd: reply.costUsd };
}

/**
 * The repaired recipe, or why it is refused. Commands the recipe already had stand as they are; a command the model
 * added must pass setup's guard (REPO-02, REPO-05), a check it added may not skip or deselect anything, every check that
 * passed must stay, and system packages are package names apt-get takes.
 */
export function acceptRepair(
	recipe: Recipe,
	passed: readonly string[],
	answer: RepairAnswer,
): { recipe: Recipe } | { refused: string } {
	const packages = [...new Set(answer.systemPackages)];
	const badPackage = packages.find((name) => !isPackageName(name));
	if (badPackage !== undefined) return { refused: `"${badPackage}" is not a system package name apt-get takes` };
	if (packages.length > MAX_SYSTEM_PACKAGES) {
		return { refused: `it names ${packages.length} system packages, more than ${MAX_SYSTEM_PACKAGES}` };
	}
	if (answer.checks.length === 0) return { refused: "it leaves no check to run" };
	const dropped = passed.filter((command) => !answer.checks.includes(command));
	if (dropped.length > 0) {
		return { refused: `it drops ${listOf(dropped.map((command) => `\`${command}\``))}, which passed` };
	}
	for (const command of answer.setup) {
		if (recipe.setup.includes(command)) continue;
		const why = guardProposal(command);
		if (why) return { refused: `\`${command}\`: ${why}` };
	}
	for (const command of answer.checks) {
		if (recipe.checks.includes(command)) continue;
		const why = guardProposal(command) ?? narrowingReason("test", "", command);
		if (why) return { refused: `\`${command}\`: ${why}` };
	}
	const next: Recipe = {
		...recipe,
		systemPackages: packages,
		setup: [...answer.setup],
		checks: [...new Set(answer.checks)],
	};
	if (
		same(next.systemPackages, recipe.systemPackages) &&
		same(next.setup, recipe.setup) &&
		same(next.checks, recipe.checks)
	) {
		return { refused: "it changes nothing" };
	}
	return { recipe: next };
}

export interface SnapshotsOptions {
	/** Where a repository's recipe is tried, or why it cannot be here. Opened only when a snapshot is made or checked. */
	machines: (input: { repo: string; queueDir: string; projectKey: string }) => Promise<MachinesSetup>;
	model?: UnderstandModel;
	log?: (line: string) => void;
	now?: () => number;
}

/** What `runnableFor` found: the runnable verdict, the record behind it, and whether it was made now. */
export interface RunnableAnswer {
	runnable: Runnable;
	record?: SnapshotRecord;
	/** True when an earlier record was used as it was. */
	reused: boolean;
	/** True when a new record was made and kept now. */
	made: boolean;
	/** Why an earlier record was not used, when there was one. */
	stale?: string;
	/** What it cost now: nothing when reused. */
	costUsd: number;
}

/** Each repository's runnable snapshot: reused while its setup files are unchanged, made again when they change. */
export class RunnableSnapshots {
	/** Snapshots being made in this process, so tasks starting together make one. */
	private readonly making = new Map<string, Promise<RunnableAnswer>>();

	constructor(private readonly options: SnapshotsOptions) {}

	/** The repository's runnable verdict at `commit`: its record when still good, otherwise a new one made now. */
	async runnableFor(input: {
		repo: string;
		/** `owner/name`, as the queue names the repository. */
		projectKey: string;
		commit: string;
		queueDir: string;
		budgetLeftUsd: number;
		/** Make it again whatever the record says, as `relay queue runnable --rebuild` does. */
		rebuild?: boolean;
		signal?: AbortSignal;
	}): Promise<RunnableAnswer> {
		const pending = this.making.get(input.queueDir);
		if (pending) return pending;
		const made = this.find(input).finally(() => this.making.delete(input.queueDir));
		this.making.set(input.queueDir, made);
		return made;
	}

	private async find(input: Parameters<RunnableSnapshots["runnableFor"]>[0]): Promise<RunnableAnswer> {
		const { repo, commit, queueDir, projectKey } = input;
		const log = this.options.log;
		const saved = readSnapshotRecord(queueDir);
		let files = await setupFingerprint(repo, commit, saved?.workingDirectory);
		let setup: MachinesSetup | undefined;
		let stale: string | undefined;
		if (saved && !input.rebuild) {
			const changed = staleReason(saved, files);
			if (changed) {
				stale = changed;
			} else {
				if (saved.snapshotId) {
					setup = await this.options.machines({ repo, queueDir, projectKey });
					stale = "machines" in setup ? staleReason(saved, files, setup.machines) : undefined;
				}
				if (!stale) return { runnable: runnableOf(saved), record: saved, reused: true, made: false, costUsd: 0 };
			}
			log?.(`this repository's runnable snapshot is made again: ${stale}`);
		}
		setup ??= await this.options.machines({ repo, queueDir, projectKey });
		if ("unavailable" in setup) {
			return {
				runnable: { ok: false, checks: [], why: setup.unavailable },
				...(saved ? { record: saved } : {}),
				reused: false,
				made: false,
				...(stale ? { stale } : {}),
				costUsd: 0,
			};
		}
		const machines = setup.machines;
		const fromBlueprint = await blueprintRecipe(repo);
		if (fromBlueprint.note) log?.(fromBlueprint.note);
		let checkout: string | undefined;
		try {
			let recipe = fromBlueprint.recipe;
			if (!recipe) {
				checkout = join(queueDir, "worktrees", `understand-${randomBytes(3).toString("hex")}`);
				await mkdir(join(queueDir, "worktrees"), { recursive: true });
				await addDetachedWorktree(repo, checkout, commit);
				recipe = await detectedRecipe(checkout);
			}
			if (recipe.workingDirectory !== saved?.workingDirectory) {
				files = await setupFingerprint(repo, commit, recipe.workingDirectory);
			}
			const made = await makeSnapshot(
				{ commit, recipe, files, contextDir: checkout ?? repo, ...(input.signal ? { signal: input.signal } : {}) },
				{
					machines,
					...(this.options.model ? { model: this.options.model } : {}),
					budgetLeftUsd: input.budgetLeftUsd,
					...(log ? { log } : {}),
					...(this.options.now ? { now: this.options.now } : {}),
				},
			);
			if ("trouble" in made) {
				log?.(`this repository's runnable snapshot could not be made: ${made.trouble}`);
				return {
					runnable: { ok: false, checks: [], why: made.trouble },
					...(saved ? { record: saved } : {}),
					reused: false,
					made: false,
					...(stale ? { stale } : {}),
					costUsd: made.costUsd,
				};
			}
			writeSnapshotRecord(queueDir, made.record);
			return {
				runnable: runnableOf(made.record),
				record: made.record,
				reused: false,
				made: true,
				...(stale ? { stale } : {}),
				costUsd: made.record.costUsd,
			};
		} finally {
			if (checkout) await removeWorktree(repo, checkout).catch(() => undefined);
		}
	}
}

/** `npm ci, then npm test, npm run lint`, with any system packages first. */
export function describeRecipe(recipe: Recipe): string {
	const packages = systemPackagesCommand(recipe.systemPackages) ? [`apt-get ${recipe.systemPackages.join(" ")}`] : [];
	const setup = [...packages, ...recipe.setup];
	return `${setup.length > 0 ? `${setup.join(", ")}, then ` : ""}${recipe.checks.join(", ")}`;
}

function tryOf(recipe: Recipe, result: Extract<MachineTry, { state: "tried" }>): SnapshotTry {
	return {
		systemPackages: [...recipe.systemPackages],
		setup: [...recipe.setup],
		checks: [...recipe.checks],
		...(result.setupFailed ? { setupFailed: triedOf(result.setupFailed) } : {}),
		checkRuns: result.checks.map(triedOf),
	};
}

function triedOf(run: MachineRun): TriedCommand {
	const passed = passedRun(run);
	return {
		command: run.command,
		passed,
		outcome: passed ? "passed" : outcomeOf(run),
		durationMs: run.durationMs,
		...(passed ? {} : { output: run.output.trimEnd().slice(-KEPT_OUTPUT_CHARS) }),
	};
}

function passedRun(run: MachineRun): boolean {
	return run.exitCode === 0 && !run.timedOut;
}

function firstFailed(runs: readonly MachineRun[]): MachineRun | undefined {
	return runs.find((run) => !passedRun(run));
}

/** More of it passed: the setup counts first, then each check. */
function score(result: Extract<MachineTry, { state: "tried" }>): number {
	return result.setupFailed ? 0 : 1 + result.checks.filter(passedRun).length;
}

function whyNot(result: Extract<MachineTry, { state: "tried" }>): string {
	if (result.setupFailed) {
		return `its setup failed in a clean machine: \`${result.setupFailed.command}\` ended with ${outcomeOf(result.setupFailed)}`;
	}
	const failed = result.checks.filter((run) => !passedRun(run));
	return `none of its checks pass in a clean machine: ${failed.map((run) => `\`${run.command}\` ended with ${outcomeOf(run)}`).join("; ")}`;
}

function same(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((item, index) => item === right[index]);
}

function listOf(items: readonly string[]): string {
	return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
