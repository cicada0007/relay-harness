/**
 * The Report page's ids and filters (DASH-08, DASHBOARD §10 `GET /api/reports?repo=&since=`).
 *
 * The page and `GET /api/reports` narrow reports by this one rule, as the Runs page and `GET /api/runs` share
 * `run-filters.ts`. Plain functions over the API's types, with no Node or DOM, so the browser code shares them.
 */

import type { PanelReportRow } from "./api-types.js";
import { utcDayStart } from "./run-filters.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type ReportKind = PanelReportRow["kind"];

export interface ReportFilters {
	/** A queue's key, `owner/name`. */
	repo?: string;
	/** `run` or `task`. */
	kind?: string;
	/** Written on or after this UTC day (YYYY-MM-DD). `window` is left aside when it is given. */
	since?: string;
	/** Written in the last this many days: 7, 30, 90, or all. */
	window?: string;
}

/** The filters, in the order a link writes them. */
export const REPORT_FILTERS = ["repo", "kind", "since", "window"] as const;

/** `run/<owner>/<name>/<run id>` or `task/<owner>/<name>/<task id>`: a report's path under /api/reports/. */
export function reportIdOf(kind: ReportKind, queueKey: string, id: string): string {
	return `${kind}/${queueKey}/${id}`;
}

/** The filters a query names; empty values are left out. */
export function reportFiltersOf(params: URLSearchParams): ReportFilters {
	const filters: ReportFilters = {};
	for (const name of REPORT_FILTERS) {
		const value = params.get(name);
		if (value) filters[name] = value;
	}
	return filters;
}

/** The Reports page with these filters. */
export function reportsHref(filters: ReportFilters): string {
	const query = new URLSearchParams();
	for (const name of REPORT_FILTERS) {
		const value = filters[name];
		if (value) query.set(name, value);
	}
	const text = query.toString();
	return text ? `#/reports?${text}` : "#/reports";
}

/** A report's page. Each part of its id is a path segment of its own. */
export function reportHref(id: string): string {
	return `#/reports/${id.split("/").map(encodeURIComponent).join("/")}`;
}

/** Whether a report passes every filter that is set. */
export function reportMatches(row: PanelReportRow, filters: ReportFilters, now: number): boolean {
	if (filters.repo && row.queueKey !== filters.repo) return false;
	if (filters.kind && row.kind !== filters.kind) return false;
	const since = utcDayStart(filters.since);
	if (since !== undefined) return row.at >= since;
	const days = filters.window && filters.window !== "all" ? Number(filters.window) : undefined;
	return days === undefined || !Number.isFinite(days) || row.at >= now - days * DAY_MS;
}
