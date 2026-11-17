/**
 * The router's part of auto on Relay models (D-117): which model each of a task's Relay arms runs on, and the words
 * the route gives for it. The router (`meta/router/route.ts`) asks this only while Relay's own agent works on Relay
 * models because the person has no model of their own; Claude Code, Codex and a model set with /model are untouched.
 */

import { relayModelLabel, relayTaskEstimateUsd } from "@relay/ai";
import type { AutoModel, TaskProfile } from "../meta/types.js";
import { learnedSwap, type RelayModelStats } from "./learn.js";
import { familyOf, type RelayTaskPicks, relayReviewerFor, relayTaskPicks } from "./picks.js";
import type { RelayModelsState } from "./roster.js";

export interface RelayRouteModels {
	state: Extract<RelayModelsState, { on: true }>;
	/** What Relay models did here, by kind, difficulty and model (`learn.ts`). */
	stats?: RelayModelStats;
	/** relay.arch's `selfModel.minSamples`: never learn from fewer. */
	minSamples: number;
	/** `meta.race`: a hard task's attempts start at once (D-116). */
	race?: boolean;
}

/** The task's picks: the table's, with the coder swapped where this machine's results say another does better. */
export function relayPlanFor(models: RelayRouteModels, profile: TaskProfile): RelayTaskPicks | undefined {
	const picks = relayTaskPicks(models.state, profile.difficulty, undefined, profile.kind);
	if (!picks || !models.stats) return picks;
	const allowed = new Set(
		models.state.models.filter((offer) => offer.allowed && offer.writesCode).map((offer) => `relay/${offer.slug}`),
	);
	const swap = learnedSwap({
		stats: models.stats,
		kind: profile.kind,
		difficulty: profile.difficulty,
		pick: picks.coder,
		minSamples: models.minSamples,
		may: (model) => allowed.has(model),
	});
	if (!swap) return picks;
	const coder = swap.model;
	// The reviewer stays of another family than the new coder's; the second attempt is never the coder twice.
	const family = familyOf(models.state, coder);
	const reviewer =
		family && familyOf(models.state, picks.reviewer) === family
			? (relayReviewerFor(models.state, profile.difficulty, coder, undefined, profile.kind) ?? picks.reviewer)
			: picks.reviewer;
	const retry = picks.retry === coder ? picks.coder : picks.retry;
	return { coder, retry, reviewer, learned: swap.why };
}

/** The model of a task's nth Relay arm: the coder first, the second attempt after it. */
export function relayAutoFor(picks: RelayTaskPicks, index: number): AutoModel {
	return { model: index === 0 ? picks.coder : picks.retry };
}

/** The route's sentence for the task's Relay arms. */
export function relayRouteWords(
	models: RelayRouteModels,
	picks: RelayTaskPicks,
	profile: TaskProfile,
	relayArms: number,
	atOnce: boolean,
): string {
	const coder = relayModelLabel(picks.coder);
	const retry = relayModelLabel(picks.retry);
	const reviewOf = (model: string) => {
		const name = relayReviewerFor(models.state, profile.difficulty, model, undefined, profile.kind) ?? picks.reviewer;
		return relayModelLabel(name);
	};
	const parts: string[] = [];
	if (relayArms >= 2 && atOnce) {
		parts.push(`${coder} and ${retry} work it at once, and the first proven stops the other`);
	} else {
		parts.push(`${coder} writes it`);
		if (relayArms >= 2) parts.push(`${retry} tries again only if a check fails`);
	}
	const firstReviewer = relayModelLabel(picks.reviewer);
	if (relayArms >= 2 && reviewOf(picks.retry) !== firstReviewer) {
		parts.push(`${firstReviewer} reviews ${coder}'s work and ${reviewOf(picks.retry)} reviews ${retry}'s`);
	} else {
		parts.push(`${firstReviewer} reviews`);
	}
	// D-117: what the task is likely to cost from Relay credits, cache counted only where the model caches.
	const offer = models.state.models.find((each) => `relay/${each.slug}` === picks.coder);
	const estimate = offer
		? ` About $${relayTaskEstimateUsd(offer, profile.difficulty).toFixed(2)} a task from your Relay credits on ${coder}, by Relay's estimate for a task this hard.`
		: "";
	const sentence = `On Relay models: ${joinWords(parts)}.${estimate}`;
	return picks.learned ? `${sentence} ${picks.learned}` : sentence;
}

function joinWords(words: readonly string[]): string {
	return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}
