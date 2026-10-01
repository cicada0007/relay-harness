/**
 * How numbers and words read in the panel, shared by the page and the server. Missing is a dash, never a zero.
 *
 * WHY SHARED. The run timeline is searched on the server, a page of records at a time (DASH-05), in the words the page
 * draws; so the words are made by one piece of code both sides import. Plain functions with no Node or DOM, as
 * `run-filters.ts`. The browser's own formats (a clock in the reader's locale) stay in `panel-client/src/format.ts`.
 */

import type { PanelBudget, PanelTokenBuckets } from "./api-types.js";

export const DASH = "—";

/** What each budget that can stop an attempt is called on the page. */
export const BUDGET_WORDS: Record<PanelBudget, string> = {
	turns: "turns",
	spend: "spend",
	time: "time",
};

export function usd(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return DASH;
	if (value > 0 && value < 0.01) return "<$0.01";
	return `$${value.toFixed(2)}`;
}

/** How a Claude plan model's dollars are labelled: the person pays through their Claude plan, not per token. */
export const CLAUDE_PLAN_COST_LABEL = "estimate at API list price";

/** Dollars spent on `model` (`provider/id`), labelled as an estimate when the model ran on the Claude plan route. */
export function usdFor(model: string | undefined, value: number | undefined): string {
	const text = usd(value);
	return model?.startsWith("claude-plan/") && text !== DASH ? `${text} (${CLAUDE_PLAN_COST_LABEL})` : text;
}

export function duration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return DASH;
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * A person's working time in minutes, to two figures (TEAM-14): 45 min, 4.5 min, 1.6 h, 26 h. Two figures because the
 * task horizon's numbers are estimates with a band around them; more would claim a precision they do not have.
 */
export function workTime(minutes: number | undefined): string {
	if (minutes === undefined || !Number.isFinite(minutes) || minutes < 0) return DASH;
	if (minutes < 1) return "under 1 min";
	if (minutes < 60) return `${Number(minutes.toPrecision(2))} min`;
	return `${Number((minutes / 60).toPrecision(2)).toLocaleString("en-US")} h`;
}

/** A size in bytes, short: 812 B, 4.2 KB, 18 MB. Shared since DASH-11, whose session lines say how long an output was. */
export function bytes(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return DASH;
	const units = ["B", "KB", "MB", "GB", "TB"];
	let amount = value;
	let unit = 0;
	while (amount >= 1024 && unit < units.length - 1) {
		amount /= 1024;
		unit++;
	}
	return `${amount >= 10 || unit === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[unit]}`;
}

export function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function firstLine(text: string | undefined, max = 140): string {
	const line = (text ?? "").split("\n").find((part) => part.trim()) ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function shortModel(model: string | undefined): string {
	if (!model) return DASH;
	const slash = model.indexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

/** A token count, short: 950, 84.2k, 1.23M. Missing is a dash, never a zero. */
export function tokenCount(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return DASH;
	if (value < 999.5) return String(Math.round(value));
	let short = "";
	// Three figures in the smallest unit that keeps them under 1,000, so 999,950 reads 1M rather than 1000k.
	for (const [unit, size] of [
		["k", 1e3],
		["M", 1e6],
		["B", 1e9],
	] as const) {
		const figures = Number((value / size).toPrecision(3));
		short = `${figures}${unit}`;
		if (figures < 1000) break;
	}
	return short;
}

/** A token count in full, for a screen reader or a tooltip: "1,234,567 tokens". */
export function tokensInFull(value: number): string {
	return `${Math.round(value).toLocaleString("en-US")} ${Math.round(value) === 1 ? "token" : "tokens"}`;
}

/** Every bucket together (DASH-07): the run header's total and the timeline's attempt-ended line. */
export function tokenTotal(buckets: PanelTokenBuckets): number {
	return buckets.input + buckets.output + buckets.cacheRead + buckets.cacheWrite;
}
