/**
 * THE ROUTER, AS THE SNAPSHOT SENDS IT (PRO-04, DASHBOARD §5 Router).
 *
 * What `relay remote` adds so relayevals.com/control/connections (Model choice) shows what `relay panel`'s Models page shows: whether the
 * plan includes the router; each tier's model, whether the person set it, Relay chose it or it is the default model,
 * and its list best first; and spend split between the Decider and the workers for the last 30 days and the newest
 * runs, with the same tokens priced at the frontier model's list prices. Every number is read through the panel's own
 * functions (`panel/router-view.ts`), from the events the run reports sum (D-54), so the site shows the panel's figures
 * to the cent and never works them out again.
 *
 * ── NUMBERS, ENUMS AND CATALOGUE IDS ONLY (D-57) ──
 *
 * Model names are only ids the catalogue lists (the build's, or the one relay downloaded from relayevals.com), checked
 * here and matched by the site's regex: a model a person defines in `models.json` goes as `set` without its name, and a
 * tier setting's text is never sent. No token counts, only dollars. The price date of the frontier comparison is the
 * price sheet's (`pricing.asOf`, PRO-05), sent once: the frontier is a flagship, which a downloaded catalogue lists
 * whenever one is applied, so both dates are the same one.
 *
 * ── OPTIONAL ON THE SITE ──
 *
 * The block is an extension (`extensions.ts`): a site that has not deployed it refuses the snapshot, and the sync sends
 * it again without the block, which waits an hour before it is offered again.
 */

import type { PanelRoleSpend } from "../../panel/api-types.js";
import {
	catalogueModel,
	frontierModel,
	rangeRoleSpend,
	readRouterTiers,
	routerIncluded,
	runRoleSpend,
} from "../../panel/router-view.js";
import type { PanelState } from "../../panel/state.js";
import { getModelCatalogCachePath, loadModelCatalog, type ModelCatalogView } from "../model-catalog-cache.js";
import type { SnapshotExtension } from "./extensions.js";
import type { FleetSnapshot, FleetSnapshotServices } from "./snapshot.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A tier as the snapshot sends it: where its model came from, and catalogue ids only. */
export interface FleetRouterTier {
	source: "set" | "chosen" | "default";
	/** The model the tier uses, when it is a catalogue model; a model a machine defines itself is never named. */
	model?: string;
	/** Best first, catalogue models only. */
	candidates: string[];
}

export type FleetRoleSpend = PanelRoleSpend;

export interface FleetRouter {
	/** Whether the machine's plan includes the router (D-63), from its cached plan. */
	included: boolean;
	tiers: Record<"decider" | "strong" | "fast", FleetRouterTier>;
	/** The model the comparison prices at. Its price date is the snapshot's `pricing.asOf`. */
	frontier?: { model: string };
	/** The same 30 UTC days as `spend.monthUsd`, which the three roles add up to. Planning is the Decider's. */
	spend: FleetRoleSpend & { since: number; planningUsd: number };
	/** The newest runs across queues, each split as its report sums it. */
	runs: Array<FleetRoleSpend & { queueKey: string; id: string; startedAt: number }>;
}

export const ROUTER_LIMITS = { runs: 50, candidates: 10 } as const;

/** `provider/id` as the site's `FLEET_CATALOGUE_MODEL` takes it, at most 120 long. */
const CATALOGUE_ID = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:@~/-]+$/u;
const QUEUE_KEY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const RUN_ID = /^[A-Za-z0-9-]+$/u;

/** A model name the snapshot may carry: one the catalogue lists, so never text a person wrote. */
function catalogueId(name: string | undefined, catalogue: ModelCatalogView): string | undefined {
	return name !== undefined && name.length <= 120 && CATALOGUE_ID.test(name) && catalogueModel(name, catalogue)
		? name
		: undefined;
}

function money(value: number): number {
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function count(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function roleSpend(spend: PanelRoleSpend): FleetRoleSpend {
	return {
		deciderUsd: money(spend.deciderUsd),
		workerUsd: money(spend.workerUsd),
		unattributedUsd: money(spend.unattributedUsd),
		comparedUsd: money(spend.comparedUsd),
		frontierUsd: money(spend.frontierUsd),
	};
}

export async function fleetRouter(
	services: FleetSnapshotServices,
	state: PanelState,
	agentDir: string,
	now: number,
): Promise<FleetRouter> {
	const included = routerIncluded(agentDir, now);
	const catalogue = loadModelCatalog(getModelCatalogCachePath(agentDir));
	const frontier = frontierModel(catalogue);
	const { tiers } = await readRouterTiers(services, { router: included, agentDir });
	const tier = (role: "decider" | "strong" | "fast"): FleetRouterTier => {
		const found = tiers.find((entry) => entry.tier === role);
		const model = catalogueId(found?.model, catalogue);
		return {
			source: found?.source ?? "default",
			...(model ? { model } : {}),
			candidates: (found?.candidates ?? [])
				.flatMap((candidate) => catalogueId(candidate, catalogue) ?? [])
				.slice(0, ROUTER_LIMITS.candidates),
		};
	};
	const runs: FleetRouter["runs"] = [];
	for (const run of await state.allRuns()) {
		if (runs.length >= ROUTER_LIMITS.runs) break;
		if (!QUEUE_KEY.test(run.queueKey) || run.queueKey.length > 120) continue;
		if (!RUN_ID.test(run.id) || run.id.length > 40) continue;
		runs.push({
			queueKey: run.queueKey,
			id: run.id,
			startedAt: count(run.startedAt),
			...roleSpend(runRoleSpend(await state.runEvents(run.queueKey, run.id), frontier)),
		});
	}
	const spend = rangeRoleSpend(await state.eventsSince(now - 31 * DAY_MS), now, frontier);
	const frontierId = catalogueId(frontier?.model, catalogue);
	return {
		included,
		tiers: { decider: tier("decider"), strong: tier("strong"), fast: tier("fast") },
		...(frontierId ? { frontier: { model: frontierId } } : {}),
		spend: { since: count(spend.since), ...roleSpend(spend), planningUsd: money(spend.planningUsd) },
		runs,
	};
}

/** The router block as an extension the sync can leave out for a site that has not deployed it (extensions.ts). */
export const ROUTER_EXTENSION: SnapshotExtension = {
	name: "router",
	fields: ["router"],
	strip(snapshot: FleetSnapshot): void {
		delete snapshot.router;
	},
};
