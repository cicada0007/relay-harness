/**
 * AUTO MODE ON RELAY MODELS (D-117, the table and roster amended by D-119): which Relay model does each job of a task,
 * with no configuration at all.
 *
 * The founder, 17 Nov 2026: "In auto mode, Relay should choose the best model according to their task, so that it
 * changes according to their task. For one long-running task, it can spawn multiple subagents, and the 10 models should
 * be combined to get the best possible result." The table is relay.arch's `router.relayModels`, from Relay's agentic exam
 * of 18 Nov 2026 (`relay_harness/model-exam`):
 *
 *     job                                   writes      second attempt*   reviews
 *     chat answers, questions, small edits  GLM-4.7
 *     easy task                             GLM-4.7     MiniMax M2.5      Kimi K2.5
 *     medium task                           GLM-4.7     MiniMax M2.5      DeepSeek V3.2 (Kimi K2.5 for a refactor)
 *     hard task, planning a long request    Kimi K3.1   GLM-4.7           GLM-5 (DeepSeek V3.2 for GLM's own code)
 *
 * The same table on every plan (23 Nov 2026): Free writes hard tasks and plans long requests on Kimi K3.1 too, and keeps
 * the cheaper picks for easy and medium work. Free used to have its own hard row with no frontier model.
 *
 *     * only after the first fails a check (D-116); with `meta.race` on, a hard task's two start at once.
 *
 * The final check of a long request: GLM-5, never of the family that wrote the kept code, else DeepSeek V3.2. Helpers
 * inside a task (finding files, reading code, summaries, titles, commit messages, the request check): Kimi K2.5, then
 * MiniMax M2.5.
 *
 * Rules every pick follows:
 * - **Never the family it judges.** A reviewer and the final check are never of the family of the code they judge (Kimi,
 *   GLM, MiniMax, DeepSeek, NVIDIA): the table's list is walked in order for the first that is not.
 * - **Some models never write code.** DeepSeek V3.2 and Nemotron 3 Super edited the exam's test files in 10 of 24 projects
 *   each, so they only review and do read-only helper work (`writesCode`).
 * - **What this account may use.** A model the gateway says this account may not use (`allowed: false`), or the roster
 *   does not list, is replaced by the next model of its tier from another family, then by a cheaper tier; never a
 *   dearer one.
 * - **Learned, once there is evidence.** Once a model has at least the router's minimum samples of a kind and difficulty
 *   of task on this machine, the coder may be swapped for the model that verified more often there; between two that
 *   verified equally often, the cheaper. Never from fewer samples than the minimum (`relay-models/learn.ts`).
 */

import {
	RELAY_MODEL_TIERS,
	RELAY_MODELS_PROVIDER,
	type RelayModelFamily,
	relayEntryCacheReadPrice,
	relaySlugOf,
	relayTaskEstimateUsd,
} from "@relay/ai";
import { relayArch } from "../arch/arch.js";
import type { RelayArch } from "../arch/schema.js";
import type { TaskDifficulty, TaskKind } from "../meta/types.js";
import type { RelayModelOffer, RelayModelsState } from "./roster.js";

export type RelayModelsTable = NonNullable<NonNullable<RelayArch["router"]>["relayModels"]>;

/** The table as relay.arch writes it, or undefined for an older relay.arch without one. */
export function relayModelsTable(arch: RelayArch = relayArch()): RelayModelsTable | undefined {
	return arch.router?.relayModels;
}

/** The jobs of one task, as `provider/id` model names. */
export interface RelayTaskPicks {
	/** Writes the first attempt. */
	coder: string;
	/** Writes the second attempt, only after the first fails a check (D-116), or races it on a hard task. */
	retry: string;
	/** Reviews the first attempt's code: never its family. */
	reviewer: string;
	/** Why, when a pick was learned here rather than taken from the table. */
	learned?: string;
}

type OnState = Extract<RelayModelsState, { on: true }>;

export const relayName = (slug: string) => `${RELAY_MODELS_PROVIDER}/${relaySlugOf(slug)}`;

/** The offer for a slug, when this account may use it. */
function usable(state: OnState, slug: string): RelayModelOffer | undefined {
	const bare = relaySlugOf(slug);
	return state.models.find((offer) => offer.slug === bare && offer.allowed);
}

/**
 * The model this account may use in a slug's place: itself, else the next of its tier from another family, else the
 * best of a cheaper tier. Never a dearer tier. With `writes`, only a model that may write code (D-119). Undefined when
 * the account may use nothing at or below it.
 */
export function usableInPlace(
	state: OnState,
	slug: string,
	options: { writes?: boolean } = {},
): RelayModelOffer | undefined {
	const bare = relaySlugOf(slug);
	const fitsJob = (offer: RelayModelOffer) => !options.writes || offer.writesCode;
	const own = usable(state, bare);
	if (own && fitsJob(own)) return own;
	const known = state.models.find((offer) => offer.slug === bare);
	const tierAt = RELAY_MODEL_TIERS.indexOf(known?.tier ?? "standard");
	const fits = (offer: RelayModelOffer) => offer.allowed && fitsJob(offer) && offer.slug !== bare;
	const sameTier = state.models.filter((offer) => offer.tier === (known?.tier ?? "standard") && fits(offer));
	const otherFamily = sameTier.find((offer) => offer.family !== known?.family);
	if (otherFamily) return otherFamily;
	for (const tier of RELAY_MODEL_TIERS.slice(tierAt + 1)) {
		const next = state.models.find((offer) => offer.tier === tier && fits(offer));
		if (next) return next;
	}
	return sameTier[0];
}

/** The first model of `order` this account may use whose family is none of `families`; else any such model it may use. */
export function otherFamily(
	state: OnState,
	order: readonly string[],
	families: ReadonlySet<RelayModelFamily>,
): RelayModelOffer | undefined {
	for (const slug of order) {
		const offer = usable(state, slug);
		if (offer && !families.has(offer.family)) return offer;
	}
	// None of the table's: the cheapest standard model, then any, of another family.
	const others = state.models.filter((offer) => offer.allowed && !families.has(offer.family));
	// Cheapest by what a task costs, cache counted only where the model caches (D-117), not by the list price alone.
	const byPrice = (left: RelayModelOffer, right: RelayModelOffer) =>
		relayTaskEstimateUsd(left, "medium") - relayTaskEstimateUsd(right, "medium");
	return (
		others.filter((offer) => offer.tier === "standard").sort(byPrice)[0] ?? [...others].sort(byPrice)[0] ?? undefined
	);
}

/** A model's family, from the account's roster. */
export function familyOf(state: OnState, name: string): RelayModelFamily | undefined {
	const bare = relaySlugOf(name);
	return state.models.find((offer) => offer.slug === bare)?.family;
}

/** The table's row for a task this hard: the same on every plan. */
function rowFor(table: RelayModelsTable, difficulty: TaskDifficulty) {
	return table.picks[difficulty];
}

/** The row's reviewers for a task of this kind: the kind's own list where the row has one (a refactor's, D-119). */
function reviewersFor(row: ReturnType<typeof rowFor>, kind: TaskKind | undefined): readonly string[] {
	const byKind = kind ? row.reviewerByKind?.[kind] : undefined;
	return byKind && byKind.length > 0 ? byKind : row.reviewer;
}

/**
 * Who codes, tries again and reviews a task this hard, before learning: the table's row, each pick replaced by what
 * this account may use, the reviewer of another family than the coder's.
 */
export function relayTaskPicks(
	state: OnState,
	difficulty: TaskDifficulty,
	table: RelayModelsTable | undefined = relayModelsTable(),
	kind?: TaskKind,
): RelayTaskPicks | undefined {
	if (!table) return undefined;
	const row = rowFor(table, difficulty);
	const tableCoder = usableInPlace(state, row.coder, { writes: true });
	if (!tableCoder) return undefined;
	const cheaper = cachedCheaper(state, tableCoder, difficulty);
	const coder = cheaper ?? tableCoder;
	const retryOffer = usableInPlace(state, row.retry, { writes: true });
	const retry =
		retryOffer && retryOffer.slug !== coder.slug ? retryOffer : (sameTierOther(state, coder) ?? retryOffer);
	const reviewer = otherFamily(state, reviewersFor(row, kind), new Set([coder.family]));
	return {
		coder: relayName(coder.slug),
		retry: relayName((retry ?? coder).slug),
		reviewer: relayName((reviewer ?? coder).slug),
		...(cheaper
			? {
					learned: `${cheaper.label} caches the context an agent resends each call, so a task this hard costs about ${usd(relayTaskEstimateUsd(cheaper, difficulty))} on it against ${usd(relayTaskEstimateUsd(tableCoder, difficulty))} on ${tableCoder.label}.`,
				}
			: {}),
	};
}

const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * The cost guard for long agent loops (D-117): an agent resends 60k to 70k tokens of context on every call, so a model
 * that caches them can cost less per task than a cheaper one that does not. When a model this account may use, of the
 * same tier as the table's coder or above, solved at least as much of Relay's exam, caches with a published cache price,
 * and costs less for a task this hard by `relayTaskEstimateUsd`, it codes instead. Only a caching model ever replaces the
 * table's pick this way; a model whose caching is unknown is counted at its full input price.
 */
export function cachedCheaper(
	state: OnState,
	pick: RelayModelOffer,
	difficulty: TaskDifficulty,
): RelayModelOffer | undefined {
	const rank = (offer: RelayModelOffer) => RELAY_MODEL_TIERS.indexOf(offer.tier);
	const own = relayTaskEstimateUsd(pick, difficulty);
	const candidates = state.models.filter(
		(offer) =>
			offer.allowed &&
			offer.slug !== pick.slug &&
			rank(offer) <= rank(pick) &&
			offer.writesCode &&
			(offer.exam?.tests ?? 0) >= (pick.exam?.tests ?? 0) &&
			relayEntryCacheReadPrice(offer) !== undefined &&
			relayTaskEstimateUsd(offer, difficulty) < own,
	);
	return candidates.sort(
		(left, right) => relayTaskEstimateUsd(left, difficulty) - relayTaskEstimateUsd(right, difficulty),
	)[0];
}

/** Another model of the same tier that may write code, of another family first. */
function sameTierOther(state: OnState, offer: RelayModelOffer): RelayModelOffer | undefined {
	const others = state.models.filter(
		(each) => each.allowed && each.writesCode && each.tier === offer.tier && each.slug !== offer.slug,
	);
	return others.find((each) => each.family !== offer.family) ?? others[0];
}

/**
 * The reviewer of code written on `codeModel` for a task this hard: the table's reviewers in order, the first of another
 * family than the code's.
 */
export function relayReviewerFor(
	state: OnState,
	difficulty: TaskDifficulty,
	codeModel: string,
	table: RelayModelsTable | undefined = relayModelsTable(),
	kind?: TaskKind,
): string | undefined {
	if (!table) return undefined;
	const family = familyOf(state, codeModel);
	const order = reviewersFor(rowFor(table, difficulty), kind);
	const offer = otherFamily(state, order, new Set(family ? [family] : []));
	return offer ? relayName(offer.slug) : undefined;
}

/** Who plans a long request into pieces: the table's planners, the first this account may use. */
export function relayPlanner(
	state: OnState,
	table: RelayModelsTable | undefined = relayModelsTable(),
): string | undefined {
	return firstUsable(state, table?.planner ?? []);
}

/** Who answers in the chat: questions, explanations and small edits (D-119). */
export function relayChatModel(
	state: OnState,
	table: RelayModelsTable | undefined = relayModelsTable(),
): string | undefined {
	return firstUsable(state, table?.chat ?? []);
}

/** The helper for small jobs inside a task (finding files, summaries, titles, commit messages, the request check). */
export function relayHelper(
	state: OnState,
	table: RelayModelsTable | undefined = relayModelsTable(),
): string | undefined {
	return firstUsable(state, table?.helpers ?? []);
}

/**
 * The final check of a combined result (D-115): the table's order, the first of a family none of the pieces' code was
 * written in.
 */
export function relayFinalCheck(
	state: OnState,
	codeModels: readonly string[],
	table: RelayModelsTable | undefined = relayModelsTable(),
): string | undefined {
	if (!table) return undefined;
	const families = new Set(
		codeModels.flatMap((name) => {
			const family = familyOf(state, name);
			return family ? [family] : [];
		}),
	);
	const offer = otherFamily(state, table.finalCheck, families);
	return offer ? relayName(offer.slug) : undefined;
}

function firstUsable(state: OnState, order: readonly string[]): string | undefined {
	for (const slug of order) {
		const offer = usable(state, slug);
		if (offer) return relayName(offer.slug);
	}
	const fallback = order[0] ? usableInPlace(state, order[0]) : undefined;
	return fallback ? relayName(fallback.slug) : undefined;
}
