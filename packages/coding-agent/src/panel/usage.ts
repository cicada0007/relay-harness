/**
 * Usage (DASHBOARD §4 Usage, §10 GET /api/usage): model spend between two UTC days, by day, repository or model.
 *
 * It sums the events the run reports sum (D-54): each attempt's own spend, and the Decider's for routing, consults and
 * reviews. So a range that holds whole runs comes to their reports' totals to the cent. Planning with `queue plan`
 * happens before any run and no run's report counts it, so it is shown beside the runs' spend, never inside it.
 *
 * Days are UTC, as the reports' dates and the ceilings' days are. Every row links to the runs behind it.
 *
 * Tokens by bucket (DASH-07) come from the same attempt records, each counted on the day it ended, for its repository
 * and for the model its spend went to. An attempt logged before records carried tokens is counted as unknown, never as
 * zero. The Decider's calls record their spend but not their tokens, so they are in no bucket.
 */

import { addTokens, NO_TOKENS } from "@relay/supervisor";
import type {
	PanelPriceSheet,
	PanelTokenBuckets,
	PanelTokenTally,
	PanelUsage,
	PanelUsageGroup,
	PanelUsageRow,
} from "./api-types.js";
import { HttpError } from "./http.js";
import { runsHref } from "./run-filters.js";
import { knownTokens } from "./run-log.js";
import type { PanelState } from "./state.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The range a page shows when it names none: the last 30 days, today included. */
export const USAGE_DEFAULT_DAYS = 30;
/** Two years of days is enough for a chart, and keeps one request from listing a century of empty ones. */
const MAX_RANGE_DAYS = 731;
const GROUPS: readonly PanelUsageGroup[] = ["day", "repo", "model"];
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export interface UsageQuery {
	/** The first day, as the query gives it (YYYY-MM-DD), or undefined for 29 days before `to`. */
	from?: string;
	/** The last day, inclusive, or undefined for today. */
	to?: string;
	group?: string;
}

/** `from`, `to` and `group` as a request's query gives them; `computeUsage` refuses what is not a day or a grouping. */
export function usageQuery(params: URLSearchParams): UsageQuery {
	const from = params.get("from") ?? undefined;
	const to = params.get("to") ?? undefined;
	const group = params.get("group") ?? undefined;
	return { ...(from ? { from } : {}), ...(to ? { to } : {}), ...(group ? { group } : {}) };
}

export async function computeUsage(
	state: PanelState,
	query: UsageQuery,
	prices: PanelPriceSheet,
	now = Date.now(),
): Promise<PanelUsage> {
	const group = groupOf(query.group);
	const toDay = query.to === undefined ? startOfDay(now) : dayStart(query.to, "to");
	const fromDay = query.from === undefined ? toDay - (USAGE_DEFAULT_DAYS - 1) * DAY_MS : dayStart(query.from, "from");
	if (fromDay > toDay) throw new HttpError(400, "from is after to. Give the first day, then the last.");
	if ((toDay - fromDay) / DAY_MS + 1 > MAX_RANGE_DAYS) {
		throw new HttpError(400, `Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
	}
	const end = toDay + DAY_MS;
	const within = (at: number) => at >= fromDay && at < end;
	const from = isoDay(fromDay);
	const to = isoDay(toDay);

	const rows = new Map<string, PanelUsageRow & { runIds: Set<string> }>();
	const rowFor = (key: string, label: string, href: string) => {
		let row = rows.get(key);
		if (!row) {
			row = {
				key,
				label,
				usd: 0,
				plansUsd: 0,
				runs: 0,
				tokens: { counted: 0, unknown: 0 },
				href,
				runIds: new Set(),
			};
			rows.set(key, row);
		}
		return row;
	};
	if (group === "day") {
		// Every day of the range, so a chart of it has no holes where nothing was spent.
		for (let day = fromDay; day < end; day += DAY_MS) {
			const key = isoDay(day);
			rowFor(key, key, runsHref({ from: key, to: key }));
		}
	}
	const keyOf = (item: { at: number; model: string }, queue: { key: string; name: string }) => {
		if (group === "day") {
			const day = isoDay(item.at);
			return rowFor(day, day, runsHref({ from: day, to: day }));
		}
		if (group === "repo") return rowFor(queue.key, queue.name, runsHref({ repo: queue.key, from, to }));
		return rowFor(item.model, item.model, runsHref({ model: item.model, from, to }));
	};

	let runsUsd = 0;
	let plansUsd = 0;
	let runs = 0;
	let resolved = 0;
	const bound: PanelUsage["bound"] = { attempts: 0, turns: 0, spend: 0, time: 0 };
	const tokens: PanelTokenTally = { counted: 0, unknown: 0 };
	for (const { queue, file, runs: queueRuns, plans } of await state.spendSince(fromDay)) {
		for (const { run, spend } of queueRuns) {
			let spent = false;
			for (const item of spend.items) {
				if (!within(item.at)) continue;
				spent = true;
				runsUsd += item.usd;
				const row = keyOf(item, queue);
				row.usd += item.usd;
				row.runIds.add(`${queue.key}/${run.id}`);
			}
			if (spent) runs++;
			for (const attempt of spend.attempts) {
				if (!within(attempt.at)) continue;
				bound.attempts++;
				if (attempt.budget) bound[attempt.budget]++;
				tally(tokens, attempt.tokens);
				tally(keyOf(attempt, queue).tokens, attempt.tokens);
			}
		}
		for (const item of plans) {
			if (!within(item.at)) continue;
			plansUsd += item.usd;
			const row = keyOf(item, queue);
			row.usd += item.usd;
			row.plansUsd += item.usd;
		}
		resolved += file.tasks.filter(
			(task) => task.status === "verified" && task.finishedAt !== undefined && within(task.finishedAt),
		).length;
	}

	const totalUsd = runsUsd + plansUsd;
	const ordered = [...rows.values()].map(({ runIds, ...row }) => ({
		...row,
		runs: runIds.size,
		tokens: shown(row.tokens),
	}));
	if (group === "day") ordered.sort((left, right) => left.key.localeCompare(right.key));
	else ordered.sort((left, right) => right.usd - left.usd || left.label.localeCompare(right.label));
	return {
		from,
		to,
		group,
		totalUsd,
		runsUsd,
		plansUsd,
		runs,
		rows: ordered,
		resolved: { count: resolved, ...(resolved > 0 ? { costPerTaskUsd: totalUsd / resolved } : {}) },
		bound,
		tokens: shown(tokens),
		prices,
		href: runsHref({ from, to }),
	};
}

/** Adds one attempt's tokens to a tally: to its buckets when its record names them, else to the unknown count. */
function tally(into: PanelTokenTally, used: PanelTokenBuckets | "unknown"): void {
	if (used === "unknown") {
		into.unknown++;
		return;
	}
	into.counted++;
	into.buckets = addTokens(into.buckets ?? NO_TOKENS, used);
}

/** A tally as the page gets it: buckets that are all zero beside unknown attempts are unknown too (`knownTokens`). */
function shown(tally: PanelTokenTally): PanelTokenTally {
	const buckets = knownTokens(tally.buckets, tally.unknown);
	return { ...(buckets ? { buckets } : {}), counted: tally.counted, unknown: tally.unknown };
}

function groupOf(value: string | undefined): PanelUsageGroup {
	if (value === undefined) return "day";
	if ((GROUPS as readonly string[]).includes(value)) return value as PanelUsageGroup;
	throw new HttpError(400, `group is ${GROUPS.join(", ")}.`);
}

function dayStart(value: string, name: string): number {
	const at = DATE.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
	if (!Number.isFinite(at) || isoDay(at) !== value) throw new HttpError(400, `${name} is a day, as YYYY-MM-DD.`);
	return at;
}

function startOfDay(at: number): number {
	return Math.floor(at / DAY_MS) * DAY_MS;
}

function isoDay(at: number): string {
	return new Date(at).toISOString().slice(0, 10);
}
