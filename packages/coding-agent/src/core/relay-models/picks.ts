/**
 * AUTO MODE ON RELAY MODELS (D-117): which Relay model does each job of a task.
 *
 * The founder, 17 Nov 2026: "In auto mode, Relay should choose the best model according to their task, so that it
 * changes according to their task. For one long-running task, it can spawn multiple subagents, and the 10 models should
 * be combined to get the best possible result." The table is relay.arch's `router.relayModels`:
 *
 *     difficulty   codes              second attempt*   reviews
 *     easy         Qwen3 Coder Next   Devstral 2        gpt-oss-120b
 *     medium       Qwen3 Coder Next   Devstral 2        DeepSeek V3.2
 *     hard         Kimi K3.1          GLM-5             GLM-5 (DeepSeek V3.2 for GLM-5's own code)
 *     hard, Free   GLM-5              DeepSeek V3.2     DeepSeek V3.2 (gpt-oss-120b for DeepSeek's own code)
 *
 *     * only after the first fails a check (D-116); with `meta.race` on, a hard task's two start at once.
 *
 * Planning a long request into pieces: Kimi K3.1 (GLM-5 on Free). The final check of the combined result: GLM-5. Helpers
 * inside a task (finding files, reading code, summaries, titles, commit messages, the request check): Nemotron Super 3,
 * then Qwen3 Coder 30B.
 *
 * Rules every pick follows:
 * - **Never the family it judges.** A reviewer and the final check are never of the family of the code they judge (Kimi,
 *   GLM, Qwen, Mistral, DeepSeek, OpenAI, NVIDIA): the table's list is walked in order for the first that is not.
 * - **What this account may use.** A model the plan does not include (Free: no frontier) or the roster does not list is
 *   replaced by the next model this account may use in the same tier, then in a cheaper tier; never a dearer one.
 * - **Learned, once there is evidence.** Once a model has at least the router's minimum samples of a kind and difficulty
 *   of task on this machine, the coder may be swapped for the model that verified more often there; between two that
 *   verified equally often, the cheaper. Never from fewer samples than the minimum (`relay-models/learn.ts`).
 */

import {
	RELAY_MODEL_TIERS,
	RELAY_MODELS_PROVIDER,
	type RelayModelFamily,
	relayEntryPrice,
	relaySlugOf,
} from "@relay/ai";
import { relayArch } from "../arch/arch.js";
import type { RelayArch } from "../arch/schema.js";
import type { TaskDifficulty } from "../meta/types.js";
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
 * The model this account may use in a slug's place: itself, else the next of its tier, else the best of a cheaper
 * tier. Never a dearer tier. Undefined when the account may use nothing at or below it.
 */
export function usableInPlace(state: OnState, slug: string): RelayModelOffer | undefined {
	const bare = relaySlugOf(slug);
	const own = usable(state, bare);
	if (own) return own;
	const known = state.models.find((offer) => offer.slug === bare);
	const tierAt = RELAY_MODEL_TIERS.indexOf(known?.tier ?? "standard");
	for (const tier of RELAY_MODEL_TIERS.slice(tierAt)) {
		const next = state.models.find((offer) => offer.tier === tier && offer.allowed);
		if (next) return next;
	}
	return undefined;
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
	const byPrice = (left: RelayModelOffer, right: RelayModelOffer) =>
		relayEntryPrice(left).output - relayEntryPrice(right).output;
	return (
		others.filter((offer) => offer.tier === "standard").sort(byPrice)[0] ?? [...others].sort(byPrice)[0] ?? undefined
	);
}

/** A model's family, from the account's roster. */
export function familyOf(state: OnState, name: string): RelayModelFamily | undefined {
	const bare = relaySlugOf(name);
	return state.models.find((offer) => offer.slug === bare)?.family;
}

/** The table's row for a task this hard on this plan: Free's own row where it has one. */
function rowFor(table: RelayModelsTable, difficulty: TaskDifficulty, plan: string) {
	return (plan === "free" ? table.free?.[difficulty] : undefined) ?? table.picks[difficulty];
}

/**
 * Who codes, tries again and reviews a task this hard, before learning: the table's row, each pick replaced by what
 * this account may use, the reviewer of another family than the coder's.
 */
export function relayTaskPicks(
	state: OnState,
	difficulty: TaskDifficulty,
	table: RelayModelsTable | undefined = relayModelsTable(),
): RelayTaskPicks | undefined {
	if (!table) return undefined;
	const row = rowFor(table, difficulty, state.plan);
	const coder = usableInPlace(state, row.coder);
	if (!coder) return undefined;
	const retryOffer = usableInPlace(state, row.retry);
	const retry =
		retryOffer && retryOffer.slug !== coder.slug ? retryOffer : (sameTierOther(state, coder) ?? retryOffer);
	const reviewer = otherFamily(state, row.reviewer, new Set([coder.family]));
	return {
		coder: relayName(coder.slug),
		retry: relayName((retry ?? coder).slug),
		reviewer: relayName((reviewer ?? coder).slug),
	};
}

function sameTierOther(state: OnState, offer: RelayModelOffer): RelayModelOffer | undefined {
	return state.models.find((each) => each.allowed && each.tier === offer.tier && each.slug !== offer.slug);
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
): string | undefined {
	if (!table) return undefined;
	const family = familyOf(state, codeModel);
	const order = rowFor(table, difficulty, state.plan).reviewer;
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
