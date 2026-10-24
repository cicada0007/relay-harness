/**
 * THE META-HARNESS'S PARTS, AND ITS SWITCH (D-98).
 *
 * A queue task the meta-harness works goes through five parts (`types.ts`): understand, route, run arms, verify and
 * record. Each part is built and switched on by its own decision, so this registry holds, for each, the part a builder
 * set (`setMetaPart`) or else its plain stand-in:
 *
 * - **Understand**: kind `other`, the queue's own difficulty for the task when it has one (its profile's size), and
 *   the queue's own checks as the runnable checks.
 * - **Route**: one Relay arm with the task's budget, or `meta.attempts` Relay arms with an equal share of it each when
 *   a person set that; in E2B when the queue's tasks work there (D-89), else on this machine.
 * - **Run arms**: the queue's own (`arms/run-arms.ts`), which the queue hands each task.
 * - **Verify**: the first attempt that finished, or stopped at its budget, with a change whose queue checks pass, in
 *   the arms' order. An attempt that changed nothing, or only left a BLOCKED.md, is passed over.
 * - **Record**: nothing.
 *
 * With every part a stand-in and `meta.attempts` unset, a task is worked by one Relay arm checked by the queue's own
 * checks, which is what the queue does without the meta-harness, in a worktree of its own.
 *
 * THE SWITCH: `RELAY_META=1` turns the meta-harness on for `relay queue run` and `=0` off; unset takes META_DEFAULT,
 * which is false. Off, the queue runs every task exactly as it did, and nothing here is used.
 */

import { BLOCKED_NOTE } from "@relay/supervisor";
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

/** What the switch is when RELAY_META does not say. Off until the founders turn it on. */
export const META_DEFAULT = false;

export const META_ENV = "RELAY_META";

/** The most Relay arms `meta.attempts` may ask for one task. */
export const MAX_META_ATTEMPTS = 5;

/** Whether queue tasks are worked by the meta-harness: RELAY_META, else META_DEFAULT. */
export function metaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[META_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return META_DEFAULT;
}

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

/** The parts for one task's attempt: each one set, else its stand-in. */
export function metaParts(context: MetaContext): MetaParts {
	const stand = standInParts(context);
	return {
		understand: registered.understand?.(context) ?? stand.understand,
		route: registered.route?.(context) ?? stand.route,
		runArms: registered.runArms?.(context) ?? stand.runArms,
		verify: registered.verify?.(context) ?? stand.verify,
		record: registered.record?.(context) ?? stand.record,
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
			reason:
				count === 1
					? "one Relay attempt with the task's budget, as the queue works a task"
					: `${count} Relay attempts at once, as meta.attempts asks, each with an equal share of the task's budget`,
		};
	};
}

/** The first attempt, in the arms' order, that finished with a change whose queue checks pass. */
export function standInVerify(context: MetaContext): Verify {
	return async (task, _profile, attempts, signal): Promise<PickResult> => {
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
			const ran = await context.queueChecks(task, attempt, signal);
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
}

export const standInRecord: RecordOutcomes = async () => {};

/** Why an attempt is not checked at all, when it is not. */
export function whyNotChecked(attempt: FinishedAttempt): string | undefined {
	if (attempt.ending === "failed" || attempt.ending === "timed-out") {
		return attempt.ending === "failed"
			? `failed: ${attempt.error ?? "it gave no reason"}`
			: "was stopped with the task";
	}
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
