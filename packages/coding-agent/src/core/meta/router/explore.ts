/**
 * EXPLORING (D-101, amended 25 Oct 2026): a few tasks also try a way of working that has too few results here.
 *
 * Once a set of arms leads a kind of task here, the router starts it every time, and the other sets gather no more
 * evidence for that kind of task (D-101's first round said so). So on a share of tasks, relay.arch's
 * `router.exploreShare` (one in ten to start), the router adds one arm to the set it chose, or swaps one of its arms for
 * another, so that the task runs a set with fewer than `selfModel.minSamples` results here (imported benchmark results
 * counted at their weight): the evidence the router needs before it can choose that set itself.
 *
 * - **Which tasks.** Decided by the task's id alone (a hash of it under the share), so the same task explores the same
 *   way on every try and on every machine, and a test can say which tasks explore. Never a task worked one attempt at a
 *   time (the Claude plan route, D-103), whose other arms would never start; never a task with no budget; never a task
 *   whose budget, with the checks' share kept back, cannot give one more arm than the chosen set `router.minArmUsd`
 *   each, whether it then adds an arm or swaps one.
 * - **Which set.** Every set one arm away from the chosen one (an arm added, at most `MAX_META_ATTEMPTS` in all, or one
 *   arm swapped for another), whose arms can be used here and that has too few results here: the one with the fewest,
 *   and among those that have as few, the one the task's id draws. An arm that reproduces the problem first is tried
 *   only on bug fixes and test tasks, and a set never holds the same arm twice.
 * - **Never in place of the only arm** (amended 29 Oct 2026). A chosen set of one arm only ever gets a second arm
 *   added, within the budget, so the task is never left to a harness that has proven nothing here; when the budget
 *   cannot give that second arm, the task does not explore. Only a set of two or more may have an arm swapped.
 * - **Said.** The plan's reason says the task explores, what it adds or swaps, and why.
 */

import { createHash } from "node:crypto";
import type { RelayArchRouter } from "../../arch/schema.js";
import { compareHarnesses } from "../harness-ids.js";
import { MAX_META_ATTEMPTS } from "../parts.js";
import type { HarnessId, TaskDifficulty, TaskKind } from "../types.js";
import type { ArmSetStats, RouterCell } from "./learn.js";
import { HARNESS_IDS, STRATEGIES } from "./store.js";
import { type ArmChoice, armSetKey, cellWords, doingWords, harnessName, sortArms } from "./table.js";

/** A number from 0 up to 1 from a task's id and what it is drawn for: the same id gives the same number everywhere. */
export function taskDraw(taskId: string, purpose: string): number {
	const hex = createHash("sha256").update(`${purpose}:${taskId}`).digest("hex").slice(0, 8);
	return Number.parseInt(hex, 16) / 2 ** 32;
}

/** Whether a task is one of the share the router explores on. */
export function exploresTask(taskId: string, share: number): boolean {
	return taskDraw(taskId, "explore") < share;
}

/** What one task explores: the set it runs instead, and the change from the set the router chose. */
export interface Exploration {
	arms: ArmChoice[];
	/** The arm added to the chosen set. */
	added?: ArmChoice;
	/** The arm of the chosen set that gives its place, and the one that takes it. */
	swapped?: { out: ArmChoice; in: ArmChoice };
	/** The set's results here, imported ones at their weight, as the router counts them. */
	sample: number;
	/** Why, in plain words, for the plan's reason. */
	words: string;
}

export interface ExploreInput {
	taskId: string;
	kind: TaskKind;
	difficulty: TaskDifficulty;
	/** The set the router chose, from what was learned or from the starting table. */
	arms: readonly ArmChoice[];
	rules: Pick<RelayArchRouter, "exploreShare" | "minArmUsd">;
	minSamples: number;
	/** This repository's results for the task's kind and difficulty, when it has any. */
	cell?: RouterCell;
	/** What the arms may spend together, with the checks' share kept back; infinite for a task with no limit. */
	armsUsd: number;
	usable: (arm: ArmChoice) => boolean;
	/** The task is worked one attempt at a time (D-103). */
	oneAtATime?: boolean;
	/**
	 * Added 25 Oct 2026 (round 3). Every harness that may be tried, those the person declared included. Default: Relay's
	 * own. Only those `usable` allows are.
	 */
	harnesses?: readonly HarnessId[];
}

/** The set a task tries instead of the chosen one, to learn, or undefined when it does not explore. Pure. */
export function explorationFor(input: ExploreInput): Exploration | undefined {
	const share = input.rules.exploreShare ?? 0;
	if (input.oneAtATime || !(input.armsUsd > 0) || !exploresTask(input.taskId, share)) return undefined;
	const chosen = sortArms(input.arms);
	// A task too small to give one more arm its least, with the checks' share kept back, never explores.
	const fitsOneMore = (count: number) =>
		!Number.isFinite(input.armsUsd) || input.armsUsd / count >= input.rules.minArmUsd;
	if (!fitsOneMore(chosen.length + 1)) return undefined;
	const chosenKey = armSetKey(chosen);
	const others = armChoices(input.kind, input.harnesses ?? HARNESS_IDS).filter(input.usable);
	const candidates = new Map<string, Omit<Exploration, "sample" | "words">>();
	const consider = (arms: ArmChoice[], change: Pick<Exploration, "added" | "swapped">) => {
		const key = armSetKey(arms);
		if (key === chosenKey || candidates.has(key)) return;
		if (new Set(arms.map((arm) => armSetKey([arm]))).size < arms.length) return;
		candidates.set(key, { arms: sortArms(arms), ...change });
	};
	if (chosen.length < MAX_META_ATTEMPTS) {
		for (const arm of others) consider([...chosen, arm], { added: arm });
	}
	// Amended 29 Oct 2026: the only arm of a set is never swapped out. An arm never proven here would then work the task
	// alone, so exploring adds a second arm to it instead, or does not happen when the budget cannot give one.
	chosen.forEach((out, index) => {
		if (chosen.length < 2) return;
		for (const arm of others) {
			consider(
				chosen.map((each, at) => (at === index ? arm : each)),
				{ swapped: { out, in: arm } },
			);
		}
	});
	const sampleOf = (key: string) => input.cell?.sets.find((set) => set.key === key)?.sample ?? 0;
	const fits = [...candidates.entries()]
		.map(([key, candidate]) => ({ key, candidate, sample: sampleOf(key) }))
		.filter(({ candidate, sample }) => sample < input.minSamples && fitsOneMore(candidate.arms.length))
		.sort((left, right) => left.sample - right.sample || left.key.localeCompare(right.key));
	const fewest = fits.filter((each) => each.sample === fits[0]?.sample);
	const drawn = fewest[Math.floor(taskDraw(input.taskId, "explore-set") * fewest.length)];
	if (!drawn) return undefined;
	const stats = input.cell?.sets.find((set) => set.key === drawn.key);
	return {
		...drawn.candidate,
		sample: drawn.sample,
		words: explorationWords(drawn.candidate, stats, input, share),
	};
}

/** Every arm the router may try on a kind of task: reproducing the problem first only for bug fixes and tests. */
function armChoices(kind: TaskKind, harnesses: readonly HarnessId[]): ArmChoice[] {
	const reproduces = kind === "bug" || kind === "test";
	return [...harnesses].sort(compareHarnesses).flatMap((harness) =>
		STRATEGIES.filter((strategy) => strategy !== "reproduce-first" || reproduces).map((strategy) => ({
			harness,
			strategy,
		})),
	);
}

/**
 * "Relay", or "Relay planning first": how the arm goes about it is said when that is not straight at it, or when its set
 * has another arm of the same harness.
 */
function armWords(arm: ArmChoice, set: readonly ArmChoice[]): string {
	const twice = set.filter((each) => each.harness === arm.harness).length > 1;
	return arm.strategy === "direct" && !twice
		? harnessName(arm.harness)
		: `${harnessName(arm.harness)} ${doingWords(arm.strategy)}`;
}

function explorationWords(
	change: Pick<Exploration, "arms" | "added" | "swapped">,
	stats: ArmSetStats | undefined,
	input: ExploreInput,
	share: number,
): string {
	const what = change.added
		? `To learn, this task also tries ${armWords(change.added, change.arms)}`
		: change.swapped
			? `To learn, ${armWords(change.swapped.in, change.arms)} takes the place of ${armWords(change.swapped.out, input.arms)} on this task`
			: "To learn, this task tries another way";
	const results = (count: number) => `${count} ${count === 1 ? "result" : "results"}`;
	const local = stats?.local.runs ?? 0;
	const shared = stats?.shared.runs ?? 0;
	const have =
		local === 0 && shared === 0
			? "no results here yet"
			: `${results(local)} here${shared > 0 ? ` and ${shared} from Relay's benchmark runs` : ""}`;
	const often =
		share >= 1
			? "Every task tries a way like this."
			: `About one task in ${Math.round(1 / share)} tries a way like this.`;
	return `${what}: ${cellWords(input.kind, input.difficulty)} worked with these attempts have ${have}, too few for the router to choose them itself (it needs ${input.minSamples}). ${often}`;
}
