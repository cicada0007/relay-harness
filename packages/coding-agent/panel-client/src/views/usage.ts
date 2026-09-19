/**
 * Usage (DASHBOARD §4 Usage): model spend between two days, by day, repository or model, what planning spent beside
 * it, cost per resolved task, the budgets that bound, and tokens by bucket. It is summed from the events the run
 * reports sum (D-54), so a range that holds whole runs matches their reports to the cent. Every row opens the runs
 * behind it, and every plan sees the page (D-64).
 *
 * Tokens come from the same attempt records (DASH-07), a small bar chart per bucket, with cache writes shown apart:
 * providers bill them above input, and folding them into input is the mistake DASHBOARD §4 names. An attempt logged
 * before records carried tokens is unknown, and the page says so rather than counting it as none.
 */

import type {
	PanelBudget,
	PanelTokenBuckets,
	PanelTokenTally,
	PanelUsage,
	PanelUsageGroup,
	PanelUsageRow,
} from "../../../src/panel/api-types.js";
import { runsHref } from "../../../src/panel/run-filters.js";
import { api } from "../api.js";
import { h, replace, toast } from "../dom.js";
import { DASH, plural, share, tokenCount, tokensInFull, usd, utcDay } from "../format.js";
import {
	BUDGET_WORDS,
	barList,
	FieldSet,
	linkTile,
	meter,
	pageHead,
	pricesNote,
	section,
	sparkline,
	TOKEN_BUCKET_WORDS,
	table,
	tile,
	tokenTotal,
} from "../ui.js";
import type { View } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const GROUPS: Array<{ value: PanelUsageGroup; label: string }> = [
	{ value: "day", label: "Day" },
	{ value: "repo", label: "Repository" },
	{ value: "model", label: "Model" },
];
const PRESETS = [7, 30, 90];
/** Rows a bucket's chart draws when grouped by repository or model; the table below lists every one. */
const BUCKET_CHART_ROWS = 6;

export function usageView(params: URLSearchParams): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelUsage | undefined;
	const query = {
		from: params.get("from") ?? "",
		to: params.get("to") ?? "",
		group: params.get("group") ?? "day",
	};

	async function refresh(): Promise<void> {
		data = await api.get<PanelUsage>(`usage?${search()}`);
		render();
	}

	function search(): URLSearchParams {
		return new URLSearchParams(Object.entries(query).filter(([, value]) => value !== ""));
	}

	function change(next: Partial<typeof query>): void {
		Object.assign(query, next);
		window.history.replaceState(null, "", `#/usage?${search()}`);
		refresh().catch((error: Error) => toast(error.message, "error"));
	}

	function dateField(name: "from" | "to", value: string): HTMLInputElement {
		const input = fields.input(name, { type: "date", "aria-label": name === "from" ? "First day" : "Last day" });
		if (!fields.focused) input.value = value;
		input.onchange = () => {
			if (input.value) change({ [name]: input.value });
		};
		return input;
	}

	function render(): void {
		if (!data) return;
		const usage = data;
		const group = fields.select(
			"group",
			GROUPS.map(({ value, label }) => ({ value, label })),
			usage.group,
		);
		group.onchange = () => change({ group: group.value });
		const today = Date.now();
		replace(
			root,
			pageHead(
				"Usage",
				`${usd(usage.totalUsd)}, ${usage.from === usage.to ? usage.from : `${usage.from} to ${usage.to}`}`,
				`Model spend from this machine's run logs, summed from the events the run reports sum, so whole runs match their reports to the cent. Days are UTC. ${pricesNote(usage.prices)}`,
			),
			h(
				"div",
				{ class: "filters" },
				h("label", { class: "field" }, "From", dateField("from", usage.from)),
				h("label", { class: "field" }, "To", dateField("to", usage.to)),
				h("label", { class: "field" }, "Group by", group),
				h(
					"div",
					{ class: "field" },
					"Last, in days",
					h(
						"div",
						{ class: "row" },
						PRESETS.map((days) =>
							h(
								"button",
								{
									type: "button",
									class: "quiet",
									"aria-label": `The last ${days} days`,
									onclick: () => change({ from: utcDay(today - (days - 1) * DAY_MS), to: utcDay(today) }),
								},
								String(days),
							),
						),
					),
				),
			),
			h(
				"div",
				{ class: "tiles" },
				linkTile(
					"Spend",
					usd(usage.totalUsd),
					`${usd(usage.runsUsd)} in ${plural(usage.runs, "run")}${usage.plansUsd > 0 ? `, ${usd(usage.plansUsd)} planning before runs` : ""}`,
					usage.href,
				),
				linkTile(
					"Cost per resolved task",
					usd(usage.resolved.costPerTaskUsd),
					usage.resolved.count > 0
						? `all spend over ${plural(usage.resolved.count, "task")} verified in the range`
						: "no task verified in the range",
					usage.href,
				),
				boundTile(usage),
				tokensTile(usage.tokens),
			),
			tokensSection(usage),
			section(
				`By ${GROUPS.find((entry) => entry.value === usage.group)?.label.toLowerCase() ?? usage.group}`,
				usage.group === "day" && usage.rows.length > 1
					? sparkline(
							usage.rows.map((row) => row.usd),
							`Spend per day from ${usage.from} to ${usage.to}`,
						)
					: null,
				rowsTable(usage),
				usage.plansUsd > 0
					? h(
							"p",
							{ class: "faint small" },
							"Planning is what ",
							h("code", {}, "queue plan"),
							" spent before a run started. It is in the totals here, and in no run's report, so a row with planning in it opens runs whose reports add up to less.",
						)
					: null,
			),
		);
	}

	return {
		element: root,
		title: "Usage",
		load: refresh,
		onChange() {
			if (!fields.focused) void refresh().catch(() => undefined);
		},
		dispose() {},
	};
}

/** Every token of the range's attempts, with cache writes named apart, or why there is no count. */
function tokensTile(tokens: PanelTokenTally): HTMLElement {
	const { buckets } = tokens;
	if (!buckets) {
		return tile(
			"Tokens",
			DASH,
			tokens.unknown > 0
				? `unknown: ${plural(tokens.unknown, "attempt")} in the range ${tokens.unknown === 1 ? "was" : "were"} logged before attempts recorded their tokens`
				: "no attempt ended in the range",
		);
	}
	return tile(
		"Tokens",
		tokenCount(tokenTotal(buckets)),
		[
			`${tokenCount(buckets.cacheWrite)} of them cache writes, over ${plural(tokens.counted, "attempt")}`,
			tokens.unknown > 0 ? `; ${plural(tokens.unknown, "older attempt")} not counted` : "",
		].join(""),
	);
}

/**
 * A small bar chart per bucket, across the rows: a bar per day, or the largest repositories or models. Cache writes are
 * the last chart, set apart and hatched.
 */
function tokensSection(usage: PanelUsage): HTMLElement {
	const { unknown } = usage.tokens;
	return section(
		"Tokens by bucket",
		h(
			"p",
			{ class: "faint small" },
			"From the record of each worker attempt that ended in the range, on the day it ended. The Decider's calls record their spend, not their tokens, so they are in no bucket. Cache writes are shown apart: providers bill them above input.",
			unknown > 0
				? ` ${plural(unknown, "attempt")} in the range ${unknown === 1 ? "was" : "were"} logged before attempts recorded their tokens: ${unknown === 1 ? "its" : "their"} tokens are unknown, and in no bucket.`
				: "",
		),
		h(
			"div",
			{ class: "bucket-charts" },
			TOKEN_BUCKET_WORDS.map(({ bucket, label }) => bucketChart(usage, bucket, label)),
		),
	);
}

function bucketChart(usage: PanelUsage, bucket: keyof PanelTokenBuckets, name: string): HTMLElement {
	const total = usage.tokens.buckets?.[bucket];
	const range = usage.from === usage.to ? usage.from : `${usage.from} to ${usage.to}`;
	const counted = usage.rows.filter((row) => row.tokens.counted + row.tokens.unknown > 0);
	let chart: HTMLElement;
	if (usage.group === "day") {
		// A day of unknown attempts only is a gap, never a zero.
		chart = sparkline(
			usage.rows.map((row) => (row.tokens.buckets ? row.tokens.buckets[bucket] : row.tokens.unknown > 0 ? null : 0)),
			`${name} tokens by day, ${range}: ${total === undefined ? "unknown" : `${tokensInFull(total)} in all`}`,
		);
	} else if (counted.length === 0) {
		chart = h("p", { class: "faint small" }, "No attempt ended in the range.");
	} else {
		// Largest first; a row whose tokens are all unknown comes last, with no bar.
		const rows = [...counted]
			.sort((left, right) => (right.tokens.buckets?.[bucket] ?? -1) - (left.tokens.buckets?.[bucket] ?? -1))
			.slice(0, BUCKET_CHART_ROWS);
		chart = h(
			"div",
			{ class: "stack" },
			barList(
				rows.map((row) => {
					const value = row.tokens.buckets?.[bucket];
					return {
						label: row.label,
						value,
						text: tokenCount(value),
						spoken: `${row.label}: ${value === undefined ? "unknown" : tokensInFull(value)}`,
					};
				}),
				`${name} tokens by ${usage.group === "repo" ? "repository" : "model"}, ${range}`,
			),
			counted.length > rows.length
				? h("p", { class: "faint small" }, `and ${counted.length - rows.length} more in the table below`)
				: null,
		);
	}
	return h(
		"div",
		{ class: `tile bucket-chart${bucket === "cacheWrite" ? " apart" : ""}` },
		h(
			"span",
			{ class: "row between" },
			h("span", { class: "eyebrow" }, name),
			h("span", { class: "num mono", title: total === undefined ? "" : tokensInFull(total) }, tokenCount(total)),
		),
		chart,
		bucket === "cacheWrite"
			? h("span", { class: "note" }, "Writing the prompt cache, billed apart from input and above it.")
			: null,
	);
}

/** Which budgets stopped attempts in the range, each opening the runs where it did. */
function boundTile(usage: PanelUsage): HTMLElement {
	const budgets = (Object.keys(BUDGET_WORDS) as PanelBudget[]).filter((budget) => usage.bound[budget] > 0);
	const stopped = budgets.reduce((sum, budget) => sum + usage.bound[budget], 0);
	return tile(
		"Budgets that bound",
		usage.bound.attempts > 0 ? `${stopped} of ${usage.bound.attempts}` : DASH,
		budgets.length > 0
			? h(
					"span",
					{},
					"attempts stopped by ",
					budgets.flatMap((budget, index) => [
						index > 0 ? ", " : "",
						h(
							"a",
							{ href: runsHref({ from: usage.from, to: usage.to, bound: budget }) },
							`${BUDGET_WORDS[budget]} (${usage.bound[budget]})`,
						),
					]),
				)
			: usage.bound.attempts > 0
				? "no attempt in the range ran out of a budget"
				: "no attempt ended in the range",
	);
}

function rowsTable(usage: PanelUsage): HTMLElement {
	const rows = usage.group === "day" ? [...usage.rows].reverse() : usage.rows;
	return table(
		[
			{
				label: usage.group === "day" ? "Day (UTC)" : usage.group === "repo" ? "Repository" : "Model",
				class: usage.group === "repo" ? "" : "mono",
				cell: (row: PanelUsageRow) => h("a", { href: row.href }, row.label),
			},
			{ label: "Spend", class: "num", cell: (row) => usd(row.usd) },
			{
				label: "Share",
				cell: (row) =>
					h(
						"div",
						{ class: "meter-cell" },
						h("span", { class: "num small" }, usage.totalUsd > 0 ? share(row.usd / usage.totalUsd) : DASH),
						meter(row.usd, usage.totalUsd, `${row.label}: ${usd(row.usd)} of ${usd(usage.totalUsd)}`),
					),
			},
			{ label: "Runs", class: "num", cell: (row) => String(row.runs) },
			{ label: "Planning", class: "num", cell: (row) => (row.plansUsd > 0 ? usd(row.plansUsd) : DASH) },
		],
		rows,
		{ empty: "Nothing was spent in this range." },
	);
}
