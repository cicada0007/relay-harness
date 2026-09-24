/**
 * The Router page (PRO-04, DASHBOARD §5 and §7 Router): each tier's best-first list of models and whether the person set
 * it or Relay chose it, and what the run spent by role, the Decider's and the workers', with the same tokens priced at
 * the frontier model's list prices beside it.
 *
 * SPEND BY ROLE IS THE REPORT'S SPEND, SPLIT. It is summed from the events the run reports sum (D-54), each event once,
 * and every event that spent money belongs to exactly one role: a worker's attempt (`attempt.finished`), or the
 * Decider's routing, consults, reviews and plans (`route.assigned`, `consult.direction`, `review.final`,
 * `plan.created`). So the roles add up to the run's spend to the cent, and a range's to the Usage page's. A run logged
 * before attempts carried their own cost has only its total (`run.cost`): that spend is counted and shown as not
 * attributed, never guessed into a role.
 *
 * THE FRONTIER COMPARISON IS A COMPARISON, NOT A SAVING. It takes the tokens each call recorded, bucket by bucket, and
 * prices them at the frontier model's rates in the catalogue this machine has (the build's, corrected by the last
 * downloaded one), with the date those rates were read. It is what
 * the same token counts would cost at list prices, not what a frontier run would have cost: another model would have
 * taken other turns, and another provider counts tokens its own way. Calls that recorded no tokens (the Decider's before
 * this slice, attempts before DASH-07) are left out of it and counted apart, never estimated.
 *
 * THE FRONTIER MODEL is the first model on the Decider's best-first list (D-60) that the catalogue prices: the model
 * Relay itself ranks most capable, and the one it puts on the hardest role. A fixed model with a dated price, so the
 * comparison means the same on every machine and does not move when a person changes a tier.
 */

import type { Api, Model } from "@relay/ai";
import { type TokenBuckets, tokenBucketsOf } from "@relay/supervisor";
import { getModelCatalogCachePath, loadModelCatalog, type ModelCatalogView } from "../core/model-catalog-cache.js";
import { ModelHealth, TEAM_CANDIDATES, TEAM_ROLES } from "../core/model-team.js";
import { loadRouting } from "../core/queue/router.js";
import { cachedPlan } from "../core/relay-account/plan.js";
import type { PanelEvent, PanelRoleSpend, PanelRouterRun, PanelRouterTier, PanelRouterView } from "./api-types.js";
import { eventCost } from "./run-log.js";
import type { SetupServices } from "./setup.js";
import { type PanelState, startOfUtcDay, withRunTotal } from "./state.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How many of the newest runs the page lists with their split. */
export const ROUTER_RUNS = 20;

/* ────────────────────────────────────────────────────────────────────────────
   WHO WAS PAID
   ──────────────────────────────────────────────────────────────────────────── */

export type SpendRole = "decider" | "worker";

/**
 * The role an event's spend went to. The same events `eventCost` prices, and no others, so every dollar a run spent has
 * one answer: a worker, the Decider, or (for a run that logged only its total) nobody that can be told.
 */
export function spendRole(event: PanelEvent): SpendRole | "unattributed" | undefined {
	switch (event.type) {
		case "attempt.finished":
			return "worker";
		case "route.assigned":
		case "consult.direction":
		case "review.final":
		case "plan.created":
			return "decider";
		case "run.cost":
			return "unattributed";
		default:
			return undefined;
	}
}

/* ────────────────────────────────────────────────────────────────────────────
   THE FRONTIER MODEL AND ITS LIST PRICES
   ──────────────────────────────────────────────────────────────────────────── */

export interface FrontierModel {
	/** `provider/id`, a catalogue id. */
	model: string;
	name: string;
	/** US dollars per million tokens, by bucket, as the catalogue lists them. */
	cost: Model<Api>["cost"];
	/** The day these prices were read: the downloaded catalogue's when it listed the model, else the build's. */
	pricesAsOf: string;
}

/**
 * The model the catalogue lists under `provider/id`, or undefined. Never a machine's `models.json`. Without a
 * `catalogue`, the one this build ships.
 */
export function catalogueModel(name: string, catalogue: ModelCatalogView = loadModelCatalog()): Model<Api> | undefined {
	const slash = name.indexOf("/");
	if (slash <= 0) return undefined;
	return catalogue.find(name.slice(0, slash), name.slice(slash + 1));
}

/** The first model on the Decider's best-first list that the catalogue prices; undefined if none is (see the header). */
export function frontierModel(catalogue: ModelCatalogView = loadModelCatalog()): FrontierModel | undefined {
	for (const name of TEAM_CANDIDATES.decider) {
		const model = catalogueModel(name, catalogue);
		if (model && (model.cost.input > 0 || model.cost.output > 0)) {
			return {
				model: name,
				name: model.name,
				cost: { ...model.cost },
				pricesAsOf: catalogue.priceDate(model.provider, model.id),
			};
		}
	}
	return undefined;
}

/** Tokens at a model's list prices, bucket by bucket, in the order `calculateCost` adds them. */
export function priceTokens(tokens: TokenBuckets, cost: Model<Api>["cost"]): number {
	return (
		(cost.input / 1_000_000) * tokens.input +
		(cost.output / 1_000_000) * tokens.output +
		(cost.cacheRead / 1_000_000) * tokens.cacheRead +
		(cost.cacheWrite / 1_000_000) * tokens.cacheWrite
	);
}

/* ────────────────────────────────────────────────────────────────────────────
   SPEND BY ROLE
   ──────────────────────────────────────────────────────────────────────────── */

export function emptyRoleSpend(): PanelRoleSpend {
	return { deciderUsd: 0, workerUsd: 0, unattributedUsd: 0, comparedUsd: 0, frontierUsd: 0 };
}

/** Adds one event's spend to its role, and to the comparison when it recorded its tokens. */
export function addRoleSpend(spend: PanelRoleSpend, event: PanelEvent, frontier: FrontierModel | undefined): void {
	const usd = eventCost(event);
	const role = spendRole(event);
	if (usd <= 0 || role === undefined) return;
	if (role === "decider") spend.deciderUsd += usd;
	else if (role === "worker") spend.workerUsd += usd;
	else spend.unattributedUsd += usd;
	const tokens = role === "unattributed" ? undefined : tokenBucketsOf(event.tokens);
	if (tokens && frontier) {
		spend.comparedUsd += usd;
		spend.frontierUsd += priceTokens(tokens, frontier.cost);
	}
}

/** One run's spend by role, from its whole log, as its report sums it. */
export function runRoleSpend(events: readonly PanelEvent[], frontier: FrontierModel | undefined): PanelRoleSpend {
	const spend = emptyRoleSpend();
	for (const event of withRunTotal(events)) addRoleSpend(spend, event, frontier);
	return spend;
}

/** What a split adds up to: the run's or the range's spend. */
export function roleTotal(spend: PanelRoleSpend): number {
	return spend.deciderUsd + spend.workerUsd + spend.unattributedUsd;
}

/**
 * Spend by role over the last 30 UTC days, the window the Overview and the fleet snapshot's `monthUsd` use
 * (`computeSpend`), from the same events, so the three add up to that total. Planning before runs is the Decider's, and
 * is also given on its own, as the report and the Usage page set it apart.
 */
export function rangeRoleSpend(
	queues: ReadonlyArray<{ events: readonly PanelEvent[] }>,
	now: number,
	frontier: FrontierModel | undefined,
): PanelRouterView["spend"] {
	const since = startOfUtcDay(now) - 29 * DAY_MS;
	const spend = emptyRoleSpend();
	let planningUsd = 0;
	for (const { events } of queues) {
		for (const event of events) {
			const at = Date.parse(event.ts);
			if (!Number.isFinite(at) || at < since) continue;
			addRoleSpend(spend, event, frontier);
			if (event.type === "plan.created") planningUsd += eventCost(event);
		}
	}
	return { since, ...spend, planningUsd, totalUsd: roleTotal(spend) };
}

/* ────────────────────────────────────────────────────────────────────────────
   THE TIERS
   ──────────────────────────────────────────────────────────────────────────── */

type RouterServices = Omit<SetupServices, "state">;

/**
 * Each tier as a run would resolve it now: the model, whether the settings set it, the team chose it from its list
 * (D-60), or it fell back to the default model (D-20; on Free, every tier, D-63), and its best-first list. A set tier's
 * list is its one model, since a person's own model is never replaced; a chosen tier's is the team's list; a default
 * tier's is the default model.
 */
export async function readRouterTiers(
	services: RouterServices,
	options: { router: boolean; agentDir?: string },
): Promise<{ tiers: PanelRouterTier[]; problem?: string }> {
	const settings = services.settingsManager;
	try {
		const routing = await loadRouting({
			settings,
			registry: services.modelRegistry,
			router: options.router,
			...(options.agentDir ? { health: ModelHealth.create(options.agentDir) } : {}),
		});
		return {
			tiers: TEAM_ROLES.map((tier): PanelRouterTier => {
				const model = routing.policy.tiers[tier];
				if (!routing.unset.includes(tier)) return { tier, source: "set", model, candidates: [model] };
				if (routing.auto.includes(tier)) {
					return { tier, source: "chosen", model, candidates: [...TEAM_CANDIDATES[tier]] };
				}
				return { tier, source: "default", model, candidates: [model] };
			}),
		};
	} catch (error) {
		// A setting that no longer resolves stops a run at its start; the page says so and shows what is written.
		const configured = options.router ? settings.getModelsSettings().tiers : undefined;
		return {
			tiers: TEAM_ROLES.map((tier): PanelRouterTier => {
				const spec = configured?.[tier]?.trim();
				return spec
					? { tier, source: "set", model: spec, candidates: [spec] }
					: { tier, source: "default", candidates: [] };
			}),
			problem: error instanceof Error ? error.message : String(error),
		};
	}
}

/* ────────────────────────────────────────────────────────────────────────────
   THE PAGE
   ──────────────────────────────────────────────────────────────────────────── */

/** Whether this machine's plan includes the router (D-63), from its cached plan: never the network. */
export function routerIncluded(agentDir: string, now = Date.now()): boolean {
	return cachedPlan(agentDir, now).plan.limits.router;
}

/** `GET /api/router` (DASHBOARD §10): the tiers, and spend by role over 30 days and for the newest runs. */
export async function readRouterView(
	services: RouterServices,
	state: PanelState,
	options: { agentDir: string; now?: number; runs?: number },
): Promise<PanelRouterView> {
	const now = options.now ?? Date.now();
	const included = routerIncluded(options.agentDir, now);
	const frontier = frontierModel(loadModelCatalog(getModelCatalogCachePath(options.agentDir)));
	const { tiers, problem } = await readRouterTiers(services, { router: included, agentDir: options.agentDir });
	const runs: PanelRouterRun[] = [];
	for (const run of (await state.allRuns()).slice(0, options.runs ?? ROUTER_RUNS)) {
		const spend = runRoleSpend(await state.runEvents(run.queueKey, run.id), frontier);
		runs.push({
			queueKey: run.queueKey,
			queueName: run.queueName,
			runId: run.id,
			startedAt: run.startedAt,
			...spend,
			totalUsd: roleTotal(spend),
		});
	}
	return {
		included,
		tiers,
		...(problem ? { problem } : {}),
		...(frontier
			? {
					frontier: {
						model: frontier.model,
						name: frontier.name,
						pricesAsOf: frontier.pricesAsOf,
						perMillion: {
							input: frontier.cost.input,
							output: frontier.cost.output,
							cacheRead: frontier.cost.cacheRead,
							cacheWrite: frontier.cost.cacheWrite,
						},
					},
				}
			: {}),
		spend: rangeRoleSpend(await state.eventsSince(now - 31 * DAY_MS), now, frontier),
		runs,
	};
}
