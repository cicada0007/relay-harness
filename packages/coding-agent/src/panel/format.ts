/**
 * How numbers and words read in the panel, shared by the page and the server. Missing is a dash, never a zero.
 *
 * WHY SHARED. The run timeline is searched on the server, a page of records at a time (DASH-05), in the words the page
 * draws; so the words are made by one piece of code both sides import. Plain functions with no Node or DOM, as
 * `run-filters.ts`. The browser's own formats (a clock in the reader's locale) stay in `panel-client/src/format.ts`.
 */

import type { PanelBudget } from "./api-types.js";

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

export function duration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return DASH;
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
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
