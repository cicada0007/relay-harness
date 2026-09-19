/**
 * Usage (DASHBOARD §4 Usage): model spend between two days, by day, repository or model, what planning spent beside
 * it, cost per resolved task, and the budgets that bound. It is summed from the events the run reports sum (D-54), so a
 * range that holds whole runs matches their reports to the cent. Every row opens the runs behind it, and every plan
 * sees the page (D-64).
 */

import type { PanelBudget, PanelUsage, PanelUsageGroup, PanelUsageRow } from "../../../src/panel/api-types.js";
import { runsHref } from "../../../src/panel/run-filters.js";
import { api } from "../api.js";
import { h, replace, toast } from "../dom.js";
import { DASH, plural, share, usd, utcDay } from "../format.js";
import {
	BUDGET_WORDS,
	FieldSet,
	linkTile,
	meter,
	pageHead,
	pricesNote,
	section,
	sparkline,
	table,
	tile,
} from "../ui.js";
import type { View } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const GROUPS: Array<{ value: PanelUsageGroup; label: string }> = [
	{ value: "day", label: "Day" },
	{ value: "repo", label: "Repository" },
	{ value: "model", label: "Model" },
];
const PRESETS = [7, 30, 90];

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
				tile(
					"Tokens by bucket",
					DASH,
					"Not in the run logs yet: an attempt records what it spent, not its tokens. The buckets, cache writes apart, come with the engine's next record (D-64).",
				),
			),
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
