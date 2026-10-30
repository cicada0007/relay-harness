/**
 * UNDERSTAND (D-100): the meta-harness's first part. Before any arm starts, it says what kind of task it is, how hard,
 * and whether the repository's own checks run in a clean machine, each with its reason in plain words.
 *
 * - **Kind and difficulty** come from plain rules first (`rules.ts`): what routing already knows of the task (the
 *   planner's profile, D-46), the request's words, and the area it touches in the repository. Only what the rules are
 *   not sure of is asked of the fast model, in one call, and only while the task's budget has room for it.
 * - **Languages and size** (amended 25 Oct 2026, round 3; `repo-shape.ts`): the repository's main languages and how
 *   big it is, from its tracked files at the task's commit, vendored and generated folders left out, bucketed by
 *   relay.arch's `router.repoSizes`. The router chooses and learns by them (D-101).
 * - **Runnable** comes from the repository's runnable snapshot (`snapshot.ts`), made once per repository in a clean E2B
 *   machine (the person's own account when their key is set here, otherwise Relay's sandboxes for a signed-in machine
 *   whose plan includes them) and reused until what decides its setup changes. A check that needs the person's
 *   environment, the blueprint's secrets or its services is tried once more on this machine with them. A repository
 *   that cannot be made runnable still has its task worked: its arms just get no clean checks.
 * - **The contract** (amended 30 Oct 2026, E4; `contract.ts`, `understanding.ts`): what done means, R1 to Rn, each
 *   requirement the request does not state marked inferred with the file and line that shows it, what was assumed, the
 *   earlier tasks of the same kind here and the accepted lessons that bear on it. Written once on the verifier's tier
 *   and kept beside the queue, so the task's card shows it before any arm starts and the person can edit it; the
 *   verifier then holds every attempt to the same list (D-99).
 *
 * What it spent (the model call, the clean machines and the repair) is `costUsd`, counted against the task's budget.
 * Understand never throws for its own trouble: a rule that cannot read the repository, a model that cannot be asked or
 * a machine that cannot be had each leave their part to the plain answer, and say so.
 *
 * THE SWITCH: `RELAY_META_UNDERSTAND` (`switch.ts`). Off, `understandFor` gives the stand-in, which sizes nothing,
 * starts no machine and writes nothing.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { QueueStore, queueDirFor, type Task } from "@relay/supervisor";
import type { Slots } from "../../../utils/slot-pool.js";
import { relayArch } from "../../arch/arch.js";
import type { RelayArch } from "../../arch/schema.js";
import { environmentFor } from "../../connections/environment.js";
import type { ModelRegistry } from "../../model-registry.js";
import type { PlanState } from "../../relay-account/plan.js";
import { relaySandboxAccess } from "../../sandbox/relay-sandboxes.js";
import type { SettingsManager } from "../../settings-manager.js";
import { lessonsForArms } from "../lessons/arms.js";
import type { MetaTask, RequirementSpec, TaskDifficulty, TaskKind, TaskProfile, Understand } from "../types.js";
import { verifyRules } from "../verify/switch.js";
import { type ContractAnswer, contractFiles, requirementsFromCriteria } from "./contract.js";
import { queueChecksHere } from "./here.js";
import { type MachinesSetup, openE2BMachines } from "./machines.js";
import { type ClassifyAnswer, fastTierModel, type ModelReply, type UnderstandModel } from "./model.js";
import { gitRepoFacts } from "./repo-facts.js";
import { type RepoShape, repoShape } from "./repo-shape.js";
import {
	difficultyByRules,
	kindByRules,
	type RepoFacts,
	type RuleHints,
	type TouchedArea,
	touchedArea,
} from "./rules.js";
import { type RunnableAnswer, RunnableSnapshots } from "./snapshot.js";
import { UNDERSTAND_ENV, understandEnabled } from "./switch.js";
import {
	LESSON_FILES,
	lessonsIn,
	readUnderstanding,
	relevantLessons,
	type StoredUnderstanding,
	saveUnderstanding,
	similarTasks,
} from "./understanding.js";

/** What the classify call needs left of the task's budget before it is asked. */
export const CLASSIFY_RESERVE_USD = 0.02;

/**
 * What the requirements call needs left of the task's budget before it is asked (E4): it runs on the verifier's tier
 * and is shown the files the request touches.
 */
export const CONTRACT_RESERVE_USD = 0.1;

/** The most repositories' languages and sizes one Understand keeps, by commit, so tasks at one commit read git once. */
const SHAPES_KEPT = 32;

export interface UnderstandOptions {
	/** Where every repository's queue lives: `<agentDir>/supervisor`. The snapshot's record is kept in the queue's folder. */
	supervisorHome: string;
	/** The queue's own copy of the task, for its planner profile. Read from the queue's file unless given. */
	queueTask?: (task: MetaTask, queueDir: string) => Promise<Task | undefined>;
	/** What the rules read of the repository. Git at the task's commit unless given. */
	facts?: (task: MetaTask) => RepoFacts;
	/** The fast model. Absent, the rules' answer stands and nothing is repaired. */
	model?: UnderstandModel;
	/** Where recipes are tried, or why they cannot be here. */
	machines: (input: { repo: string; queueDir: string; projectKey: string }) => Promise<MachinesSetup>;
	log?: (line: string) => void;
	now?: () => number;
	signal?: AbortSignal;
	/** The relay.arch whose `router.repoSizes` sizes the repository. The one this Relay was built with unless given. */
	arch?: RelayArch;
}

/**
 * Understand, with the abort signal of the task it is asked about (D-103): one Understand serves a whole queue run, so
 * tasks of one repository starting together make one snapshot, and each task's own stop stops its own question. A
 * signal given here takes the place of `UnderstandOptions.signal`. It is an `Understand` too.
 */
export type UnderstandWithSignal = (task: MetaTask, signal?: AbortSignal) => Promise<TaskProfile>;

/** Understand, as the meta-harness calls it. */
export function createUnderstand(options: UnderstandOptions): UnderstandWithSignal {
	// One maker per process, so two tasks of one repository starting together make one snapshot.
	const snapshots = new RunnableSnapshots({
		machines: options.machines,
		...(options.model ? { model: options.model } : {}),
		...(options.log ? { log: options.log } : {}),
		...(options.now ? { now: options.now } : {}),
	});
	// What git said of a repository at a commit does not change, so tasks of one commit read it once (round 3).
	const shapes = new Map<string, Promise<RepoShape>>();
	const shapeOf = (task: MetaTask, facts: RepoFacts): Promise<RepoShape> => {
		const edges = (options.arch ?? relayArch()).router?.repoSizes;
		if (options.facts) return repoShape(facts, edges);
		const key = `${task.repoDir}\0${task.baseCommit}`;
		let shape = shapes.get(key);
		if (!shape) {
			shape = repoShape(facts, edges);
			// One that failed is asked again by the next task.
			shape.catch(() => shapes.delete(key));
			shapes.set(key, shape);
			for (const old of shapes.keys()) {
				if (shapes.size <= SHAPES_KEPT) break;
				shapes.delete(old);
			}
		}
		return shape;
	};
	return async (task, taskSignal) => {
		const signal = taskSignal ?? options.signal;
		const queueDir = queueDirOf(options.supervisorHome, task.projectKey);
		const queued = await (options.queueTask ?? readQueueTask)(task, queueDir).catch(() => undefined);
		const hints: RuleHints = {
			...(queued?.profile ? { profile: queued.profile } : {}),
			...(queued?.fixes ? { fixesCheck: queued.fixes.command } : {}),
		};
		const kind = kindByRules(task.request, hints);
		const facts = options.facts?.(task) ?? gitRepoFacts(task.repoDir, task.baseCommit);
		const difficulty = await difficultyByRules(task.request, kind.value, facts, hints).catch(() => ({
			value: "medium" as TaskDifficulty,
			sure: false,
			why: "the repository could not be read",
		}));
		// Amended 25 Oct 2026 (round 3): what the repository is written in and how big it is, for the router.
		const shape: RepoShape | { trouble: string } = await shapeOf(task, facts).catch((error: unknown) => ({
			trouble: error instanceof Error ? error.message : String(error),
		}));
		let spent = 0;
		let kindValue: TaskKind = kind.value;
		let difficultyValue: TaskDifficulty = difficulty.value;
		let kindWhy = kind.why;
		let difficultyWhy = difficulty.why;
		if (!kind.sure || !difficulty.sure) {
			const unsure = !kind.sure && !difficulty.sure ? "kind and difficulty" : !kind.sure ? "kind" : "difficulty";
			const skip = !options.model
				? "there is no model to ask"
				: task.budgetUsd - spent < CLASSIFY_RESERVE_USD
					? "the task's budget leaves nothing for a model call"
					: undefined;
			if (skip) {
				const note = `the rules' best guess, since ${skip}`;
				if (!kind.sure) kindWhy = `${kindWhy} (${note})`;
				if (!difficulty.sure) difficultyWhy = `${difficultyWhy} (${note})`;
			} else if (options.model) {
				const reply = await options.model
					.classify(
						{
							request: task.request,
							kind,
							difficulty,
							...("area" in difficulty && difficulty.area ? { area: difficulty.area } : {}),
						},
						signal,
					)
					.catch((error: unknown): ModelReply<ClassifyAnswer> => {
						signal?.throwIfAborted();
						return { error: error instanceof Error ? error.message : String(error), costUsd: 0 };
					});
				spent += reply.costUsd;
				const by = reply.model ? `the fast model (${reply.model})` : "the fast model";
				if (reply.value) {
					const because = reply.value.because ? `: ${reply.value.because}` : "";
					if (!kind.sure) {
						kindValue = reply.value.kind;
						kindWhy = `${by} judged it${because}; the rules were not sure (${kind.why})`;
					}
					if (!difficulty.sure) {
						difficultyValue = reply.value.difficulty;
						difficultyWhy = `${by} judged it${because}; the rules were not sure (${difficulty.why})`;
					}
				} else {
					const note = `the rules' best guess, since ${by} gave no ${unsure}: ${reply.error ?? "no answer"}`;
					if (!kind.sure) kindWhy = `${kindWhy} (${note})`;
					if (!difficulty.sure) difficultyWhy = `${difficultyWhy} (${note})`;
				}
			}
		}
		// Amended 30 Oct 2026 (E4): what done means, R1 to Rn, before any arm starts, kept for the task's card.
		const contract = await writeContract({
			task,
			queueDir,
			kind: kindValue,
			facts,
			area: "area" in difficulty ? difficulty.area : undefined,
			doneCriteria: queued?.doneCriteria ?? [],
			budgetLeftUsd: task.budgetUsd - spent,
			...(options.model ? { model: options.model } : {}),
			...(options.log ? { log: options.log } : {}),
			now: options.now ?? Date.now,
			...(signal ? { signal } : {}),
			max: verifyRules(options.arch ?? relayArch()).maxRequirements,
		});
		spent += contract.costUsd;
		let snapshot: RunnableAnswer;
		try {
			snapshot = await snapshots.runnableFor({
				repo: task.repoDir,
				projectKey: task.projectKey,
				commit: task.baseCommit,
				queueDir,
				budgetLeftUsd: task.budgetUsd - spent,
				...(signal ? { signal } : {}),
			});
		} catch (error) {
			signal?.throwIfAborted();
			snapshot = {
				runnable: {
					ok: false,
					checks: [],
					why: `Relay could not find out: ${error instanceof Error ? error.message : String(error)}`,
				},
				reused: false,
				made: false,
				costUsd: 0,
			};
		}
		spent += snapshot.costUsd;
		const profile: TaskProfile = {
			kind: kindValue,
			difficulty: difficultyValue,
			runnable: snapshot.runnable,
			reason: [
				`Kind ${kindValue}: ${kindWhy}.`,
				`Difficulty ${difficultyValue}: ${difficultyWhy}.`,
				"trouble" in shape ? `Its languages and size could not be read: ${shape.trouble}.` : shape.words,
				runnableReason(snapshot),
				...(contract.words ? [contract.words] : []),
			].join(" "),
			costUsd: roundUsd(spent),
			...("trouble" in shape
				? {}
				: { languages: shape.languages, ...(shape.repoSize ? { repoSize: shape.repoSize } : {}) }),
			...(contract.requirements.length > 0 ? { requirements: contract.requirements } : {}),
			...(contract.assumptions.length > 0 ? { assumptions: contract.assumptions } : {}),
			...(contract.similar ? { similar: contract.similar } : {}),
			...(contract.lessons.length > 0 ? { lessons: contract.lessons } : {}),
		};
		options.log?.(
			`${task.id} understood: ${kindValue}, ${difficultyValue}, ${snapshot.runnable.ok ? "runs in a clean machine" : "no clean checks"}`,
		);
		return profile;
	};
}

/** What `writeContract` is given. */
interface ContractInput {
	task: MetaTask;
	queueDir: string;
	kind: TaskKind;
	facts: RepoFacts;
	area: TouchedArea | undefined;
	doneCriteria: readonly string[];
	budgetLeftUsd: number;
	model?: UnderstandModel;
	max: number;
	log?: (line: string) => void;
	now: () => number;
	signal?: AbortSignal;
}

/** The task's contract as Understand settled it, what it cost, and a sentence for the profile's reason. */
interface Contract {
	requirements: RequirementSpec[];
	assumptions: string[];
	similar?: StoredUnderstanding["similar"];
	lessons: string[];
	costUsd: number;
	words?: string;
}

/**
 * The task's requirements, assumptions, similar tasks and lessons (D-100's amendment of 30 Oct 2026, E4), kept beside
 * the queue for the task's card. A list kept already is reused: the person's edit always, Understand's own while the
 * request is the same. Otherwise the model writes one when the budget has room; without it, the person's own done
 * criteria from the queue stand as the list; failing both there is none, and the verifier writes its own. Never throws:
 * trouble keeping it is logged, and the list still goes to the verifier on the profile.
 */
async function writeContract(input: ContractInput): Promise<Contract> {
	const { task, queueDir } = input;
	const kept = await readUnderstanding(queueDir, task.id).catch(() => undefined);
	const area =
		input.area ?? (await touchedArea(task.request, input.facts).catch((): TouchedArea | undefined => undefined));
	const paths = area?.files ?? [];
	// D-109: the lessons accepted here since the task's commit, or never committed, count as well.
	const lessons = relevantLessons(
		[...new Set([...(await repositoryLessons(input.facts)), ...lessonsForArms(task.repoDir)])],
		task.request,
		paths,
	);
	const similar = similarTasks(queueDir, task.id, input.kind);
	let requirements: RequirementSpec[] = [];
	let assumptions: string[] = [];
	let writtenBy: StoredUnderstanding["writtenBy"] = "understand";
	let model: string | undefined;
	let costUsd = 0;
	let why: string | undefined;
	const reuse =
		kept &&
		kept.requirements.length > 0 &&
		(kept.writtenBy === "person" || kept.request.trim() === task.request.trim());
	if (reuse) {
		requirements = kept.requirements;
		assumptions = kept.assumptions;
		writtenBy = kept.writtenBy;
		if (kept.model) model = kept.model;
	} else {
		const skip = !input.model?.requirements
			? "there is no model to write them"
			: input.budgetLeftUsd < CONTRACT_RESERVE_USD
				? "the task's budget leaves too little for writing them"
				: undefined;
		if (!skip && input.model?.requirements) {
			const files = await contractFiles(area, input.facts);
			const reply = await input.model
				.requirements(
					{
						request: task.request,
						doneCriteria: input.doneCriteria,
						lessons,
						files,
						max: input.max,
					},
					input.signal,
				)
				.catch((error: unknown): ModelReply<ContractAnswer> => {
					input.signal?.throwIfAborted();
					return { error: error instanceof Error ? error.message : String(error), costUsd: 0 };
				});
			costUsd = reply.costUsd;
			if (reply.value && reply.value.requirements.length > 0) {
				requirements = reply.value.requirements;
				assumptions = reply.value.assumptions;
				if (reply.model) model = reply.model;
			} else {
				why = `the model wrote none (${reply.error ?? "it found nothing checkable"})`;
			}
		} else {
			why = skip;
		}
		if (requirements.length === 0 && input.doneCriteria.length > 0) {
			requirements = requirementsFromCriteria(input.doneCriteria, input.max);
			writtenBy = "criteria";
		}
	}
	const understanding: StoredUnderstanding = {
		version: 1,
		taskId: task.id,
		request: task.request,
		baseCommit: task.baseCommit,
		at: new Date(input.now()).toISOString(),
		requirements,
		assumptions,
		...(similar ? { similar } : {}),
		lessons,
		writtenBy,
		...(reuse && kept?.editedAt ? { editedAt: kept.editedAt } : {}),
		...(model ? { model } : {}),
		...(costUsd > 0 ? { costUsd: roundUsd(costUsd) } : {}),
	};
	await saveUnderstanding(queueDir, understanding).catch((error: unknown) => {
		input.log?.(
			`${task.id} could not keep its requirements for its card: ${error instanceof Error ? error.message : String(error)}`,
		);
	});
	const inferred = requirements.filter((requirement) => requirement.inferred);
	const words =
		requirements.length === 0
			? `It wrote no requirements, so the verifier writes its own: ${why ?? "none were found"}.`
			: `${requirements.length === 1 ? "Its requirement" : `Its ${requirements.length} requirements`} ${
					writtenBy === "person"
						? "are the person's, as edited"
						: writtenBy === "criteria"
							? "are the person's own done criteria"
							: reuse
								? "were written for this request before"
								: "were written before any arm started"
				}${inferred.length > 0 ? `, ${inferred.length} inferred from ${inferred.map((requirement) => requirement.inferred?.source).join(", ")}` : ""}.`;
	if (requirements.length > 0) {
		input.log?.(
			`${task.id} requirements: ${requirements.map((requirement) => requirement.id).join(", ")}${inferred.length > 0 ? ` (${inferred.length} inferred)` : ""}`,
		);
	}
	return {
		requirements,
		assumptions,
		...(similar ? { similar } : {}),
		lessons,
		costUsd,
		words,
	};
}

/** The repository's accepted lessons, from the first of its instructions files that has a lessons section. */
async function repositoryLessons(facts: RepoFacts): Promise<string[]> {
	if (!facts.read) return [];
	for (const file of LESSON_FILES) {
		const text = await facts.read(file).catch(() => undefined);
		if (!text) continue;
		const lessons = lessonsIn(text);
		if (lessons.length > 0) return lessons;
	}
	return [];
}

/** The plain stand-in while Understand is off: nothing is sized, no machine starts, nothing is written. */
export const understandStandIn: Understand = async () => ({
	kind: "other",
	difficulty: "medium",
	runnable: { ok: false, checks: [], why: "Understand is off, so the repository was not tried in a clean machine" },
	reason: `Understand is off (${UNDERSTAND_ENV}), so the task was not sized and its repository was not tried in a clean machine.`,
	costUsd: 0,
});

export interface DefaultUnderstandOptions {
	/** Relay's agent folder (`~/.relay/agent`). */
	agentDir: string;
	/** Settings and the model registry, for the fast model; read only when a call is needed. */
	services: () => Promise<{ settingsManager: SettingsManager; modelRegistry: ModelRegistry }>;
	/** Whether the plan includes the router (D-63). */
	router?: boolean;
	/** The plan this machine is on (D-63): whether Relay's sandboxes may be used without the person's own E2B key. */
	plan?: PlanState;
	/**
	 * The person's environment for the repository's checks, as the queue gives its own (`relay env`, D-103). Read from
	 * the store for the repository's GitHub name unless given.
	 */
	commandEnv?: Record<string, string>;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	signal?: AbortSignal;
	/** Added in round 3 (D-98): the machine's E2B pool, which the clean machines in the person's account take slots from. */
	machineSlots?: Slots;
}

/**
 * Understand as Relay runs it: the fast tier, E2B with the person's key or else Relay's sandboxes, and the queue's
 * check machine here for a check that needs what only this machine gives. With the switch off, the stand-in, which
 * reads nothing and starts nothing.
 */
export function understandFor(options: DefaultUnderstandOptions): UnderstandWithSignal {
	const env = options.env ?? process.env;
	if (!understandEnabled(env)) return understandStandIn;
	return createUnderstand({
		supervisorHome: join(options.agentDir, "supervisor"),
		model: fastTierModel({
			services: options.services,
			agentDir: options.agentDir,
			env,
			...(options.router === undefined ? {} : { router: options.router }),
		}),
		machines: cleanMachinesFor(options),
		...(options.log ? { log: options.log } : {}),
		...(options.signal ? { signal: options.signal } : {}),
	});
}

/**
 * Where a repository's recipe is tried as Relay runs it, for Understand and `relay queue runnable` alike: E2B with the
 * person's key, else Relay's sandboxes the way the queue's sandbox checks use them (asked only when there is no key),
 * with the queue's check machine here for the checks that need the person's environment, secrets or services.
 */
export function cleanMachinesFor(
	options: Pick<
		DefaultUnderstandOptions,
		"agentDir" | "services" | "plan" | "commandEnv" | "env" | "log" | "machineSlots"
	>,
): (input: { repo: string; queueDir: string; projectKey: string }) => Promise<MachinesSetup> {
	const env = options.env ?? process.env;
	return async ({ repo, queueDir, projectKey }) => {
		const opened = await openE2BMachines({
			repo,
			repoKey: sandboxRepoKeyOf(projectKey),
			queueDir,
			agentDir: options.agentDir,
			env,
			relay: async () =>
				relaySandboxAccess({
					agentDir: options.agentDir,
					setting: (await options.services()).settingsManager.getSandboxChecks(),
					...(options.plan ? { plan: options.plan } : {}),
				}),
			...(options.log ? { log: options.log } : {}),
			...(options.machineSlots ? { slots: options.machineSlots } : {}),
		});
		if ("unavailable" in opened) return opened;
		const commandEnv = options.commandEnv ?? environmentFor(options.agentDir, githubNameOf(projectKey));
		return {
			...opened,
			here: queueChecksHere({
				repo,
				queueDir,
				env: commandEnv,
				processEnv: env,
				...(options.log ? { log: options.log } : {}),
			}),
		};
	};
}

/** The repository's GitHub `owner/name` from its project key, or undefined for a repository without one (`local/...`). */
export function githubNameOf(projectKey: string): string | undefined {
	return projectKey.startsWith("local/") ? undefined : projectKey;
}

/** The queue's folder for a project key, `owner/name`, as the queue names it (D-05). */
export function queueDirOf(supervisorHome: string, projectKey: string): string {
	const slash = projectKey.indexOf("/");
	const owner = slash > 0 ? projectKey.slice(0, slash) : "local";
	const name = slash > 0 ? projectKey.slice(slash + 1) : projectKey;
	return queueDirFor(supervisorHome, { owner, name });
}

/**
 * The hash that names a repository to E2B, as `sandboxRepoKey` in the queue command makes it (D-50): from its GitHub
 * name, or for a repository without one, from its local name. The queue's own sandboxes and the snapshot then share the
 * repository's kept templates.
 */
export function sandboxRepoKeyOf(projectKey: string): string {
	const local = projectKey.startsWith("local/");
	return createHash("sha256")
		.update(local ? `local:${projectKey}` : `github:${projectKey.toLowerCase()}`)
		.digest("hex");
}

/** The queue's copy of the task, from its file, when the queue has it. */
async function readQueueTask(task: MetaTask, queueDir: string): Promise<Task | undefined> {
	const store = new QueueStore(queueDir);
	if (!(await store.exists())) return undefined;
	return (await store.read()).tasks.find((each) => each.id === task.id);
}

function runnableReason(snapshot: RunnableAnswer): string {
	const { runnable, record } = snapshot;
	if (runnable.ok) {
		const when = record
			? ` (${snapshot.reused ? "the snapshot made" : "made for this task,"} ${dayText(record.at)}${record.sandboxes === "relay" ? " in Relay's sandboxes" : ""})`
			: "";
		const here = record?.ranHere?.length
			? `, ${record.ranHere.length} of them only on this machine, with what a clean machine never gets`
			: "";
		const left = record && record.leftOut.length > 0 ? `, and ${record.leftOut.length} left out that fail there` : "";
		return `Its own checks run in a clean machine: ${runnable.checks.length} ${runnable.checks.length === 1 ? "check" : "checks"}${here}${left}${when}.`;
	}
	return `Its own checks do not run in a clean machine, so the arms get no clean checks: ${runnable.why ?? "no reason was given"}.`;
}

function dayText(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime())
		? iso
		: date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function roundUsd(value: number): number {
	return Math.round(value * 1e6) / 1e6;
}
