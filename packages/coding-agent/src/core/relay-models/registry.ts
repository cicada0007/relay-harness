/**
 * Relay models in the model registry (D-117): listed under the `relay` provider while `relayModelsState` says they are
 * offered, signed in with the Relay account's token, each call carrying the task, its spend limit and the machine.
 */

import {
	type Api,
	configureRelayModels,
	type Model,
	RELAY_MODELS_API,
	RELAY_MODELS_PROVIDER,
	RELAY_ROSTER,
	relayEntryCacheReadPrice,
	relayEntryPrice,
	relayModelLabel,
	relayModelsBaseUrl,
	relayRosterEntry,
	relayThinkingLevelMap,
} from "@relay/ai";
import { APP_NAME } from "../../config.js";
import { loadRelayAccount, relayAccountPath } from "../relay-account/store.js";
import { RELAY_TASK_LIMIT_HEADER } from "../relay-credits/gateway.js";
import { planTaskLimitUsd } from "../relay-credits/task-limit.js";
import type { RelayModelOffer, RelayModelsState } from "./roster.js";

export const RELAY_MODELS_PROVIDER_NAME = "Relay models";

/** The task a session works, for the gateway: its id and its spend limit in dollars, read at each call. */
export interface RelayTaskContext {
	id: string;
	limitUsd?: () => number | undefined;
	/**
	 * Added 20 Nov 2026: which try of the task this is (the queue's attempt, 1 for the first). The gateway keeps one spend
	 * total per `x-relay-task`, so each try sends its own key (`relayTaskKey`) and its limit holds for that try.
	 */
	attempt?: number;
	/**
	 * Added 23 Nov 2026: the person gave this task its own limit from its stop (`Task.relayLimitUsd`, a paid plan), so
	 * `limitUsd` is sent as it is, above the plan's limit too, rather than held to the plan's.
	 */
	ownLimit?: boolean;
}

/**
 * The key a task's calls are counted under at Relay's gateway (`x-relay-task`), one per try (20 Nov 2026).
 *
 * THE LIMIT IS PER TRY (D-120). The gateway sums what a user spent under one key and refuses past the limit the call carries
 * (`x-relay-task-limit-usd`). With one key for every try, a task stopped at Free's $0.50 was refused at once when the
 * person went on "for another $0.50", and a paid plan's raised limit only bought the difference. Now the first try keeps
 * the bare task id (as before, so a run resumed across an update still counts what its try spent), and each later try is
 * `<id>.try<n>`: the gateway's limit and the queue's own spend budget, which is per attempt too, agree. A try resumed
 * after an interruption (the same attempt) keeps its key, and what it spent before still counts.
 *
 * The gateway takes `[A-Za-z0-9_.:-]` up to 120 characters; a key it would refuse is sent as the bare id instead.
 */
export function relayTaskKey(id: string, attempt?: number): string {
	if (attempt === undefined || !Number.isInteger(attempt) || attempt <= 1) return id;
	const key = `${id}.try${attempt}`;
	return /^[A-Za-z0-9_.:-]{1,120}$/u.test(key) ? key : id;
}

/** The registry's models for an account's roster: every model that is on, at the customer's price. */
export function relayRegistryModels(state: RelayModelsState, env: NodeJS.ProcessEnv = process.env): Model<Api>[] {
	if (!state.on) return [];
	const baseUrl = relayModelsBaseUrl(env);
	return state.models.map((offer) => {
		const price = relayEntryPrice(offer);
		// A cached token at its published cache price where the model caches; else at the input price, an upper bound.
		const cacheRead = relayEntryCacheReadPrice(offer) ?? price.input;
		const thinkingLevelMap = relayThinkingLevelMap(offer);
		return {
			id: offer.slug,
			name: offer.label,
			api: RELAY_MODELS_API,
			provider: RELAY_MODELS_PROVIDER,
			baseUrl,
			// Where Bedrock lets a caller set how hard it thinks, /effort offers the levels measured to differ (24 Nov 2026).
			reasoning: thinkingLevelMap !== undefined,
			...(thinkingLevelMap ? { thinkingLevelMap } : {}),
			input: ["text"],
			cost: { input: price.input, output: price.output, cacheRead, cacheWrite: price.input },
			contextWindow: offer.contextWindow,
			maxTokens: offer.maxTokens,
		} as Model<Api>;
	});
}

/** Tells the provider which models this account may use, for its same-tier fallback. */
export function configureRelayProvider(state: RelayModelsState): void {
	if (!state.on) {
		configureRelayModels({});
		return;
	}
	const allowed = new Set(state.models.filter((offer) => offer.allowed).map((offer) => offer.slug));
	configureRelayModels({ roster: state.models, allowed: (entry) => allowed.has(entry.slug) });
}

/**
 * Why this account cannot use a model of its roster, in one line; undefined when it can. Every plan may use every model
 * (23 Nov 2026), so only the gateway's own `allowed: false` for a model leaves it out.
 */
export function relayUnavailableReason(state: RelayModelsState, id: string): string | undefined {
	if (!state.on) return undefined;
	const offer = state.models.find((each) => each.slug === id);
	if (!offer || offer.allowed) return undefined;
	return `is not open to this account right now, Relay's site says (see ${APP_NAME} plans)`;
}

/** The account's token and Relay's headers for one call, or why there are none. */
export function relayRequestAuth(
	agentDir: string,
	task: RelayTaskContext | undefined,
): { ok: true; apiKey: string; headers: Record<string, string> } | { ok: false; error: string } {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (!account?.server) {
		return { ok: false, error: `Relay models need you signed in to Relay. Run ${APP_NAME} login.` };
	}
	const headers: Record<string, string> = {
		"x-relay-machine": account.producerId,
		...relayTaskHeaders(task, planTaskLimitUsd(agentDir)),
	};
	return { ok: true, apiKey: account.token, headers };
}

/**
 * The task a call is made for, as Relay's gateway reads it: its id (a queue task's, or the run's for a call about the
 * whole request), per try (`relayTaskKey`), and its spend limit, so the gateway counts the call against that limit.
 *
 * D-118: the limit is never above the plan's (Free $0.50, Pro $5, Team and Enterprise $10, or the person's
 * `credits.taskLimitUsd`, `planLimit`): a task with no budget of its own, or a larger one, is sent the plan's. Since 23
 * Nov 2026 a task the person gave its own limit from its stop (`ownLimit`) is sent that limit; the gateway still holds
 * Free to $0.50 whatever it is told.
 */
export function relayTaskHeaders(task: RelayTaskContext | undefined, planLimit?: number): Record<string, string> {
	if (!task) return {};
	const headers: Record<string, string> = { "x-relay-task": relayTaskKey(task.id, task.attempt) };
	const own = task.limitUsd?.();
	const limits = [own, task.ownLimit && own !== undefined ? undefined : planLimit].filter(
		(value): value is number => value !== undefined && Number.isFinite(value),
	);
	if (limits.length > 0) headers[RELAY_TASK_LIMIT_HEADER] = Math.min(...limits).toFixed(2);
	return headers;
}

/** The offers of a tier this account may use, best first. */
export function allowedOffers(state: RelayModelsState): RelayModelOffer[] {
	return state.on ? state.models.filter((offer) => offer.allowed) : [];
}

/**
 * What /effort says on a Relay model whose reasoning cannot be set (24 Nov 2026), in place of "Current model does not
 * support thinking": that it thinks at its own fixed level, and which Relay models let a person choose.
 */
export function relayEffortUnavailableLine(id: string, offers: ReadonlyArray<RelayModelOffer> = []): string {
	const roster = offers.length > 0 ? offers : RELAY_ROSTER.filter((entry) => entry.on);
	const label = relayModelLabel(id, roster.length > 0 ? roster : RELAY_ROSTER);
	const known = relayRosterEntry(id, roster) ?? relayRosterEntry(id);
	const fixed = known
		? `${label} thinks at its own fixed level: Amazon Bedrock has no setting that changes how hard it thinks.`
		: `${label} has no setting Relay knows for how hard it thinks.`;
	const choosable = roster.filter((entry) => entry.reasoning).map((entry) => entry.label);
	if (choosable.length === 0) return fixed;
	return `${fixed} Relay models where /effort works: ${choosable.join(", ")}. Switch with /model chat.`;
}
