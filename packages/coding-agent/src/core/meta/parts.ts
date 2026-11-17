/**
 * THE META-HARNESS'S PARTS, AND ITS SWITCH (D-98, D-103).
 *
 * A queue task the meta-harness works goes through five parts (`types.ts`): understand, route, run arms, verify and
 * record. Each part is built and switched on by its own decision. For each, `metaParts` gives the part a builder set
 * (`setMetaPart`), else the real part while it is on (`MetaContext.real`, made by `wire.ts` from what the queue run
 * has, D-103), else its plain stand-in:
 *
 * - **Understand**: kind `other`, the queue's own difficulty for the task when it has one (its profile's size), and
 *   the queue's own checks as the runnable checks.
 * - **Route**: one Relay arm with the task's budget, or `meta.attempts` Relay arms with an equal share of it each when
 *   a person set that; in E2B when the queue's tasks work there (D-89), else on this machine.
 * - **Run arms**: the queue's own (`arms/run-arms.ts`), which the queue hands each task.
 * - **Verify**: the first attempt that finished, or stopped at its budget, with a change whose queue checks pass, in
 *   the arms' order. An attempt that changed nothing, or only left a BLOCKED.md, is passed over. Since round 3 (25 Oct
 *   2026) each attempt is checked as soon as its arm ends (`start`), so the arms still working stop once one passes.
 * - **Record**: nothing.
 *
 * With every part a stand-in and `meta.attempts` unset, a task is worked by one Relay arm checked by the queue's own
 * checks, which is what the queue does without the meta-harness, in a worktree of its own.
 *
 * THE SWITCH (`switch.ts`): `RELAY_META=1` turns the meta-harness on for `relay queue run` and `=0` off; unset takes
 * META_DEFAULT, which is true since 30 Oct 2026 (decision 10). On, every part is on unless its own variable says off. Off, the queue runs every task
 * exactly as it did, and nothing here is used.
 */

import { BLOCKED_NOTE, type CheckRunner, type QueueCommands } from "@relay/supervisor";
import type {
	FinishedAttempt,
	MetaParts,
	MetaTask,
	PickResult,
	RecordOutcomes,
	Route,
	RunArms,
	TaskDifficulty,
	Understand,
	VerifierCheck,
	Verify,
} from "./types.js";
import type { CheckMachineInfo } from "./verify/context.js";

export { META_DEFAULT, META_ENV, metaEnabled } from "./switch.js";

/** The most Relay arms `meta.attempts` may ask for one task. */
export const MAX_META_ATTEMPTS = 5;

/** What the queue knows about one task's attempt, for the parts to use. */
export interface MetaContext {
	/** The queue's own checks for the repository: the blueprint's test, lint and build commands, in order. */
	checks: string[];
	/** The queue's own difficulty for the task, when it has one. */
	difficulty?: TaskDifficulty;
	/** How many Relay arms the stand-in route sends: `meta.attempts`, when a person set it. */
	attempts?: number;
	/** Whether the queue's tasks work in E2B (D-89): the stand-in route sends its arms there. */
	e2b: boolean;
	/**
	 * Runs the queue's own checks on an attempt's change, as the queue verifies an attempt: a clean checkout of a commit
	 * of it, `initialize`, `maintenance`, then each check. One result per command it ran.
	 */
	queueChecks: (task: MetaTask, attempt: FinishedAttempt, signal?: AbortSignal) => Promise<VerifierCheck[]>;
	/** The run-arms part the queue made for this attempt. */
	runArms: RunArms;
	log?: (line: string) => void;
	/** Added by D-103. Stops the attempt: a person's cancel or pause for the task, or the run's own stop. */
	signal?: AbortSignal;
	/** Added by D-103. The queue's commands for this attempt (its gates included), as the verifier prepares a copy. */
	commands?: QueueCommands;
	/** Added by D-103. The queue's check machine: the run's own, or a clean checkout here, with its environment. */
	checkRunner?: CheckRunner;
	/**
	 * Added by D-99's amendment of 25 Oct 2026. What is known of that machine for the verifier: whether it bills by the
	 * second, whether each command is a run of its own (the person's runner over ssh), and why it is a clean checkout
	 * here when the person chose a runner that gives one verdict for every command.
	 */
	checkMachine?: CheckMachineInfo;
	/** Added by D-103. Where clean checkouts of attempts go. */
	worktreesDir?: string;
	/**
	 * Added by D-103. The one repair try (D-99): the arm that made a close attempt gets one more round, in a copy of its
	 * worktree since D-99's amendment of 25 Oct 2026, told what failed. Its result's cost is the attempt's whole cost,
	 * the first run and the repair together.
	 */
	repair?: (
		attempt: FinishedAttempt,
		failures: VerifierCheck[],
		options: { budgetUsd: number; signal?: AbortSignal },
	) => Promise<FinishedAttempt>;
	/** Added by D-103. The real parts of this queue run, for the parts that are on (`wire.ts`). Without it, stand-ins. */
	real?: RealMetaParts;
	/**
	 * Added by D-101's amendment (25 Oct 2026). The task is worked one attempt at a time (the Claude plan route): the
	 * router starts its first arm alone, so it never explores on it.
	 */
	oneAtATime?: boolean;
	/**
	 * Added by D-109. What writing lessons from the attempt cost, told as it is known, so it is the attempt's spend like
	 * every other model call of it.
	 */
	onLearningCost?: (usd: number) => void;
}

/**
 * The real parts of one queue run (D-103): each part that is on, made for one task's attempt from what the queue
 * knows; a part that is off is left out, so its stand-in works in its place.
 */
export interface RealMetaParts {
	forAttempt(context: MetaContext, standIns: MetaParts): Partial<MetaParts>;
}

/** Makes one part for one task's attempt, from what the queue knows. */
export type MetaPartFactory<K extends keyof MetaParts> = (context: MetaContext) => MetaParts[K];

type Registered = { [K in keyof MetaParts]?: MetaPartFactory<K> };

const registered: Registered = {};

/**
 * Sets the part `name` (D-99, D-100, D-101 each set theirs while their switch is on), or puts its stand-in back with
 * undefined.
 */
export function setMetaPart<K extends keyof MetaParts>(name: K, factory: MetaPartFactory<K> | undefined): void {
	if (factory) {
		(registered as Record<string, unknown>)[name] = factory;
	} else {
		delete registered[name];
	}
}

/** The parts for one task's attempt: each one a builder set, else the real one while it is on, else its stand-in. */
export function metaParts(context: MetaContext): MetaParts {
	const stand = standInParts(context);
	const real = context.real?.forAttempt(context, stand) ?? {};
	return {
		understand: registered.understand?.(context) ?? real.understand ?? stand.understand,
		route: registered.route?.(context) ?? real.route ?? stand.route,
		runArms: registered.runArms?.(context) ?? real.runArms ?? stand.runArms,
		verify: registered.verify?.(context) ?? real.verify ?? stand.verify,
		record: registered.record?.(context) ?? real.record ?? stand.record,
	};
}

/** Every part's plain stand-in. */
export function standInParts(context: MetaContext): MetaParts {
	return {
		understand: standInUnderstand(context),
		route: standInRoute(context),
		runArms: context.runArms,
		verify: standInVerify(context),
		record: standInRecord,
	};
}

export function standInUnderstand(context: MetaContext): Understand {
	return async () => {
		const checks = [...context.checks];
		return {
			kind: "other",
			difficulty: context.difficulty ?? "medium",
			runnable:
				checks.length > 0 ? { ok: true, checks } : { ok: false, checks, why: "the queue has no checks here" },
			reason:
				context.difficulty === undefined
					? "not yet understood: the queue's own checks, and no difficulty known"
					: "not yet understood: the queue's own checks, and its difficulty from the task's size",
		};
	};
}

export function standInRoute(context: MetaContext): Route {
	return async (task) => {
		const count = Math.min(MAX_META_ATTEMPTS, Math.max(1, Math.trunc(context.attempts ?? 1)));
		const share = task.budgetUsd / count;
		const where = context.e2b ? "e2b" : "local";
		return {
			arms: Array.from({ length: count }, (_, index) => ({
				id: `a${index + 1}`,
				harness: "relay" as const,
				model: "default",
				strategy: "direct" as const,
				budgetUsd: share,
				where,
			})),
			budgetUsd: task.budgetUsd,
			// D-116: the person's own setting asks for this many at once, so they are not worked one at a time.
			...(count > 1 ? { atOnce: true } : {}),
			reason:
				count === 1
					? "one Relay attempt with the task's budget, as the queue works a task"
					: `${count} Relay attempts at once, as meta.attempts asks, each with an equal share of the task's budget`,
		};
	};
}

/**
 * The first attempt, in the arms' order, that finished with a change whose queue checks pass. Round 3 (25 Oct 2026):
 * `start` checks each attempt as soon as its arm ends, and the pick uses those checks rather than running them again.
 */
export function standInVerify(context: MetaContext): Verify {
	const pick = async (
		task: MetaTask,
		attempts: FinishedAttempt[],
		signal: AbortSignal | undefined,
		early: ReadonlyMap<string, Promise<VerifierCheck[] | undefined>> = new Map(),
	): Promise<PickResult> => {
		const checks: Record<string, VerifierCheck[]> = {};
		const passedOver: string[] = [];
		for (const attempt of attempts) {
			const id = attempt.arm.id;
			const skip = whyNotChecked(attempt);
			if (skip) {
				checks[id] = [];
				passedOver.push(`${id} ${skip}`);
				continue;
			}
			signal?.throwIfAborted();
			const ran = (await early.get(id)) ?? (await context.queueChecks(task, attempt, signal));
			checks[id] = ran;
			const failedCheck = ran.find((check) => check.passed !== true);
			if (ran.length > 0 && !failedCheck) {
				return {
					picked: id,
					checks,
					repaired: false,
					reason: `${id} is the first attempt whose change passed the project's checks (${ran.map((check) => check.name).join(", ")})${passedOver.length > 0 ? `; ${passedOver.join("; ")}` : ""}`,
					costUsd: 0,
				};
			}
			passedOver.push(
				failedCheck
					? `${id} did not pass \`${failedCheck.name}\``
					: `${id} could not be checked: the queue has no checks`,
			);
		}
		return {
			picked: null,
			checks,
			repaired: false,
			reason:
				attempts.length === 0
					? "no attempt was made"
					: `no attempt's change passed the project's checks: ${passedOver.join("; ")}`,
			costUsd: 0,
		};
	};
	const verify: Verify = (task, _profile, attempts, signal) => pick(task, attempts, signal);
	verify.start = (task, _profile, options) => {
		const early = new Map<string, Promise<VerifierCheck[] | undefined>>();
		return {
			check: async (attempt) => {
				const id = attempt.arm.id;
				const skip = whyNotChecked(attempt);
				if (skip) return { armId: id, proven: false, reason: `${id} ${skip}` };
				const ran = context.queueChecks(task, attempt, options.signal).catch((error: unknown) => {
					// Checked again at the pick, with the pick's own signal.
					if (!options.signal?.aborted) {
						context.log?.(`${task.id} ${id} could not be checked as its arm ended: ${messageOf(error)}`);
					}
					return undefined;
				});
				early.set(id, ran);
				const checks = await ran;
				const failed = checks?.find((check) => check.passed !== true);
				const proven = checks !== undefined && checks.length > 0 && !failed;
				return {
					armId: id,
					proven,
					reason: proven
						? `its change passed the project's checks (${checks.map((check) => check.name).join(", ")})`
						: failed
							? `it did not pass \`${failed.name}\``
							: "it could not be checked yet",
					// D-116: a check that ran and failed, which starts the next arm when they go one at a time.
					...(failed?.passed === false ? { failed: [failed.name] } : {}),
				};
			},
			pick: (attempts, signal) => pick(task, attempts, signal, early),
			spentUsd: 0,
		};
	};
	return verify;
}

export const standInRecord: RecordOutcomes = async () => {};

/** Why an attempt is not checked at all, when it is not. */
export function whyNotChecked(attempt: FinishedAttempt): string | undefined {
	if (attempt.ending === "failed") return `failed: ${attempt.error ?? "it gave no reason"}`;
	if (attempt.ending === "timed-out") return "was stopped with the task";
	if (attempt.ending === "cancelled" || attempt.ending === "paused")
		return `was stopped: a person ${attempt.ending} the task`;
	if (attempt.ending === "superseded") return "was stopped before it finished, as another attempt was proven first";
	if (!attempt.diff.trim()) return "changed nothing";
	if (onlyBlockedNote(attempt.diff)) return "only wrote a BLOCKED.md";
	return undefined;
}

/** Whether a change adds a BLOCKED.md at the repository's root (D-38). */
export function writesBlockedNote(diff: string): boolean {
	return diffPaths(diff).includes(BLOCKED_NOTE);
}

function onlyBlockedNote(diff: string): boolean {
	const paths = diffPaths(diff);
	return paths.length > 0 && paths.every((path) => path === BLOCKED_NOTE);
}

/** The paths a `git diff` touches, from its `diff --git a/<path> b/<path>` lines. */
export function diffPaths(diff: string): string[] {
	const paths = new Set<string>();
	for (const match of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gmu)) {
		if (match[2]) paths.add(match[2]);
	}
	return [...paths];
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
