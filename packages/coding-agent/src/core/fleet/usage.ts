/**
 * RUNS AND USAGE, AS THIS MACHINE COUNTED THEM (PRO-05, D-64 C04).
 *
 * What `relay remote` adds to the snapshot so relayevals.com's Runs and Usage pages show the numbers `relay panel`
 * shows: for each run, the turns its attempts used, how many of them each budget stopped and their tokens by bucket;
 * for the last 30 days, the Usage page's own totals; and the price sheet those dollars were worked out with.
 *
 * ── THE SITE SHOWS THESE, IT NEVER WORKS THEM OUT AGAIN ──
 *
 * Every number is read through the functions the panel uses. A run's come from its summary (`foldRun` over the run's
 * attempt records, the records REPO-12's first result and the run report read), the window's from `computeUsage` (the
 * events the run reports sum, D-54). So a hosted page shows the local page's figures to the cent. The site gets no rate
 * to multiply tokens by into dollars, and must not: spend is never tokens times one price (DASH-07). The rates go so a
 * person can read what their machine priced with, nothing more.
 *
 * ── UNKNOWN IS NOT ZERO ──
 *
 * Tokens are absent, not zero, where the records name none (a log from before DASH-07), with the count of attempts
 * whose tokens are unknown beside them. A snapshot from a relay older than this sends none of these fields, and the
 * site says so rather than showing 0.
 *
 * ── NUMBERS, DAYS AND CATALOGUE IDS ONLY (D-57) ──
 *
 * Counts, dollars, UTC days and model ids. The price sheet names only models in the catalogue this build ships, by
 * their `provider/id`; a model a person defined in `models.json` is counted there, never named.
 */

import { type Api, getModels, getProviders, type KnownProvider, type Model } from "@relay/ai";
import type { PanelRunRow, PanelTokenBuckets, PanelTokenTally } from "../../panel/api-types.js";
import { readPriceSheet } from "../../panel/prices.js";
import type { PanelState } from "../../panel/state.js";
import { computeUsage } from "../../panel/usage.js";
import type { ModelRegistry } from "../model-registry.js";
import type { SnapshotExtension } from "./extensions.js";
import type { FleetSnapshot } from "./snapshot.js";

/** At most this many models in the window's rows and on the price sheet, the biggest spend first. */
export const USAGE_MODELS = 50;

/** Tokens by bucket, as attempt records carry them (DASH-07). Cache writes are billed apart, and shown apart. */
export interface FleetTokenBuckets {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** Tokens summed over attempts: `buckets` holds the attempts that recorded them; the unknown ones are counted apart. */
export interface FleetTokenTally {
	buckets?: FleetTokenBuckets;
	counted: number;
	unknown: number;
}

/** How many attempts each budget stopped (`AttemptRecord.budget`). Zero is a true zero: every record says. */
export interface FleetBound {
	turns: number;
	spend: number;
	time: number;
}

/** One run, from its attempt records: what `relay panel`'s Runs table shows beside its spend. */
export interface FleetRunUsage {
	/** Turns its attempts used: each record's, or the latest progress while an attempt has none yet. */
	turns: number;
	bound: FleetBound;
	/** Summed from the records of its attempts that ended; absent when none ended yet or none names tokens. */
	tokens?: FleetTokenBuckets;
	/** Attempts that used a model but whose records name no tokens. */
	tokensUnknown: number;
}

/** The last 30 days, today included, as `relay panel`'s Usage page counts them when it names no range. */
export interface FleetUsage {
	/** The first and last UTC day, inclusive (YYYY-MM-DD). */
	from: string;
	to: string;
	/** Every dollar in the window: what runs spent, and what planning spent before a run, which no report counts. */
	totalUsd: number;
	runsUsd: number;
	plansUsd: number;
	/** Runs that spent something in the window. */
	runs: number;
	/** Tasks verified in the window, and all spend over them. */
	resolved: number;
	costPerResolvedUsd?: number;
	/** Attempts that ended in the window, and how many each budget stopped. */
	bound: { attempts: number } & FleetBound;
	tokens: FleetTokenTally;
	/** The same window by model, the biggest spend first. */
	byModel: Array<{ model: string; usd: number; plansUsd: number; runs: number; tokens: FleetTokenTally }>;
}

/** The price sheet (DASHBOARD §4 Usage: "the price sheet and its date are shown"). */
export interface FleetPricing {
	/** The day the catalogue this build of Relay ships read its prices (UTC, YYYY-MM-DD). */
	asOf: string;
	/** When `models.json` in the agent folder, which can set prices of its own, last changed. */
	customChangedAt?: number;
	/**
	 * Dollars per million tokens for each catalogue model the window's spend or tokens went to, as this machine prices
	 * it now: from the catalogue, or from `models.json` where that sets its own.
	 */
	rates: Array<{
		model: string;
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		from: "catalogue" | "models.json";
	}>;
	/** Models in the window that the catalogue does not list, such as one defined in `models.json`: counted, not named. */
	uncatalogued: number;
}

/** A run's turns, bounds and tokens, from the summary `relay panel`'s Runs table shows. */
export function fleetRunUsage(run: PanelRunRow): FleetRunUsage {
	return {
		turns: count(run.turns),
		bound: bound(run.bound ?? {}),
		...(run.tokens ? { tokens: buckets(run.tokens) } : {}),
		tokensUnknown: count(run.tokensUnknown),
	};
}

/** The window's usage and its price sheet, the two top-level blocks this slice adds to the snapshot. */
export async function fleetUsageBlocks(
	state: PanelState,
	registry: ModelRegistry,
	agentDir: string,
	now: number,
): Promise<{ usage: FleetUsage; pricing: FleetPricing }> {
	const prices = await readPriceSheet(agentDir);
	const usage = await computeUsage(state, { group: "model" }, prices, now);
	const rows = usage.rows
		.filter((row) => row.usd > 0 || row.tokens.counted > 0 || row.tokens.unknown > 0)
		.slice(0, USAGE_MODELS);
	const costPerResolved = usage.resolved.costPerTaskUsd;
	return {
		usage: {
			from: usage.from,
			to: usage.to,
			totalUsd: money(usage.totalUsd),
			runsUsd: money(usage.runsUsd),
			plansUsd: money(usage.plansUsd),
			runs: count(usage.runs),
			resolved: count(usage.resolved.count),
			...(costPerResolved === undefined || !Number.isFinite(costPerResolved)
				? {}
				: { costPerResolvedUsd: money(costPerResolved) }),
			bound: { attempts: count(usage.bound.attempts), ...bound(usage.bound) },
			tokens: tally(usage.tokens),
			byModel: rows.map((row) => ({
				model: cleanText(row.key, 120) || "unknown model",
				usd: money(row.usd),
				plansUsd: money(row.plansUsd),
				runs: count(row.runs),
				tokens: tally(row.tokens),
			})),
		},
		pricing: {
			asOf: prices.asOf,
			...(prices.custom ? { customChangedAt: count(prices.custom.changedAt) } : {}),
			...rates(
				registry,
				rows.map((row) => row.key),
			),
		},
	};
}

/**
 * The rates of the catalogue models among `models`, as the registry has them now (a `models.json` override included),
 * and how many of `models` the catalogue does not list. "unknown model", where spend could not be put on a model, is
 * neither.
 */
function rates(registry: ModelRegistry, models: readonly string[]): Pick<FleetPricing, "rates" | "uncatalogued"> {
	const catalogue = catalogueModels();
	const found: FleetPricing["rates"] = [];
	let uncatalogued = 0;
	for (const key of new Set(models)) {
		if (key === "unknown model") continue;
		const listed = catalogue.get(key);
		if (!listed) {
			uncatalogued++;
			continue;
		}
		const slash = key.indexOf("/");
		const used = registry.find(key.slice(0, slash), key.slice(slash + 1)) ?? listed;
		found.push({
			model: key,
			input: money(used.cost.input),
			output: money(used.cost.output),
			cacheRead: money(used.cost.cacheRead),
			cacheWrite: money(used.cost.cacheWrite),
			from: sameCost(used, listed) ? "catalogue" : "models.json",
		});
	}
	return { rates: found, uncatalogued };
}

let catalogueCache: Map<string, Model<Api>> | undefined;

/** Every model the catalogue this build ships lists, by `provider/id`, as spend by model names them. */
function catalogueModels(): Map<string, Model<Api>> {
	if (!catalogueCache) {
		catalogueCache = new Map();
		for (const provider of getProviders()) {
			for (const model of getModels(provider as KnownProvider) as Model<Api>[]) {
				catalogueCache.set(`${provider}/${model.id}`, model);
			}
		}
	}
	return catalogueCache;
}

function sameCost(left: Model<Api>, right: Model<Api>): boolean {
	return (
		left.cost.input === right.cost.input &&
		left.cost.output === right.cost.output &&
		left.cost.cacheRead === right.cost.cacheRead &&
		left.cost.cacheWrite === right.cost.cacheWrite
	);
}

/* The snapshot's own rules for numbers and one-line text (snapshot.ts), repeated so this module needs nothing from it
   but its types. */

function count(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function money(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Control characters out, whitespace runs to one space, at most `max` UTF-16 units without splitting a character. */
function cleanText(text: string, max: number): string {
	const line = text
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	if (line.length <= max) return line;
	let cut = line.slice(0, max - 1);
	if (/[\ud800-\udbff]$/u.test(cut)) cut = cut.slice(0, -1);
	return `${cut}…`;
}

function bound(value: Partial<FleetBound>): FleetBound {
	return { turns: count(value.turns), spend: count(value.spend), time: count(value.time) };
}

function buckets(value: PanelTokenBuckets): FleetTokenBuckets {
	return {
		input: count(value.input),
		output: count(value.output),
		cacheRead: count(value.cacheRead),
		cacheWrite: count(value.cacheWrite),
	};
}

function tally(value: PanelTokenTally): FleetTokenTally {
	return {
		...(value.buckets ? { buckets: buckets(value.buckets) } : {}),
		counted: count(value.counted),
		unknown: count(value.unknown),
	};
}

/**
 * This slice's fields, for a site that does not know them yet: the two blocks, and each run's `usage`. Left out, the
 * snapshot is what 0.6.98 sent.
 */
export const USAGE_EXTENSION: SnapshotExtension = {
	name: "usage",
	fields: ["usage", "pricing", "queues[].runs[].usage"],
	strip(snapshot: FleetSnapshot): void {
		delete snapshot.usage;
		delete snapshot.pricing;
		for (const queue of snapshot.queues) {
			for (const run of queue.runs) delete run.usage;
		}
	},
};
