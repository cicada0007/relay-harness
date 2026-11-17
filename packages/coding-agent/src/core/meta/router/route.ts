/**
 * THE ROUTER (D-101): which arms work a task, and with how much of its budget each.
 *
 * Round 1 of Relay's benchmark is the evidence behind it: on Terminal-Bench a second attempt and a good pick beat
 * Claude Code alone (86 to 87 percent against 83), and two Claude Code attempts did as well as Relay plus Claude Code;
 * on easy tasks a second attempt added nothing and doubled the cost. So the router spends a second (or third) arm only
 * where it pays, and learns which arms win which tasks here.
 *
 * - **Learned, first.** From this repository's router table (`learn.ts`, rebuilt weekly): for the task's kind and
 *   difficulty, the set of arms that proved the most here within the task's budget, once it has `selfModel.minSamples`
 *   results and its harnesses can be used now (`harnesses.ts`). Amended 25 Oct 2026 (round 3): first among tasks of
 *   that kind and difficulty in repositories of the same main language and size, then the same language, then the same
 *   size, then all of them, as far down as it takes to have results enough (`chooseFromGroups`); the reason says which.
 * - **The starting table, otherwise.** relay.arch's `router.table`. Since 30 Oct 2026 (decision 10, race by default):
 *   easy and medium tasks one arm, Codex when it is installed and signed in, else Claude Code; hard ones two, Codex and
 *   Claude Code, or the one that is signed in twice, going about it differently the second time; Relay's own agent
 *   takes a place only when neither can be used (two Relay arms that go about it differently on a hard task). Before
 *   that, every row started Relay's own arm. A row may name the repository's languages and sizes it is for (amended 25 Oct 2026, round 3).
 *   Amended 30 Oct 2026 (E8): hard ones also start Codex as a third arm once it is installed and signed in; an
 *   `optional` arm that cannot be used is left out before the budget is split, and the reason says so.
 * - **The budget.** Never more than the task's own. `router.verifierShare` of it is kept for checking the results, and
 *   the arms split the rest evenly; a share under `router.minArmUsd` drops the extra arm.
 * - **Exploring** (amended 25 Oct 2026, `explore.ts`). On `router.exploreShare` of tasks (one in ten), chosen by the
 *   task's id, one arm is added to the chosen set or swapped, for a set with too few results here, so the sets that do
 *   not lead still gather evidence. Never a task worked one attempt at a time, nor one too small for the extra arm,
 *   and never in place of the only arm (amended 29 Oct 2026): a one-arm set only ever gets a second arm added.
 *
 * - **Declared harnesses and harness watch** (amended 25 Oct 2026, round 3). A command-line harness the person declared
 *   (`arms/declared.ts`) is one more harness the router may start, under the same rule as Codex (`harnesses.ts`), and
 *   may be explored once it can be used. While harness watch is on (`harness-watch.ts`), a version of a harness that
 *   came after the first one found here waits for Relay's exam before the router starts it by itself.
 *
 * Every plan says why in plain words. `routerParts` gives the meta-harness the router and the outcome store while the
 * switch is on, and their plain stand-ins (one Relay arm with the whole budget, nothing recorded) while it is off.
 */

import { APP_NAME } from "../../../config.js";
import { relayArch } from "../../arch/arch.js";
import type { RelayArch, RelayArchRouter, RelayArchRouterRow } from "../../arch/schema.js";
import { machineOutcomes, relayModelStats } from "../../relay-models/learn.js";
import type { RelayTaskPicks } from "../../relay-models/picks.js";
import type { RelayModelsState } from "../../relay-models/roster.js";
import { type RelayRouteModels, relayAutoFor, relayPlanFor, relayRouteWords } from "../../relay-models/route.js";
import type { DeclaredHarness } from "../arms/declared.js";
import type {
	ArmSpec,
	ArmStrategy,
	HarnessId,
	MetaTask,
	RecordOutcomes,
	Route,
	RoutePlan,
	TaskProfile,
} from "../types.js";
import { autoModelFor, autoModelWords } from "./auto-model.js";
import { explorationFor } from "./explore.js";
import { featuresOf, repositoryWords, type TaskFeatures } from "./features.js";
import { HarnessWatch, harnessWatchEnabled, versionGate } from "./harness-watch.js";
import {
	cachedProbe,
	defaultHarnessProbe,
	examWinners,
	type HarnessProbe,
	harnessUsability,
	readAllowedHarnesses,
	type Usability,
	usabilityOf,
} from "./harnesses.js";
import {
	type ArmSetStats,
	chooseFromGroups,
	type GroupChoice,
	type RouterCell,
	type RouterTable,
	readRouterTable,
} from "./learn.js";
import { createRecordOutcomes, readSharedOutcomes, repositoryDir } from "./store.js";
import { metaRouterEnabled } from "./switch.js";
import {
	type ArmChoice,
	capital,
	cellWords,
	doingWords,
	harnessName,
	matchingRow,
	routerRules,
	setWords,
	shortSetWords,
	sortArms,
	startingHarnessIds,
	usd,
} from "./table.js";

const RELAY_DIRECT: { harness: "relay"; strategy: "direct" } = { harness: "relay", strategy: "direct" };

export interface RouteInput {
	task: MetaTask;
	profile: TaskProfile;
	rules: RelayArchRouter;
	minSamples: number;
	/** The repository's router table, when it has one. */
	table?: RouterTable;
	usability: Record<HarnessId, Usability>;
	/** Relay's arms work in E2B when the repository has a runnable snapshot (D-89, D-100). */
	e2b?: boolean;
	/** The task is worked one attempt at a time (the Claude plan route, D-103), so it never explores. */
	oneAtATime?: boolean;
	/**
	 * Added 17 Nov 2026 (D-117). Relay's own agent works on Relay models here, because the person has no model of their
	 * own: each Relay arm runs on the model auto picks for the task, and an easy or medium task gets a second attempt on
	 * another model, started only if the first fails a check (D-116).
	 */
	relayModels?: RelayRouteModels;
}

/** The plan for one task. Pure: everything it reads is passed in. */
export function planRoute(input: RouteInput): RoutePlan {
	const { task, profile, rules } = input;
	// A task with no spend limit (the queue gives it an infinite budget, D-98) has none to split: every arm has no
	// limit either, as the task would have had none, and nothing is kept back (D-103).
	const unlimited = task.budgetUsd === Number.POSITIVE_INFINITY;
	const total = unlimited
		? task.budgetUsd
		: Number.isFinite(task.budgetUsd) && task.budgetUsd > 0
			? task.budgetUsd
			: 0;
	const reserve = unlimited ? 0 : cents(total * rules.verifierShare);
	const armsUsd = unlimited ? total : cents(total - reserve);
	const named = capital(cellWords(profile.kind, profile.difficulty, "article"));
	// D-117: who codes, tries again and reviews on Relay models, when Relay's agent works on them here.
	const relayPicks = input.relayModels ? relayPlanFor(input.relayModels, profile) : undefined;
	if (total === 0) {
		return {
			arms: specs([RELAY_DIRECT], 0, input, relayPicks),
			budgetUsd: 0,
			reason: `${named}: one Relay attempt. The task has no budget to split, so it stops as soon as it would spend anything.`,
		};
	}
	const usable = (arm: ArmChoice) => usabilityOf(input.usability, arm.harness).usable;
	const cell = input.table?.cells.find((each) => each.kind === profile.kind && each.difficulty === profile.difficulty);
	const features = featuresOf(profile);
	// Amended 25 Oct 2026 (round 3): the finest group of tasks like it that has results enough, by language and size.
	const choice = chooseFromGroups(
		input.table,
		{ kind: profile.kind, difficulty: profile.difficulty, features },
		{ minSamples: input.minSamples, minGain: rules.minGain, armsUsd, minArmUsd: rules.minArmUsd, usable },
	);
	const learned = choice.set;
	let arms: ArmChoice[];
	const why: string[] = [];
	if (learned) {
		arms = sortArms(learned.arms);
		why.push(`${named}: ${setWords(arms)}.`);
		const group = groupChoiceWords(choice, profile, input.minSamples);
		if (group) why.push(group);
		why.push(
			`${evidenceWords(learned)}, for about ${usd(learned.costUsd)} a task: the best of what fits this task's budget.`,
		);
		const passedOver = passedOverWords(choice.from?.cell, learned, input, armsUsd);
		if (passedOver) why.push(passedOver);
	} else {
		const row = matchingRow(rules, profile);
		const replaced: string[] = [];
		// Amended 30 Oct 2026: an optional arm that cannot be used is left out, never replaced, before the split.
		const rowArms = (row?.arms ?? [RELAY_DIRECT]).filter((arm) => {
			if (!("optional" in arm && arm.optional) || usable(arm)) return true;
			replaced.push(`${capital(usabilityOf(input.usability, arm.harness).why)}, so it is left out.`);
			return false;
		});
		const cut = cutToBudget<RelayArchRouterRow["arms"][number]>(rowArms, armsUsd, rules.minArmUsd);
		const chosen: ArmChoice[] = [];
		for (const arm of cut.arms) {
			if (usable(arm)) {
				chosen.push({ harness: arm.harness, strategy: arm.strategy });
				continue;
			}
			// Amended 30 Oct 2026 (decision 10): with neither of the person's agents here, Relay's own agent takes each
			// place, a second one going about it another way rather than twice the same.
			const instead =
				arm.otherwise && usable(arm.otherwise)
					? arm.otherwise
					: distinctRelay(chosen, [arm.strategy, arm.otherwise?.strategy]);
			replaced.push(
				`${capital(usabilityOf(input.usability, arm.harness).why)}, so ${harnessName(instead.harness)} ${doingWords(instead.strategy)} takes its place.`,
			);
			chosen.push({ harness: instead.harness, strategy: instead.strategy });
		}
		arms = sortArms(chosen);
		why.push(`${rowNamed(named, row, features)}: ${setWords(arms)}.${row?.words ? ` ${row.words}` : ""}`);
		why.push(...replaced);
		if (cut.dropped > 0) {
			why.push(
				`The budget leaves less than ${usd(rules.minArmUsd)} an attempt for more, so ${cut.dropped === 1 ? "the extra attempt is" : "the extra attempts are"} left out.`,
			);
		}
		why.push(startingTableWords(cell, input, armsUsd, usable));
	}
	// D-117: on Relay models, a task that is not hard gets a second attempt on another model, started only if the
	// first fails a check (D-116), when the budget leaves each its least.
	if (
		relayPicks &&
		!input.oneAtATime &&
		profile.difficulty !== "hard" &&
		arms.length === 1 &&
		arms[0]?.harness === "relay" &&
		(unlimited || armsUsd / 2 >= rules.minArmUsd)
	) {
		arms = sortArms([...arms, distinctRelay(arms, [])]);
	}
	// Amended 25 Oct 2026: a share of tasks also tries a set with too few results here, so the others still learn.
	const explored = explorationFor({
		taskId: task.id,
		kind: profile.kind,
		difficulty: profile.difficulty,
		arms,
		rules,
		minSamples: input.minSamples,
		...(cell ? { cell } : {}),
		armsUsd,
		usable,
		// Round 3: a harness the person declared may be explored too, once it can be used here.
		harnesses: Object.keys(input.usability) as HarnessId[],
		...(input.oneAtATime ? { oneAtATime: true } : {}),
	});
	if (explored) {
		arms = explored.arms;
		why.push(explored.words);
	}
	const each = unlimited ? total : cents(armsUsd / arms.length);
	why.push(
		unlimited
			? `The task has no spend limit, so ${arms.length === 1 ? "its attempt has" : "its attempts have"} none either.`
			: arms.length === 1
				? `It may spend up to ${usd(each)}${reserve > 0 ? `, with ${usd(reserve)} kept for checking the result` : ""}.`
				: `Each may spend up to ${usd(each)}${reserve > 0 ? `, with ${usd(reserve)} kept for checking the results` : ""}.`,
	);
	const planned = specs(arms, each, input, relayPicks);
	const picks = [
		...new Set(
			planned.flatMap((arm) =>
				arm.auto && !(relayPicks && arm.harness === "relay")
					? [autoModelWords(harnessName(arm.harness), arm.auto)]
					: [],
			),
		),
	];
	if (picks.length > 0) {
		why.push(
			`For a task this ${profile.difficulty === "easy" ? "small" : profile.difficulty}: ${joinWords(picks)}, unless you set a model with /model.`,
		);
	}
	if (relayPicks && input.relayModels) {
		const relayArms = planned.filter((arm) => arm.harness === "relay").length;
		if (relayArms > 0) {
			const atOnce = profile.difficulty === "hard" && input.relayModels.race === true && !input.oneAtATime;
			why.push(relayRouteWords(input.relayModels, relayPicks, profile, relayArms, atOnce));
		}
	}
	return { arms: planned, budgetUsd: total, reason: why.join(" ") };
}

/** "a", "a and b", "a, b and c". */
function joinWords(words: readonly string[]): string {
	return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * Relay's own arm in the place of one that cannot be used: the row's way of going about it (the arm's own, then its
 * `otherwise`'s), or, when a Relay arm already goes about it that way, the first way none has taken. So a hard bug
 * with neither agent here gets Relay working straight at it and Relay reproducing it first.
 */
function distinctRelay(chosen: readonly ArmChoice[], preferred: ReadonlyArray<ArmStrategy | undefined>): ArmChoice {
	const taken = new Set(chosen.filter((arm) => arm.harness === "relay").map((arm) => arm.strategy));
	const order = [...preferred, "direct", "plan-first", "reproduce-first"] as const;
	const strategy = order.find((each): each is ArmStrategy => each !== undefined && !taken.has(each)) ?? "direct";
	return { harness: "relay", strategy };
}

function specs(arms: readonly ArmChoice[], each: number, input: RouteInput, relayPicks?: RelayTaskPicks): ArmSpec[] {
	const e2b = Boolean(input.e2b && input.profile.runnable.ok && input.profile.runnable.snapshotId);
	let relayIndex = 0;
	return arms.map((arm, index) => {
		// Auto model (6 Nov 2026): the agent's model for this task's difficulty, unless the person set one with /model.
		// D-117: a Relay arm on Relay models runs on auto's pick, the coder first and the second attempt after it.
		const auto =
			arm.harness === "relay" && relayPicks
				? relayAutoFor(relayPicks, relayIndex++)
				: autoModelFor(arm.harness, input.profile.difficulty);
		return {
			id: `a${index + 1}`,
			harness: arm.harness,
			model: "default",
			strategy: arm.strategy,
			budgetUsd: each,
			// Claude Code and Codex run on the person's own install and login, so on this machine.
			where: e2b && arm.harness === "relay" ? "e2b" : "local",
			...(auto ? { auto } : {}),
		};
	});
}

/**
 * "A hard bug fix in a large Python repository", when the row that matched names the repository's languages or sizes
 * (amended 25 Oct 2026, round 3); the task's words alone otherwise.
 */
function rowNamed(named: string, row: RelayArchRouterRow | undefined, features: TaskFeatures): string {
	const matched: TaskFeatures = {
		...(row?.languages && features.language ? { language: features.language } : {}),
		...(row?.sizes && features.size ? { size: features.size } : {}),
	};
	return matched.language || matched.size ? `${named} in ${repositoryWords(matched, "one")}` : named;
}

/**
 * Which group of tasks the learned choice came from (amended 25 Oct 2026, round 3): "Learned from hard bug fixes in
 * Python repositories (too few have run in medium-sized Python repositories to choose by: at most 3 of the 5 it takes)."
 * Nothing when the repository's language and size are not known, as before.
 */
function groupChoiceWords(choice: GroupChoice, profile: TaskProfile, minSamples: number): string | undefined {
	const from = choice.from;
	if (!from) return undefined;
	const few = choice.passed.filter((each) => each.why === "few");
	const unfit = choice.passed.filter((each) => each.why === "unfit");
	const where = (each: { features: TaskFeatures }) => `in ${repositoryWords(each.features)}`;
	const passed = [
		...(few.length > 0
			? [
					`too few have run ${orList(few.map(where))} to choose by: at most ${Math.floor(Math.max(...few.map((each) => each.most)))} of the ${minSamples} it takes`,
				]
			: []),
		...(unfit.length > 0 ? [`what did best ${orList(unfit.map(where))} does not fit this task`] : []),
	].join("; ");
	if (from.group === "kind-and-difficulty") {
		return passed
			? `Learned from every ${cellWords(profile.kind, profile.difficulty, "one")} here (${passed}).`
			: undefined;
	}
	return `Learned from ${cellWords(profile.kind, profile.difficulty)} ${where(from)}${passed ? ` (${passed})` : ""}.`;
}

/** "a", "a or b", "a, b or c". */
function orList(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

/** Arms dropped from the end until each one's share is at least the least an arm is given. One always stays. */
function cutToBudget<T>(arms: readonly T[], armsUsd: number, minArmUsd: number): { arms: T[]; dropped: number } {
	const kept = [...arms];
	while (kept.length > 1 && armsUsd / kept.length < minArmUsd) kept.pop();
	return { arms: kept, dropped: arms.length - kept.length };
}

/** Where the set's results come from: "Here, that gave a proven result 7 of 9 times (4 merged)", or the benchmark's. */
function evidenceWords(set: ArmSetStats): string {
	const times = (count: number) => (count === 1 ? "time" : "times");
	const merged = set.local.merged > 0 ? ` (${set.local.merged} merged)` : "";
	if (set.local.runs === 0) {
		return `In Relay's benchmark runs, that gave a proven result ${set.shared.proven} of ${set.shared.runs} ${times(set.shared.runs)}`;
	}
	const here = `Here, that gave a proven result ${set.local.proven} of ${set.local.runs} ${times(set.local.runs)}${merged}`;
	return set.shared.runs > 0
		? `${here}, and ${set.shared.proven} of ${set.shared.runs} ${times(set.shared.runs)} in Relay's benchmark runs`
		: here;
}

/** Why the set that did best here was passed over for this task, when it was. */
function passedOverWords(
	cell: RouterCell | undefined,
	chosen: ArmSetStats,
	input: RouteInput,
	armsUsd: number,
): string | undefined {
	const best = cell?.best ? cell.sets.find((set) => set.key === cell.best) : undefined;
	if (!best || best.key === chosen.key) return undefined;
	const blocked = best.arms.find((arm) => !usabilityOf(input.usability, arm.harness).usable);
	if (blocked)
		return `${capital(shortSetWords(best.arms))} did better here, but ${usabilityOf(input.usability, blocked.harness).why}.`;
	if (best.costUsd > armsUsd || armsUsd / best.arms.length < input.rules.minArmUsd) {
		return `${capital(shortSetWords(best.arms))} did better here, but cost more than this task's budget allows.`;
	}
	return undefined;
}

/** Why the starting table stands for this task. */
function startingTableWords(
	cell: RouterCell | undefined,
	input: RouteInput,
	armsUsd: number,
	usable: (arm: ArmChoice) => boolean,
): string {
	const { kind, difficulty } = input.profile;
	const enough = cell?.sets.filter((set) => set.sample >= input.minSamples) ?? [];
	if (enough.length === 0) {
		const most = Math.floor(Math.max(0, ...(cell?.sets.map((set) => set.sample) ?? [])));
		return `This is Relay's starting table until ${input.minSamples} ${cellWords(kind, difficulty)} worked the same way have finished here; ${most === 0 ? "none have" : `${most} ${most === 1 ? "has" : "have"}`} so far.`;
	}
	const blocked = enough.flatMap((set) => set.arms).find((arm) => !usable(arm));
	if (blocked) {
		return `This is Relay's starting table: what did best here needs ${harnessName(blocked.harness)}, and ${usabilityOf(input.usability, blocked.harness).why}.`;
	}
	return `This is Relay's starting table: what did best here costs more than the ${usd(armsUsd)} this task has for its attempts.`;
}

function cents(amount: number): number {
	return Math.floor(Math.max(0, amount) * 100 + 1e-6) / 100;
}

// ── The part ──

export interface RouterOptions {
	agentDir: string;
	arch?: RelayArch;
	/** Whether a harness is installed and signed in; looks at this machine when left out. */
	probe?: HarnessProbe;
	/** Relay's arms may work in E2B (D-89). */
	e2b?: boolean;
	env?: NodeJS.ProcessEnv;
	/** Added 25 Oct 2026 (round 3). The harnesses the person declared (`arms/declared.ts`). */
	harnesses?: readonly DeclaredHarness[];
	now?: () => number;
	/**
	 * Added 17 Nov 2026 (D-117). Set when Relay's own agent works this run on Relay models because the person has no
	 * model of their own: whether they are offered now (read at each task) and whether hard tasks race (`meta.race`).
	 */
	relayModels?: { state: () => RelayModelsState; race?: boolean };
}

/** What the queue tells the router about a task beyond the task itself (amended 25 Oct 2026). */
export interface RouteOptions {
	/** The task is worked one attempt at a time (the Claude plan route, D-103): it never explores. */
	oneAtATime?: boolean;
}

/** The Route part, which also takes what the queue knows of how the task is worked. Still a `Route`. */
export type RouteWithOptions = (task: MetaTask, profile: TaskProfile, options?: RouteOptions) => Promise<RoutePlan>;

/** The meta-harness's Route part (D-101), reading the repository's router table and this machine's harnesses. */
export function createRoute(options: RouterOptions): RouteWithOptions {
	const watching = harnessWatchEnabled(options.env);
	const probe = cachedProbe(
		options.probe ??
			defaultHarnessProbe({
				agentDir: options.agentDir,
				...(options.env ? { env: options.env } : {}),
				...(options.harnesses ? { harnesses: options.harnesses } : {}),
				...(watching ? { versions: true } : {}),
			}),
	);
	return async (task, profile, routeOptions = {}) => {
		const arch = options.arch ?? relayArch();
		const rules = routerRules(arch);
		const minSamples = arch.selfModel.minSamples;
		let table: RouterTable | undefined;
		try {
			table = readRouterTable(repositoryDir(options.agentDir, task.projectKey));
		} catch {
			table = undefined;
		}
		const shared = readSharedOutcomes(options.agentDir);
		const proven = new Set<HarnessId>([...startingHarnessIds(rules), ...examWinners(shared, minSamples)]);
		const usability = await harnessUsability({
			probe,
			proven,
			allowed: readAllowedHarnesses(options.agentDir),
			allowCommand: `${APP_NAME} router allow`,
			...(options.harnesses ? { declared: options.harnesses.map((each) => each.id) } : {}),
			...(watching
				? {
						versions: versionGate({
							watch: HarnessWatch.forAgentDir(options.agentDir),
							shared,
							minSamples,
							...(options.now ? { now: options.now } : {}),
						}),
					}
				: {}),
		});
		// D-117: on Relay models, auto's picks, learned from what each model did on this machine's tasks.
		const relayState = options.relayModels?.state();
		const relayModels =
			relayState?.on === true
				? {
						state: relayState,
						stats: relayModelStats(machineOutcomes(options.agentDir)),
						minSamples,
						...(options.relayModels?.race ? { race: true } : {}),
					}
				: undefined;
		return planRoute({
			task,
			profile,
			rules,
			minSamples,
			...(relayModels ? { relayModels } : {}),
			...(table ? { table } : {}),
			usability,
			...(options.e2b ? { e2b: true } : {}),
			...(routeOptions.oneAtATime ? { oneAtATime: true } : {}),
		});
	};
}

/** The plain stand-in while the router is off: one Relay arm with the task's whole budget. */
export const standInRoute: Route = async (task) => {
	const budget = Number.isFinite(task.budgetUsd) && task.budgetUsd > 0 ? task.budgetUsd : 0;
	return {
		arms: [{ id: "a1", harness: "relay", model: "default", strategy: "direct", budgetUsd: budget, where: "local" }],
		budgetUsd: budget,
		reason: `One Relay attempt with the task's whole budget of ${usd(budget)}, as Relay works every task.`,
	};
};

/**
 * The router and the outcome store for the meta-harness, while RELAY_META_ROUTER is on; their stand-ins (one Relay
 * arm, nothing recorded) while it is off.
 */
export function routerParts(options: Partial<RouterOptions> & { agentDir: string; now?: () => number }): {
	route: RouteWithOptions;
	record: RecordOutcomes;
} {
	if (!metaRouterEnabled(options.env)) return { route: standInRoute, record: async () => {} };
	return {
		route: createRoute(options),
		record: createRecordOutcomes({ agentDir: options.agentDir, ...(options.now ? { now: options.now } : {}) }),
	};
}
