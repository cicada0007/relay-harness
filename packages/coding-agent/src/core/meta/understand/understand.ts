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
import type { MetaTask, TaskDifficulty, TaskKind, TaskProfile, Understand } from "../types.js";
import { queueChecksHere } from "./here.js";
import { type MachinesSetup, openE2BMachines } from "./machines.js";
import { type ClassifyAnswer, fastTierModel, type ModelReply, type UnderstandModel } from "./model.js";
import { gitRepoFacts } from "./repo-facts.js";
import { type RepoShape, repoShape } from "./repo-shape.js";
import { difficultyByRules, kindByRules, type RepoFacts, type RuleHints } from "./rules.js";
import { type RunnableAnswer, RunnableSnapshots } from "./snapshot.js";
import { UNDERSTAND_ENV, understandEnabled } from "./switch.js";

/** What the classify call needs left of the task's budget before it is asked. */
export const CLASSIFY_RESERVE_USD = 0.02;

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
			].join(" "),
			costUsd: roundUsd(spent),
			...("trouble" in shape
				? {}
				: { languages: shape.languages, ...(shape.repoSize ? { repoSize: shape.repoSize } : {}) }),
		};
		options.log?.(
			`${task.id} understood: ${kindValue}, ${difficultyValue}, ${snapshot.runnable.ok ? "runs in a clean machine" : "no clean checks"}`,
		);
		return profile;
	};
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
