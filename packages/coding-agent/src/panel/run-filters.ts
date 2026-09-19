/**
 * The Runs page's filters (DASHBOARD §2 principle 4: every aggregate links to the runs that produced it).
 *
 * A number elsewhere links to `#/runs?…` with the filters that name its runs, and the page and `GET /api/runs` narrow
 * the runs by this one rule. Plain functions over the API's types, with no Node or DOM, so the browser code shares it.
 *
 * `from` and `to` are UTC days, as spend's days are. A run belongs to a day it was active on: it started before the day
 * ended, and it was still going, or last wrote to its log, once the day began. Any run that spent money on a day was
 * active on it, so a day's spend links to every run that could have spent it.
 */

import type { PanelBudget, PanelRunRow, PanelTaskSessionRow } from "./api-types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const BUDGETS: readonly string[] = ["turns", "spend", "time"] satisfies PanelBudget[];

export interface RunFilters {
	/** A queue's key, `owner/name`. */
	repo?: string;
	/** running, finished or stopped. */
	state?: string;
	/** A model the run's attempts used or its spend was paid to, the Decider's included. */
	model?: string;
	/** Runs started in the last this many days: 7, 30, 90, or all. `from` and `to` take its place when given. */
	window?: string;
	/** Active on or after this UTC day (YYYY-MM-DD). */
	from?: string;
	/** Active on or before this UTC day. */
	to?: string;
	/** A budget that stopped at least one of the run's attempts: turns, spend or time. */
	bound?: string;
}

/** The filters, in the order a link writes them. */
export const RUN_FILTERS = ["repo", "state", "model", "window", "from", "to", "bound"] as const;

/**
 * What the Runs page lists (DASH-09), as its `view` parameter names it: a row per queue run (the default), a row per
 * task session (each attempt of a task, grouped under its run), or the interactive sessions on this machine.
 */
export type RunsView = "runs" | "sessions" | "interactive";

export function runsViewOf(params: URLSearchParams): RunsView {
	const view = params.get("view");
	return view === "sessions" || view === "interactive" ? view : "runs";
}

/** The filters a query names; empty values are left out. */
export function runFiltersOf(params: URLSearchParams): RunFilters {
	const filters: RunFilters = {};
	for (const name of RUN_FILTERS) {
		const value = params.get(name);
		if (value) filters[name] = value;
	}
	return filters;
}

/** The Runs page with these filters, in one of its views: what an aggregate links to. */
export function runsHref(filters: RunFilters, view: RunsView = "runs"): string {
	const query = new URLSearchParams();
	if (view !== "runs") query.set("view", view);
	for (const name of RUN_FILTERS) {
		const value = filters[name];
		if (value) query.set(name, value);
	}
	const text = query.toString();
	return text ? `#/runs?${text}` : "#/runs";
}

/** The first moment of a UTC day given as YYYY-MM-DD, or undefined when it is not one. */
export function utcDayStart(day: string | undefined): number | undefined {
	if (!day || !DAY.test(day)) return undefined;
	const at = Date.parse(`${day}T00:00:00Z`);
	return Number.isFinite(at) ? at : undefined;
}

/** Whether a run passes every filter that is set. `now` is when a run that is still going was last active. */
export function runMatches(run: PanelRunRow, filters: RunFilters, now: number): boolean {
	if (filters.repo && run.queueKey !== filters.repo) return false;
	if (filters.state && run.state !== filters.state) return false;
	if (filters.model && !run.models.includes(filters.model) && !run.spentOn.includes(filters.model)) return false;
	if (filters.bound) {
		if (!BUDGETS.includes(filters.bound) || !run.bound?.[filters.bound as PanelBudget]) return false;
	}
	const from = utcDayStart(filters.from);
	const to = utcDayStart(filters.to);
	if (from !== undefined || to !== undefined) {
		const lastActive = run.state === "running" ? now : (run.finishedAt ?? run.lastEventAt ?? run.startedAt);
		if (from !== undefined && lastActive < from) return false;
		if (to !== undefined && run.startedAt >= to + DAY_MS) return false;
		return true;
	}
	const days = filters.window && filters.window !== "all" ? Number(filters.window) : undefined;
	return days === undefined || !Number.isFinite(days) || run.startedAt >= now - days * DAY_MS;
}

/**
 * Whether a task session passes the filters that name one attempt: the model it was paid to, and the budget that
 * stopped it. The rest name its run, which `runMatches` has already let through.
 */
export function sessionMatches(session: PanelTaskSessionRow, filters: RunFilters): boolean {
	if (filters.model && session.model !== filters.model) return false;
	if (filters.bound && session.budget !== filters.bound) return false;
	return true;
}
