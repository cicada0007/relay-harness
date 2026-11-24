/**
 * THE RUNNABLE SNAPSHOT (D-100): whether a repository's own checks run in a clean machine, found once per repository
 * and kept until what decides it changes.
 *
 * In a mined set of 150 real repositories, 46 could not run their own tests in a clean machine. Every arm and every
 * check depends on the repository running, so Understand finds out once:
 *
 * 1. **The recipe.** The blueprint's commands, or what setup's detection reads in the repository's files (`recipe.ts`).
 * 2. **One try in a clean machine.** The setup, a snapshot of the machine with it done, then each check once in a fresh
 *    machine from that snapshot (`machines.ts`): in the person's own E2B account when their key is set here, otherwise
 *    in Relay's sandboxes for a signed-in machine whose plan includes them.
 * 3. **What only this machine gives.** A check that failed there and needs the person's environment (`relay env`), the
 *    blueprint's secrets or its services is tried once more where the queue runs it, in a clean checkout here with
 *    those (`here.ts`). One that passes here is kept, and says so.
 * 4. **One repair.** When the setup or a check failed (and did not pass here), the fast model reads the failing
 *    command's output and may change the system packages, the setup or the checks. Its proposal is held to setup's
 *    guard (REPO-02, REPO-05): no command of its own may be one that cannot fail, that skips tests, or that fetches and
 *    runs a package, and every check that passed stays. It is tried once more in a fresh machine, and kept only when
 *    more of it passed.
 * 5. **The verdict.** Runnable when the setup passed and at least one check did. The checks that passed are the clean
 *    checks every arm gets; one that failed is left out with its reason, as setup leaves out a command that fails today
 *    (D-09). Not runnable says why in plain words, and the task still runs: its arms just get no clean checks.
 *
 * The record is kept beside the queue, in `runnable.json`: the commands, the snapshot's id and whose sandboxes made it,
 * the ids of what decides the recipe (its files, and the setup the blueprint gives), every try, what it cost (measured,
 * or marked as an estimate), and when; never a value of the person's environment or the blueprint's secrets. It is
 * reused while what decides it is unchanged and the snapshot is still kept. A snapshot made in Relay's sandboxes is made
 * again in the person's own account once their E2B key is set here, so attempts can start from it. A repository keeps
 * at most one older snapshot: the one before goes, deleted in the person's E2B account (Relay's sandbox service manages
 * its own). Trouble with the sandboxes themselves is never kept, so the next task tries again.
 *
 * Amended 30 Oct 2026 (E6, the red-main baseline): each check that failed in the clean machine keeps the tests its
 * output says failed (`baseline`), on the commit tried, which the meta-harness reads before any arm starts (T22); a
 * check that failed only tests the blueprint allows (`allowed_failures`) passes, and the record says which.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	addDetachedWorktree,
	BLUEPRINT_PATH,
	commandSucceeded,
	failingTestNames,
	guardProposal,
	narrowingReason,
	onlyAllowedFailures,
	removeWorktree,
} from "@relay/supervisor";
import { writeFileAtomicSync } from "../../../utils/atomic-write.js";
import type { BaselineFailure, Runnable } from "../types.js";
import type { HereChecks, HereRun } from "./here.js";
import {
	type CleanMachines,
	isPackageName,
	type MachineRun,
	type MachinesSetup,
	type MachineTry,
	placeWords,
	type SandboxOwner,
	systemPackagesCommand,
} from "./machines.js";
import { MAX_SYSTEM_PACKAGES, type ModelReply, outcomeOf, type RepairAnswer, type UnderstandModel } from "./model.js";
import { blueprintRecipe, changedSetupFiles, detectedRecipe, type Recipe, setupFingerprint } from "./recipe.js";

/** The record's file, in the queue's folder. */
export const RUNNABLE_FILE = "runnable.json";
/**
 * Bumped when how a snapshot is made changes, so older records are made again. 2: Relay's sandboxes, the checks tried
 * here, the measured cost, the older snapshot, and the blueprint fingerprinted by the setup it gives (25 Oct 2026).
 */
export const SNAPSHOT_RECIPE = 2;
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
	/** The checks that failed in the clean machine and were tried once more on this machine, with what it gave them. */
	hereRuns?: (TriedCommand & { gives: string })[];
	/** The repair's reason, for the try that came from one. */
	repair?: string;
}

/** What the clean machines used, and whether any of it is an estimate. */
export interface MachinesUsed {
	/** Dollars, for sandboxes in the person's own E2B account. Relay's sandboxes cost the plan's minutes instead. */
	usd: number;
	/** Minutes of Relay's sandboxes, as its service booked each check, with a build's (which it does not report) timed here. */
	minutes?: number;
	/**
	 * True when part of it is an estimate: a machine whose size E2B did not report (E2B's base size was assumed), or a
	 * template build's minutes in Relay's sandboxes. False when it is the sizes E2B reported for as long as each machine
	 * ran, at E2B's published prices, or the minutes Relay's service booked.
	 */
	estimated: boolean;
}

/** An older snapshot of the repository, still kept. */
export interface OlderSnapshot {
	snapshotId: string;
	sandboxes: SandboxOwner;
	/** When its record was made. */
	at: string;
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
	/** The checks that passed: the clean checks every arm gets. */
	checks: string[];
	/** The checks that failed, with why. */
	leftOut: { command: string; why: string }[];
	workingDirectory?: string;
	/** The E2B snapshot every arm and check starts from, once the setup passed. */
	snapshotId?: string;
	from: Recipe["from"];
	/** What the recipe was read from. */
	read: string;
	/** The id of each file that decides the recipe, at `commit`, and of the setup the main checkout's blueprint gives. */
	files: Record<string, string>;
	/** The kept try is the repair's. */
	repaired: boolean;
	tries: SnapshotTry[];
	/** What making it cost in dollars: the clean machines in the person's own account and the repair's model call. */
	costUsd: number;
	/** Whose E2B sandboxes it was tried in. Unsaid in a record made before Relay's sandboxes were used: the person's own. */
	sandboxes?: SandboxOwner;
	/** What the clean machines used. */
	machines?: MachinesUsed;
	/** The checks among `checks` that passed only on this machine, each with what this machine gave it. */
	ranHere?: { command: string; gives: string }[];
	/** The names of the person's variables (`relay env`) those checks got. Never a value. */
	envNames?: string[];
	/** The one older snapshot of this repository still kept. */
	older?: OlderSnapshot;
	/**
	 * E6 (D-100's amendment of 30 Oct 2026): the red-main baseline. Each check that failed on `commit` in the clean
	 * machine, with the tests its output says failed (allowed ones left out). Absent when none did, or none named its
	 * failed tests.
	 */
	baseline?: BaselineFailure[];
	/** E6: the checks that passed only because every test they failed is one the blueprint allows, with those tests. */
	allowedFailures?: { command: string; tests: string[] }[];
}

/**
 * The record as the meta-harness's parts see it. System packages are only ever installed in the snapshot. A snapshot in
 * Relay's sandboxes is not one an attempt can start from (queue tasks work in E2B only with the person's key), so it is
 * not handed on.
 */
export function runnableOf(record: SnapshotRecord): Runnable {
	const startable = record.ok && record.snapshotId && record.sandboxes !== "relay";
	return {
		ok: record.ok,
		...(startable ? { snapshotId: record.snapshotId } : {}),
		checks: record.ok ? [...record.checks] : [],
		...(record.why ? { why: record.why } : {}),
		...(record.ok ? { setup: [...record.setup] } : {}),
		...(record.workingDirectory ? { workingDirectory: record.workingDirectory } : {}),
		...(record.baseline && record.baseline.length > 0
			? { baseline: record.baseline.map((each) => ({ ...each, failing: [...each.failing] })) }
			: {}),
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

/** How a changed path reads in a reason: the blueprint by what it gives. */
function changedWords(path: string): string {
	return path === BLUEPRINT_PATH ? `the blueprint's setup or checks (${BLUEPRINT_PATH})` : path;
}

/** Why a record cannot be reused now, or undefined when it can. */
export function staleReason(
	record: SnapshotRecord,
	files: Record<string, string>,
	machines?: Pick<CleanMachines, "hasSnapshot" | "sandboxes">,
): string | undefined {
	if (record.recipe !== SNAPSHOT_RECIPE) return "it was made by an older Relay";
	const changed = changedSetupFiles(record.files, files).map(changedWords);
	if (changed.length > 0) {
		return `${listOf(changed.slice(0, 4))}${changed.length > 4 ? ` and ${changed.length - 4} more` : ""} changed since it was made`;
	}
	if (record.ok && record.sandboxes === "relay" && machines && (machines.sandboxes ?? "own") === "own") {
		return "it was tried in Relay's sandboxes, and your own E2B key is set here now, so attempts can start from a snapshot in your account";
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
	/** Where a check that needs what only this machine gives is tried once more. Absent, such a check is left out. */
	here?: HereChecks;
	/** Absent, or unable to answer, and nothing is repaired. */
	model?: UnderstandModel;
	/** What may still be spent; the repair is asked only when REPAIR_RESERVE_USD is left. */
	budgetLeftUsd: number;
	log?: (line: string) => void;
	now?: () => number;
}

/** A record made, or trouble with the machines themselves, which says nothing about the repository. */
export type MadeSnapshot = { record: SnapshotRecord } | { trouble: string; costUsd: number };

/** A try in the clean machine, with its checks tried once more on this machine. */
interface Tried {
	result: Extract<MachineTry, { state: "tried" }>;
	/** By command: the checks tried here, each with what this machine gave it. */
	here: Map<string, HereRun & { gives: string }>;
}

/** Tries the recipe in a clean machine, repairs it once when it fails, and says whether the repository runs. */
export async function makeSnapshot(input: MakeSnapshotInput, deps: MakeSnapshotDeps): Promise<MadeSnapshot> {
	const { recipe, signal } = input;
	const log = deps.log;
	const now = deps.now ?? Date.now;
	const sandboxes = deps.machines.sandboxes ?? "own";
	const base = {
		version: 1 as const,
		recipe: SNAPSHOT_RECIPE,
		commit: input.commit,
		...(recipe.workingDirectory ? { workingDirectory: recipe.workingDirectory } : {}),
		from: recipe.from,
		read: recipe.read,
		files: input.files,
		sandboxes,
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
				machines: { usd: 0, ...(sandboxes === "relay" ? { minutes: 0 } : {}), estimated: false },
			},
		};
	}
	log?.(`trying this repository's setup and checks in ${placeWords(sandboxes)}: ${describeRecipe(recipe)}`);
	const used: MachinesUsed = { usd: 0, ...(sandboxes === "relay" ? { minutes: 0 } : {}), estimated: false };
	const count = (tried: MachineTry) => {
		used.usd += tried.costUsd;
		if (used.minutes !== undefined) used.minutes += tried.minutes ?? 0;
		if (tried.estimated) used.estimated = true;
	};
	let modelUsd = 0;
	const first = markAllowed(
		await deps.machines.tryRecipe({ commit: input.commit, recipe, ...(signal ? { signal } : {}) }),
		recipe,
	);
	count(first);
	if (first.state === "trouble") return { trouble: first.why, costUsd: roundUsd(used.usd) };
	const hereCache = new Map<string, HereRun>();
	const firstTried: Tried = { result: first, here: await tryHere(input, recipe, first, deps, hereCache) };
	const tries: SnapshotTry[] = [tryOf(recipe, firstTried)];
	let kept: { recipe: Recipe; tried: Tried; repaired: boolean } = { recipe, tried: firstTried, repaired: false };
	const firstCheckFailure = first.checks.find((run) => !passedRun(run) && !passedHere(firstTried, run.command));
	const firstFailure = first.setupFailed
		? { stage: "setup" as const, run: first.setupFailed }
		: firstCheckFailure
			? { stage: "check" as const, run: firstCheckFailure }
			: undefined;
	if (firstFailure) {
		log?.(`\`${firstFailure.run.command}\` failed in the clean machine (${outcomeOf(firstFailure.run)})`);
		const repaired = await repairOnce(
			{ ...input, failure: firstFailure, first: firstTried },
			{ ...deps, budgetLeftUsd: deps.budgetLeftUsd - used.usd },
		);
		modelUsd += repaired.costUsd;
		if (repaired.recipe) {
			log?.(`trying the repaired setup in a fresh clean machine: ${describeRecipe(repaired.recipe)}`);
			const second = markAllowed(
				await deps.machines.tryRecipe({
					commit: input.commit,
					recipe: repaired.recipe,
					...(signal ? { signal } : {}),
				}),
				repaired.recipe,
			);
			count(second);
			if (second.state === "trouble") {
				log?.(`the repaired setup could not be tried: ${second.why}`);
			} else {
				const secondTried: Tried = {
					result: second,
					here: await tryHere(input, repaired.recipe, second, deps, hereCache),
				};
				tries.push({ ...tryOf(repaired.recipe, secondTried), repair: repaired.because });
				if (score(secondTried) > score(firstTried)) {
					kept = { recipe: repaired.recipe, tried: secondTried, repaired: true };
				} else {
					log?.("the repair did not make more of it pass, so the first try stands");
				}
			}
		}
	}
	const { result, here } = kept.tried;
	const order = result.setupFailed ? [] : result.checks;
	const passed = order
		.filter((run) => passedRun(run) || passedHere(kept.tried, run.command))
		.map((run) => run.command);
	const failed = order.filter((run) => !passed.includes(run.command));
	const ranHere = order
		.filter((run) => !passedRun(run) && passedHere(kept.tried, run.command))
		.map((run) => ({ command: run.command, gives: here.get(run.command)?.gives ?? "" }));
	const ok = !result.setupFailed && passed.length > 0;
	const envNames = deps.here && here.size > 0 ? deps.here.envNames : [];
	// E6: the red-main baseline, the tests each failed check failed on this commit, and what allowed ones let pass.
	const baseline: BaselineFailure[] = failed.flatMap((run) => {
		const failing = failingTestNames(run.output);
		return failing ? [{ command: run.command, commit: input.commit, failing }] : [];
	});
	const allowedPassed = order
		.filter((run) => run.allowed && run.allowed.length > 0)
		.map((run) => ({ command: run.command, tests: [...(run.allowed ?? [])] }));
	const record: SnapshotRecord = {
		...base,
		at: new Date(now()).toISOString(),
		ok,
		...(ok ? {} : { why: whyNot(kept.tried) }),
		systemPackages: [...kept.recipe.systemPackages],
		setup: [...kept.recipe.setup],
		checks: passed,
		leftOut: failed.map((run) => ({ command: run.command, why: leftOutWhy(run, here.get(run.command)) })),
		...(ok && result.snapshotId ? { snapshotId: result.snapshotId } : {}),
		repaired: kept.repaired,
		tries,
		costUsd: roundUsd(used.usd + modelUsd),
		machines: { ...used, usd: roundUsd(used.usd) },
		...(ranHere.length > 0 ? { ranHere } : {}),
		...(envNames.length > 0 ? { envNames: [...envNames] } : {}),
		...(baseline.length > 0 ? { baseline } : {}),
		...(allowedPassed.length > 0 ? { allowedFailures: allowedPassed } : {}),
	};
	const onlyHere = ranHere.length > 0 ? `, ${ranHere.length} of them only on this machine` : "";
	log?.(
		ok
			? `this repository runs in a clean machine: ${passed.length} of ${kept.recipe.checks.length} checks pass there${onlyHere}${record.snapshotId ? ` (snapshot ${record.snapshotId})` : ""}`
			: `this repository does not run in a clean machine: ${record.why}`,
	);
	return { record };
}

/**
 * The checks of a try that failed in the clean machine and need what only this machine gives, tried once more here.
 * A check already tried here with the same setup is not run again.
 */
async function tryHere(
	input: MakeSnapshotInput,
	recipe: Recipe,
	result: Extract<MachineTry, { state: "tried" }>,
	deps: MakeSnapshotDeps,
	cache: Map<string, HereRun>,
): Promise<Map<string, HereRun & { gives: string }>> {
	const tried = new Map<string, HereRun & { gives: string }>();
	const here = deps.here;
	if (!here || result.setupFailed) return tried;
	const wanted = result.checks.flatMap((run) => {
		if (passedRun(run)) return [];
		const gives = here.gives(recipe, run.command);
		return gives ? [{ command: run.command, gives }] : [];
	});
	if (wanted.length === 0) return tried;
	const keyOf = (command: string) =>
		JSON.stringify([recipe.setup, recipe.workingDirectory ?? "", recipe.services ?? [], command]);
	const fresh = wanted.filter((check) => !cache.has(keyOf(check.command)));
	if (fresh.length > 0) {
		deps.log?.(
			`trying ${listOf(fresh.map((check) => `\`${check.command}\``))} once more in a clean checkout on this machine, with ${fresh[0]?.gives}: a clean machine never gets them`,
		);
		const runs = await here.run({
			commit: input.commit,
			recipe,
			checks: fresh.map((check) => check.command),
			...(input.signal ? { signal: input.signal } : {}),
		});
		for (const run of runs) cache.set(keyOf(run.command), run);
	}
	for (const check of wanted) {
		const run = cache.get(keyOf(check.command));
		if (run) tried.set(check.command, { ...run, gives: check.gives });
	}
	return tried;
}

/** The one repair: the model's proposal, held to setup's guard, as the recipe to try next; or nothing, with why. */
async function repairOnce(
	input: MakeSnapshotInput & {
		failure: { stage: "setup" | "check"; run: MachineRun };
		first: Tried;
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
	const checks = input.first.result.checks;
	const passed = checks
		.filter((run) => passedRun(run) || passedHere(input.first, run.command))
		.map((run) => run.command);
	const alsoFailed = checks.filter((run) => !passed.includes(run.command) && run !== input.failure.run);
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

/** Each repository's runnable snapshot: reused while what decides its recipe is unchanged, made again when it changes. */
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
		const { machines, here } = setup;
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
					...(here ? { here } : {}),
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
			const { record, drop } = withOlder(made.record, saved);
			writeSnapshotRecord(queueDir, record);
			await this.drop(machines, drop);
			return {
				runnable: runnableOf(record),
				record,
				reused: false,
				made: true,
				...(stale ? { stale } : {}),
				costUsd: record.costUsd,
			};
		} finally {
			if (checkout) await removeWorktree(repo, checkout).catch(() => undefined);
		}
	}

	/**
	 * Deletes the snapshots a repository no longer keeps, through the sandbox code, when the person's own key made them
	 * and is set here. Relay's sandbox service manages its own, so none of those is touched.
	 */
	private async drop(machines: CleanMachines, gone: readonly OlderSnapshot[]): Promise<void> {
		const log = this.options.log;
		for (const snapshot of gone) {
			if (snapshot.sandboxes === "relay") continue;
			if ((machines.sandboxes ?? "own") !== "own" || !machines.dropSnapshot) {
				log?.(
					`the older snapshot ${snapshot.snapshotId} stays in your E2B account: no E2B key is set here to delete it with`,
				);
				continue;
			}
			try {
				await machines.dropSnapshot(snapshot.snapshotId);
				log?.(`deleted the older snapshot ${snapshot.snapshotId} from your E2B account`);
			} catch (error) {
				log?.(
					`could not delete the older snapshot ${snapshot.snapshotId} from your E2B account: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}
}

/**
 * The new record with the one older snapshot it keeps, and the snapshots to delete: of the repository's snapshots
 * before this one (the last record's, then the one it kept), the newest that is not the new one stays as `older`, and
 * the rest go.
 */
export function withOlder(
	record: SnapshotRecord,
	saved: SnapshotRecord | undefined,
): { record: SnapshotRecord; drop: OlderSnapshot[] } {
	const before: OlderSnapshot[] = [];
	if (saved?.snapshotId) {
		before.push({ snapshotId: saved.snapshotId, sandboxes: saved.sandboxes ?? "own", at: saved.at });
	}
	if (saved?.older) before.push(saved.older);
	const seen = new Set(record.snapshotId ? [record.snapshotId] : []);
	const others = before.filter((snapshot) => {
		if (seen.has(snapshot.snapshotId)) return false;
		seen.add(snapshot.snapshotId);
		return true;
	});
	const [older, ...drop] = others;
	return { record: older ? { ...record, older } : record, drop };
}

/** `npm ci, then npm test, npm run lint`, with any system packages first. */
export function describeRecipe(recipe: Recipe): string {
	const packages = systemPackagesCommand(recipe.systemPackages) ? [`apt-get ${recipe.systemPackages.join(" ")}`] : [];
	const setup = [...packages, ...recipe.setup];
	return `${setup.length > 0 ? `${setup.join(", ")}, then ` : ""}${recipe.checks.join(", ")}`;
}

function tryOf(recipe: Recipe, tried: Tried): SnapshotTry {
	const { result, here } = tried;
	const hereRuns = [...here.values()].map((run) => ({ ...triedOf(run), gives: run.gives }));
	return {
		systemPackages: [...recipe.systemPackages],
		setup: [...recipe.setup],
		checks: [...recipe.checks],
		...(result.setupFailed ? { setupFailed: triedOf(result.setupFailed) } : {}),
		checkRuns: result.checks.map(triedOf),
		...(hereRuns.length > 0 ? { hereRuns } : {}),
	};
}

function triedOf(run: MachineRun | HereRun): TriedCommand {
	const passed = passedRun(run);
	const notRun = "notRun" in run ? run.notRun : undefined;
	return {
		command: run.command,
		passed,
		outcome: passed ? "passed" : (notRun ?? outcomeOf(run)),
		durationMs: run.durationMs,
		...(passed || !run.output ? {} : { output: run.output.trimEnd().slice(-KEPT_OUTPUT_CHARS) }),
	};
}

function passedRun(run: MachineRun): boolean {
	return commandSucceeded(run) || (run.allowed !== undefined && run.allowed.length > 0);
}

/** E6: a try's checks, each that failed only tests the recipe allows marked so (`MachineRun.allowed`). */
function markAllowed(tried: MachineTry, recipe: Recipe): MachineTry {
	if (tried.state !== "tried" || !recipe.allowedFailures || recipe.allowedFailures.length === 0) return tried;
	return {
		...tried,
		checks: tried.checks.map((run) => {
			const only = onlyAllowedFailures(run, recipe.allowedFailures);
			return only ? { ...run, allowed: only } : run;
		}),
	};
}

function passedHere(tried: Tried, command: string): boolean {
	const run = tried.here.get(command);
	return run !== undefined && passedRun(run);
}

/** Why a check is left out: how it ended in the clean machine, and here when it was tried here too. */
function leftOutWhy(run: MachineRun, here: (HereRun & { gives: string }) | undefined): string {
	const clean = `${outcomeOf(run)} in a clean machine`;
	return here ? `${clean}, and ${hereClause(here)}` : clean;
}

/** How a check tried here ended: `exit 1 on this machine with ...`, or why it could not be tried here. */
function hereClause(here: HereRun & { gives: string }): string {
	return here.notRun
		? `it could not be tried on this machine: ${here.notRun}`
		: `${outcomeOf(here)} on this machine with ${here.gives}`;
}

/** More of it passed: the setup counts first, then each check, here or in the clean machine. */
function score(tried: Tried): number {
	const { result } = tried;
	if (result.setupFailed) return 0;
	return 1 + result.checks.filter((run) => passedRun(run) || passedHere(tried, run.command)).length;
}

function whyNot(tried: Tried): string {
	const { result } = tried;
	if (result.setupFailed) {
		return `its setup failed in a clean machine: \`${result.setupFailed.command}\` ended with ${outcomeOf(result.setupFailed)}`;
	}
	const failed = result.checks.filter((run) => !passedRun(run));
	return `none of its checks pass in a clean machine: ${failed
		.map((run) => {
			const here = tried.here.get(run.command);
			return `\`${run.command}\` ended with ${outcomeOf(run)}${here ? `, and ${hereClause(here)}` : ""}`;
		})
		.join("; ")}`;
}

function same(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((item, index) => item === right[index]);
}

function listOf(items: readonly string[]): string {
	return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function roundUsd(value: number): number {
	return Math.round(value * 1e6) / 1e6;
}
