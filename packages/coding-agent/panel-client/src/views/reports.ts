/**
 * The Report page (DASHBOARD §4 Report, DASH-08): every run report and every task's report from its branch, newest
 * first, and one report rendered as the run page renders it, with its "Needs you" as a checklist in its place.
 *
 * A run report is the morning report over all of its run's tasks, and links to each task's own report. Ticking an item
 * keeps a note beside the run on this machine; the report and the repository do not change.
 */

import type { PanelReport, PanelReportRow, PanelReportsIndex, PanelVerdicts } from "../../../src/panel/api-types.js";
import {
	type ReportFilters,
	reportFiltersOf,
	reportHref,
	reportMatches,
	reportsHref,
} from "../../../src/panel/report-filters.js";
import { api, queuePath, reportPath } from "../api.js";
import { h, replace } from "../dom.js";
import { DASH, dateTime, firstLine, plural } from "../format.js";
import { FieldSet, pageHead, section, table } from "../ui.js";
import { needsChecklist, openCount } from "./needs.js";
import type { View } from "./types.js";

/** The When filter. A link that names a day (`since`) shows it as its own choice. */
const WINDOWS: Array<{ value: string; label: string }> = [
	{ value: "7", label: "Last 7 days" },
	{ value: "30", label: "Last 30 days" },
	{ value: "90", label: "Last 90 days" },
	{ value: "all", label: "Any time" },
];
const SINCE = "since";

export function reportsView(params: URLSearchParams): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	const filters: ReportFilters = reportFiltersOf(params);
	// With no day named, the page opens on the last 30 days, as the Runs page does.
	if (!filters.since && !filters.window) filters.window = "30";
	let data: PanelReportsIndex | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelReportsIndex>("reports");
		render();
	}

	function follow(): void {
		window.history.replaceState(null, "", reportsHref(filters));
		render();
	}

	function select(name: "repo" | "kind", options: Array<{ value: string; label: string }>): HTMLSelectElement {
		const element = fields.select(name, options, filters[name] ?? "");
		element.onchange = () => {
			filters[name] = element.value || undefined;
			follow();
		};
		return element;
	}

	function when(): HTMLSelectElement {
		const since = filters.since ? `Since ${filters.since}` : undefined;
		const element = fields.select(
			"window",
			[...(since ? [{ value: SINCE, label: since }] : []), ...WINDOWS],
			since ? SINCE : (filters.window ?? "30"),
		);
		element.onchange = () => {
			if (element.value === SINCE) return;
			filters.since = undefined;
			filters.window = element.value;
			follow();
		};
		return element;
	}

	function render(): void {
		if (!data) return;
		const now = Date.now();
		const reports = data.reports.filter((row) => reportMatches(row, filters, now));
		replace(
			root,
			pageHead("Reports", plural(reports.length, "report"), [
				"Each run's report, written when the run ends, and each task's report, read from its branch. ",
				"Ticking an item under Needs you keeps a note beside the run, on this machine only.",
			]),
			h(
				"div",
				{ class: "filters" },
				h(
					"label",
					{ class: "field" },
					"Repository",
					select("repo", [
						{ value: "", label: "All" },
						...data.repos.map((repo) => ({ value: repo.key, label: repo.name })),
					]),
				),
				h(
					"label",
					{ class: "field" },
					"Report",
					select("kind", [
						{ value: "", label: "Run and task reports" },
						{ value: "run", label: "Run reports" },
						{ value: "task", label: "Task reports" },
					]),
				),
				h("label", { class: "field" }, "When", when()),
			),
			table(
				[
					{
						label: "Written",
						class: "nowrap",
						cell: (row: PanelReportRow) => h("a", { class: "title", href: reportHref(row.id) }, dateTime(row.at)),
					},
					{
						label: "Report",
						cell: (row) => [
							h("div", {}, firstLine(row.title, 120)),
							h(
								"div",
								{ class: "sub" },
								row.kind === "run"
									? `run ${row.runId ?? DASH}`
									: `task ${row.taskId ?? DASH} · ${row.branch ?? DASH}`,
							),
						],
					},
					{ label: "Repository", cell: (row) => row.queueName },
					{ label: "Tasks", class: "num nowrap", cell: (row) => verdictLabel(row.verdicts) },
				],
				reports,
				{
					empty:
						data.reports.length === 0
							? "No report yet. A run writes one when it ends, and each task commits its own on its branch."
							: "No report matches these filters.",
					onRow: (row) => {
						window.location.hash = reportHref(row.id);
					},
				},
			),
		);
	}

	return {
		element: root,
		title: "Reports",
		load: refresh,
		onChange() {
			if (!fields.focused) void refresh();
		},
		dispose() {},
	};
}

/** One report: `id` is `run/<owner>/<name>/<run id>` or `task/<owner>/<name>/<task id>`. */
export function reportView(id: string): View {
	const root = h("div", { class: "content" });
	const before = h("div", {});
	const after = h("div", {});
	let report: PanelReport | undefined;

	async function refresh(): Promise<void> {
		report = await api.get<PanelReport>(reportPath(id));
		render();
	}

	function render(): void {
		if (!report) return;
		const { needs } = report;
		// The server renders the report with raw HTML escaped and only safe links kept, in two parts around Needs you.
		before.innerHTML = report.beforeHtml;
		after.innerHTML = report.afterHtml;
		replace(
			root,
			pageHead(
				`${report.queueName} · ${report.kind === "run" ? "run report" : "task report"}`,
				report.title,
				[
					dateTime(report.at),
					report.kind === "run"
						? `run ${report.runId ?? DASH}`
						: `${report.taskId ?? DASH} on ${report.branch ?? DASH}`,
					verdictLabel(report.verdicts),
				].join(" · "),
				[
					report.runId
						? h(
								"a",
								{
									class: "button quiet",
									href: `#/${queuePath(report.queueKey)}/runs/${encodeURIComponent(report.runId)}`,
								},
								"Open the run",
							)
						: null,
					report.taskId
						? h(
								"a",
								{
									class: "button quiet",
									href: `#/${queuePath(report.queueKey)}?task=${encodeURIComponent(report.taskId)}`,
								},
								"Open the task",
							)
						: null,
				],
			),
			h(
				"div",
				{ class: "report card" },
				before,
				needs === undefined
					? null
					: needs.length === 0
						? h("p", {}, "Nothing.")
						: [
								h(
									"p",
									{ class: "note" },
									`${openCount(needs)}. `,
									report.readOnly ??
										"Ticking an item keeps a note beside the run, on this machine; the report itself does not change.",
								),
								needsChecklist(needs, {
									reportId: report.id,
									...(report.readOnly ? { readOnly: report.readOnly } : {}),
									onMarked: () => void refresh(),
								}),
							],
				after,
			),
			report.related.length > 0
				? section(
						report.kind === "run" ? "Each task's own report" : "The run's report",
						h(
							"ul",
							{ class: "rows" },
							report.related.map((row) =>
								h(
									"li",
									{},
									h(
										"div",
										{ class: "stack tight" },
										h("a", { class: "title", href: reportHref(row.id) }, firstLine(row.title, 120)),
										h(
											"span",
											{ class: "meta" },
											[row.taskId ?? row.runId, row.branch, verdictLabel(row.verdicts)]
												.filter(Boolean)
												.join(" · "),
										),
									),
								),
							),
						),
					)
				: null,
		);
	}

	return {
		element: root,
		get title() {
			return report ? `${report.queueName} · report` : "Report";
		},
		load: refresh,
		onChange() {
			// A tick from another page, or the report written again: a task's is read from its branch as it is now.
			void refresh();
		},
		dispose() {},
	};
}

/** "2 verified · 1 parked": how the tasks a report covers ended. */
function verdictLabel(verdicts: PanelVerdicts): string {
	const parts = [
		verdicts.verified > 0 ? `${verdicts.verified} verified` : "",
		verdicts.parked > 0 ? `${verdicts.parked} parked` : "",
		verdicts.removed > 0 ? `${verdicts.removed} taken off the queue` : "",
	].filter(Boolean);
	return parts.join(" · ") || "no task finished";
}
