/** The panel's recurring pieces: a page heading, sections, tables, tiles and sparklines. */

import type {
	PanelBudget,
	PanelParkedRate,
	PanelPriceSheet,
	PanelRunStart,
	PanelTokenBuckets,
} from "../../src/panel/api-types.js";
import { type Child, confirmButton, h, toast } from "./dom.js";
import { BUDGET_WORDS, DASH, dateTime, tokenCount, tokensInFull, tokenTotal } from "./format.js";

export { BUDGET_WORDS, tokenTotal };

/** Said beside every control that starts a run, on Free, before it starts (D-64). */
export const ATTACHED_RUN_NOTE =
	"On Free, this run works while the panel is open. Closing the panel stops it and puts its task back in the queue.";

/** Said while a run this panel started on Free is working (D-64). */
export const ATTACHED_RUN_LIVE =
	"This run is attached to the panel. Closing the panel stops it and puts its task back in the queue.";

/** What a run control adds to its request once the person has confirmed an attached run (D-64). */
export type RunConfirmation = { attached?: true };

/**
 * A control that starts a run. On Free the run is attached to the panel (D-64), so the control takes a second click,
 * and the view shows ATTACHED_RUN_NOTE beside it. `start` is given what to add to the request: the server starts an
 * attached run only when the request says the person confirmed one.
 */
export function runButton(
	label: string,
	options: { attached?: boolean; disabled?: boolean; title?: string; className?: string },
	start: (confirmed: RunConfirmation) => void,
): HTMLButtonElement {
	const className = options.className ?? "primary";
	const button = options.attached
		? confirmButton(label, "Click again to start", () => start({ attached: true }), className)
		: h("button", { class: className, type: "button", onclick: () => start({}) }, label);
	button.disabled = options.disabled === true;
	if (options.title) button.title = options.title;
	return button;
}

/** What a started run is told: on Free, that it lasts as long as the panel. */
export function runStarted(started: PanelRunStart): string {
	if (started.alreadyRunning) return "A run is already working this queue.";
	return started.attached
		? "The run started. It works while the panel is open."
		: "The run started. It keeps going if you close this page.";
}

export function pageHead(eyebrow: string, title: string, lede?: Child, actions?: Child): HTMLElement {
	return h(
		"div",
		{ class: "page-head" },
		h(
			"div",
			{},
			h("p", { class: "eyebrow" }, eyebrow),
			h("h1", {}, title),
			lede ? h("p", { class: "lede" }, lede) : null,
		),
		actions ? h("div", { class: "row" }, actions) : null,
	);
}

export function section(title: string, ...children: Child[]): HTMLElement {
	return h("section", { class: "stack" }, h("h2", {}, title), ...children);
}

export interface Column<T> {
	label: string;
	cell: (row: T) => Child;
	class?: string;
}

/** A table in a card. `onRow` makes each row open something; the first link in a row stays keyboard-reachable. */
export function table<T>(
	columns: Array<Column<T>>,
	rows: readonly T[],
	options: { onRow?: (row: T) => void; empty?: string } = {},
): HTMLElement {
	if (rows.length === 0) {
		return h("div", { class: "empty" }, h("p", {}, options.empty ?? "Nothing to show yet."));
	}
	return h(
		"div",
		{ class: "card flush table-wrap" },
		h(
			"table",
			{},
			h(
				"thead",
				{},
				h(
					"tr",
					{},
					columns.map((column) => h("th", {}, column.label)),
				),
			),
			h(
				"tbody",
				{},
				rows.map((row) =>
					h(
						"tr",
						options.onRow
							? {
									class: "clickable",
									onclick: (event: Event) => {
										const target = event.target as HTMLElement;
										if (target.closest("a, button, input, select, textarea, summary")) return;
										options.onRow?.(row);
									},
								}
							: {},
						columns.map((column) => h("td", column.class ? { class: column.class } : {}, column.cell(row))),
					),
				),
			),
		),
	);
}

/** A sparkline of daily values. Null days are drawn as gaps, never as zeros. */
export function sparkline(values: ReadonlyArray<number | null>, label: string): HTMLElement {
	const numbers = values.filter((value): value is number => value !== null);
	const max = Math.max(...numbers, 0.000001);
	return h(
		"div",
		{ class: "spark", role: "img", "aria-label": label },
		values.map((value, index) =>
			h("span", {
				class: [index === values.length - 1 ? "today" : "", value === null ? "gap" : ""].filter(Boolean).join(" "),
				style: `height: ${value === null ? 0 : Math.max(4, (value / max) * 100)}%`,
			}),
		),
	);
}

export function tile(label: string, value: string, note: Child, extra?: Child): HTMLElement {
	return h(
		"div",
		{ class: "tile" },
		h("span", { class: "eyebrow" }, label),
		h("span", { class: "value" }, value),
		h("span", { class: "note" }, note),
		extra,
	);
}

/** A tile that opens what its number counts (DASHBOARD §2 principle 4: every aggregate links to what produced it). */
export function linkTile(label: string, value: string, note: Child, href: string, extra?: Child): HTMLElement {
	return h(
		"a",
		{ class: "tile link", href },
		h("span", { class: "row between" }, h("span", { class: "eyebrow" }, label), h("span", { class: "more" }, "→")),
		h("span", { class: "value" }, value),
		h("span", { class: "note" }, note),
		extra,
	);
}

/** The price sheet every spend was worked out with. The shell reads it with the navigation, for every page. */
let priceSheet: PanelPriceSheet | undefined;

export function setPriceSheet(sheet: PanelPriceSheet): void {
	priceSheet = sheet;
}

/**
 * "Prices as of 10 Sep 2026": said wherever spend is shown (DASHBOARD §4 Usage), with this machine's models.json when
 * it sets prices of its own. Empty until the shell has read the sheet.
 */
export function pricesNote(sheet: PanelPriceSheet | undefined = priceSheet): string {
	if (!sheet) return "";
	const day = new Date(`${sheet.asOf}T00:00:00Z`).toLocaleDateString([], {
		day: "numeric",
		month: "short",
		year: "numeric",
		timeZone: "UTC",
	});
	const custom = sheet.custom ? `, and this machine's models.json (changed ${dateTime(sheet.custom.changedAt)})` : "";
	return `Prices as of ${day}, from the model catalogue this build of Relay ships${custom}.`;
}

/**
 * The counter-indicator beside an autonomy control (DASHBOARD §2 principle 5), with what it is computed over: the tasks
 * that finished in the window, from the queues' own task records.
 */
export function parkedRateText(rate: PanelParkedRate): string {
	if (rate.finished === 0) return `no task finished in the last ${rate.windowDays} days, so no parked rate yet`;
	return `parked ${rate.parked} of the ${rate.finished} tasks that finished in the last ${rate.windowDays} days (${Math.round((rate.parked / rate.finished) * 100)}%)`;
}

/** "turns ×2 · spend", or a dash: how many of a run's attempts each budget stopped. */
export function boundLabel(bound: Partial<Record<PanelBudget, number>> | undefined): string {
	const parts = (Object.keys(BUDGET_WORDS) as PanelBudget[]).flatMap((budget) => {
		const count = bound?.[budget] ?? 0;
		return count > 0 ? [count > 1 ? `${BUDGET_WORDS[budget]} ×${count}` : BUDGET_WORDS[budget]] : [];
	});
	return parts.join(" · ") || DASH;
}

export function kv(pairs: Array<[string, Child]>): HTMLElement {
	return h(
		"dl",
		{ class: "kv" },
		pairs.flatMap(([name, value]) => [
			h("dt", {}, name),
			h("dd", {}, value === undefined || value === "" ? DASH : value),
		]),
	);
}

/** A labelled chip for a state that is not a task status: on, off, missing, stale. */
export function flag(kind: "on" | "off" | "warn" | "none", text: string): HTMLSpanElement {
	return h("span", { class: `flag ${kind}` }, text);
}

/** The token buckets in the order every page lists them (DASH-07). Cache writes come last and are drawn apart. */
export const TOKEN_BUCKET_WORDS: ReadonlyArray<{ bucket: keyof PanelTokenBuckets; label: string }> = [
	{ bucket: "input", label: "Input" },
	{ bucket: "output", label: "Output" },
	{ bucket: "cacheRead", label: "Cache read" },
	{ bucket: "cacheWrite", label: "Cache write" },
];

/** "Input 1.2M · output 84k · cache read 3.4M · cache write 210k". */
export function bucketsLine(buckets: PanelTokenBuckets): string {
	return TOKEN_BUCKET_WORDS.map(
		({ bucket, label }, index) => `${index === 0 ? label : label.toLowerCase()} ${tokenCount(buckets[bucket])}`,
	).join(" · ");
}

/** One bar of a bar list: what it is and how much. A value that is unknown has no bar. */
export interface BarEntry {
	label: string;
	value: number | undefined;
	/** The value as the row shows it. */
	text: string;
	/** What a screen reader hears for the bar. */
	spoken: string;
	/** Drawn below a rule and hatched: a quantity that must not be read as one of the others. */
	apart?: boolean;
}

/**
 * Labelled horizontal bars, each scaled to the largest, with its value beside it. Plain elements and theme tokens, no
 * chart library (D-53). Each bar is an image with its own label; the name and number beside it are hidden from a screen
 * reader so the row is heard once.
 */
export function barList(entries: readonly BarEntry[], label: string): HTMLElement {
	const max = Math.max(0, ...entries.map((entry) => entry.value ?? 0));
	return h(
		"div",
		{ class: "bars", role: "group", "aria-label": label },
		entries.map((entry) =>
			h(
				"div",
				{ class: `bar-row${entry.apart ? " apart" : ""}` },
				h("span", { class: "name", title: entry.label, "aria-hidden": "true" }, entry.label),
				h(
					"div",
					{ class: "bar", role: "img", "aria-label": entry.spoken },
					entry.value === undefined
						? null
						: h("span", {
								style: `width: ${max > 0 ? Math.max(entry.value > 0 ? 1 : 0, (entry.value / max) * 100) : 0}%`,
							}),
				),
				h("span", { class: "num", "aria-hidden": "true" }, entry.text),
			),
		),
	);
}

/**
 * Tokens by bucket as a small bar chart (DASHBOARD §4 Usage): input, output and cache reads, then cache writes below a
 * rule and hatched. Providers bill cache writes apart, above input, and a chart that folds them into input hides that.
 */
export function tokenBars(buckets: PanelTokenBuckets, label: string): HTMLElement {
	return barList(
		TOKEN_BUCKET_WORDS.map(({ bucket, label: name }) => ({
			label: name,
			value: buckets[bucket],
			text: tokenCount(buckets[bucket]),
			spoken: `${name}: ${tokensInFull(buckets[bucket])}`,
			apart: bucket === "cacheWrite",
		})),
		label,
	);
}

/** A bar for a used part of a budget. */
export function meter(used: number | undefined, limit: number | undefined, label: string): HTMLElement {
	const ratio = used !== undefined && limit !== undefined && limit > 0 ? Math.min(1, used / limit) : 0;
	return h(
		"div",
		{ class: "meter", role: "img", "aria-label": label },
		h("span", { style: `width: ${Math.round(ratio * 100)}%`, class: ratio >= 0.9 ? "full" : "" }),
	);
}

/** Runs a change, says what happened, and redraws. Errors are said, never thrown into the page. */
export function act<T>(
	work: () => Promise<T>,
	done: string | ((result: T) => string),
	after?: (result: T) => unknown,
): void {
	work()
		.then((result) => {
			toast(typeof done === "string" ? done : done(result));
			return after?.(result);
		})
		.catch((error: Error) => toast(error.message, "error"));
}

/** A command a person can copy, in a terminal block. */
export function commandBlock(command: string): HTMLElement {
	return h(
		"div",
		{ class: "term cmd" },
		h("span", { class: "dim" }, "$ "),
		command,
		h(
			"button",
			{
				type: "button",
				class: "copy",
				onclick: () => {
					navigator.clipboard
						.writeText(command)
						.then(() => toast("Copied."))
						.catch(() => toast("Copy did not work; select the text instead.", "error"));
				},
			},
			"Copy",
		),
	);
}

/** Fields whose values survive a redraw: a view keeps one of these per form. */
export class FieldSet {
	private readonly fields = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();

	input(name: string, attributes: Record<string, string | number | boolean | undefined> = {}): HTMLInputElement {
		const existing = this.fields.get(name);
		if (existing instanceof HTMLInputElement) return existing;
		const element = h("input", { type: "text", name, ...attributes });
		this.fields.set(name, element);
		return element;
	}

	textarea(name: string, attributes: Record<string, string | number | boolean | undefined> = {}): HTMLTextAreaElement {
		const existing = this.fields.get(name);
		if (existing instanceof HTMLTextAreaElement) return existing;
		const element = h("textarea", { name, ...attributes });
		this.fields.set(name, element);
		return element;
	}

	select(
		name: string,
		options: Array<{ value: string; label: string; disabled?: boolean }>,
		selected?: string,
	): HTMLSelectElement {
		const existing = this.fields.get(name);
		const signature = JSON.stringify(options);
		if (existing instanceof HTMLSelectElement && existing.dataset.signature === signature) return existing;
		const previous = existing instanceof HTMLSelectElement ? existing.value : selected;
		const element = h(
			"select",
			{ name },
			options.map((option) =>
				h(
					"option",
					{ value: option.value, disabled: option.disabled, selected: option.value === previous },
					option.label,
				),
			),
		);
		element.dataset.signature = signature;
		this.fields.set(name, element);
		return element;
	}

	value(name: string): string {
		return this.fields.get(name)?.value.trim() ?? "";
	}

	set(name: string, value: string): void {
		const field = this.fields.get(name);
		if (field) field.value = value;
	}

	/** Whether the person is typing in one of these fields, so a live refresh should wait. */
	get focused(): boolean {
		return [...this.fields.values()].some((field) => field === document.activeElement);
	}
}

export function numberOrUndefined(text: string): number | undefined {
	if (!text) return undefined;
	const value = Number(text);
	return Number.isFinite(value) ? value : undefined;
}
