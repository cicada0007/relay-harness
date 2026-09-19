/**
 * Every run on this machine, filterable by repository, state, model, date and the budget that bound, and the
 * interactive sessions daemons hold. Every aggregate elsewhere links here with the filters that name its runs
 * (DASHBOARD §2 principle 4), by the rule `run-filters.ts` keeps for this page and GET /api/runs alike.
 */

import type { PanelRunRow, PanelRunsIndex, PanelSessionRow } from "../../../src/panel/api-types.js";
import { type RunFilters, runFiltersOf, runMatches, runsHref } from "../../../src/panel/run-filters.js";
import { api, queuePath } from "../api.js";
import { h, replace, statusChip } from "../dom.js";
import { ago, DASH, dateTime, duration, shortModel, usd } from "../format.js";
import { boundLabel, FieldSet, pageHead, pricesNote, section, table } from "../ui.js";
import type { View } from "./types.js";

/** The When filter. A link that names days (`from`, `to`) shows them as its own choice. */
const WINDOWS: Array<{ value: string; label: string }> = [
	{ value: "7", label: "Last 7 days" },
	{ value: "30", label: "Last 30 days" },
	{ value: "90", label: "Last 90 days" },
	{ value: "all", label: "Any time" },
];
const DAYS = "days";

export function runsView(params: URLSearchParams): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelRunsIndex | undefined;
	const filters: RunFilters = runFiltersOf(params);
	// With no days named, the page opens on the last 30 days.
	if (!filters.from && !filters.to && !filters.window) filters.window = "30";

	async function refresh(): Promise<void> {
		data = await api.get<PanelRunsIndex>("runs");
		render();
	}

	function follow(): void {
		window.history.replaceState(null, "", runsHref(filters));
		render();
	}

	function select(
		name: "repo" | "state" | "model" | "bound",
		options: Array<{ value: string; label: string }>,
	): HTMLSelectElement {
		const element = fields.select(name, options, filters[name] ?? "");
		element.onchange = () => {
			filters[name] = element.value || undefined;
			follow();
		};
		return element;
	}

	/** The When filter: a window by start, or the days a link named, until another window is chosen. */
	function when(): HTMLSelectElement {
		const days = filters.from || filters.to ? daysLabel(filters) : undefined;
		const element = fields.select(
			"window",
			[...(days ? [{ value: DAYS, label: days }] : []), ...WINDOWS],
			days ? DAYS : (filters.window ?? "30"),
		);
		element.onchange = () => {
			if (element.value === DAYS) return;
			filters.from = undefined;
			filters.to = undefined;
			filters.window = element.value;
			follow();
		};
		return element;
	}

	function render(): void {
		if (!data) return;
		const now = Date.now();
		const runs = data.runs.filter((run) => runMatches(run, filters, now));
		const spent = runs.reduce((sum, run) => sum + run.costUsd, 0);
		const verified = runs.reduce((sum, run) => sum + (run.verified ?? 0), 0);
		replace(
			root,
			pageHead("Runs", `${runs.length} ${runs.length === 1 ? "run" : "runs"}, ${usd(spent)}`, [
				`${verified} tasks verified in the runs shown. A run is one `,
				h("code", {}, "relay queue run"),
				`. ${pricesNote()}`,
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
					"State",
					select("state", [
						{ value: "", label: "Any" },
						{ value: "running", label: "Running" },
						{ value: "finished", label: "Finished" },
						{ value: "stopped", label: "Stopped without finishing" },
					]),
				),
				h(
					"label",
					{ class: "field" },
					"Model",
					select("model", [
						{ value: "", label: "Any" },
						...data.models.map((model) => ({ value: model, label: model })),
					]),
				),
				h("label", { class: "field" }, "When", when()),
				h(
					"label",
					{ class: "field" },
					"Budget that bound",
					select("bound", [
						{ value: "", label: "Any, or none" },
						{ value: "turns", label: "Turns" },
						{ value: "spend", label: "Spend" },
						{ value: "time", label: "Time" },
					]),
				),
			),
			table(
				[
					{
						label: "Started",
						cell: (run: PanelRunRow) => [
							h("a", { class: "title", href: runHref(run) }, dateTime(run.startedAt)),
							h("div", { class: "sub" }, run.id),
						],
					},
					{ label: "Repository", cell: (run) => run.queueName },
					{
						label: "State",
						cell: (run) =>
							run.state === "running"
								? statusChip("running", "running")
								: run.state === "stopped"
									? statusChip("paused", "stopped")
									: statusChip("verified", (run.stopReason ?? "finished").replaceAll("_", " ")),
					},
					{ label: "Models", class: "mono small", cell: (run) => run.models.map(shortModel).join(", ") || DASH },
					{
						label: "Tasks",
						class: "num nowrap",
						cell: (run) =>
							run.finishedAt
								? `${run.verified ?? 0} ✓ · ${run.parked ?? 0} parked of ${run.taskIds.length}`
								: `${run.taskIds.length} so far`,
					},
					{
						label: "Took",
						class: "num",
						cell: (run) => (run.finishedAt ? duration(run.finishedAt - run.startedAt) : ago(run.startedAt)),
					},
					{ label: "Spend", class: "num", cell: (run) => usd(run.costUsd) },
					{
						label: "Budget that bound",
						class: "mono small nowrap",
						cell: (run) => h("span", { title: "Attempts each budget stopped" }, boundLabel(run.bound)),
					},
				],
				runs,
				{
					empty:
						data.runs.length === 0 ? "No run yet. Start one from the Queue." : "No run matches these filters.",
					onRow: (run) => {
						window.location.hash = runHref(run);
					},
				},
			),
			section(
				"Interactive sessions",
				h(
					"p",
					{ class: "muted" },
					"Sessions the daemons on this machine hold: relay in a terminal, or an agent attached to one.",
				),
				data.sessionsNote ? h("p", { class: "notice" }, data.sessionsNote) : null,
				table(
					[
						{
							label: "Session",
							cell: (session: PanelSessionRow) => [
								h("div", { class: "title" }, session.title ?? session.id),
								h("div", { class: "sub" }, session.id),
							],
						},
						{ label: "Folder", class: "mono small", cell: (session) => session.cwd ?? DASH },
						{ label: "Model", class: "mono small", cell: (session) => shortModel(session.model) },
						{ label: "State", cell: (session) => session.state ?? DASH },
						{ label: "Active", class: "num", cell: (session) => ago(session.updatedAt) },
					],
					data.sessions,
					{ empty: "No daemon is holding a session." },
				),
			),
		);
	}

	return {
		element: root,
		title: "Runs",
		load: refresh,
		onChange() {
			if (!fields.focused) void refresh();
		},
		dispose() {},
	};
}

function runHref(run: PanelRunRow): string {
	return `#/${queuePath(run.queueKey)}/runs/${encodeURIComponent(run.id)}`;
}

/** The days a link named, as the When filter shows them (UTC, as spend's days are). */
function daysLabel(filters: RunFilters): string {
	if (filters.from && filters.to) {
		return filters.from === filters.to ? `Active on ${filters.from}` : `Active ${filters.from} to ${filters.to}`;
	}
	return filters.from ? `Active since ${filters.from}` : `Active until ${filters.to ?? ""}`;
}
