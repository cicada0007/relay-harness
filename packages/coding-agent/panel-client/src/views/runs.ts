/** Every run on this machine, filterable by repository, state, model and date, and the interactive sessions daemons hold. */

import type { PanelRunRow, PanelRunsIndex, PanelSessionRow } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { h, replace, statusChip } from "../dom.js";
import { ago, DASH, dateTime, duration, shortModel, usd } from "../format.js";
import { FieldSet, pageHead, section, table } from "../ui.js";
import type { View } from "./types.js";

const WINDOWS: Array<{ value: string; label: string; days?: number }> = [
	{ value: "7", label: "Last 7 days", days: 7 },
	{ value: "30", label: "Last 30 days", days: 30 },
	{ value: "90", label: "Last 90 days", days: 90 },
	{ value: "all", label: "Any time" },
];

export function runsView(params: URLSearchParams): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelRunsIndex | undefined;
	const filters = {
		repo: params.get("repo") ?? "",
		state: params.get("state") ?? "",
		model: params.get("model") ?? "",
		window: params.get("window") ?? "30",
	};

	async function refresh(): Promise<void> {
		data = await api.get<PanelRunsIndex>("runs");
		render();
	}

	function select(name: keyof typeof filters, options: Array<{ value: string; label: string }>): HTMLSelectElement {
		const element = fields.select(name, options, filters[name]);
		element.onchange = () => {
			filters[name] = element.value;
			const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== ""));
			window.history.replaceState(null, "", `#/runs?${query}`);
			render();
		};
		return element;
	}

	function render(): void {
		if (!data) return;
		const since = WINDOWS.find((window) => window.value === filters.window)?.days;
		const cutoff = since === undefined ? 0 : Date.now() - since * 24 * 60 * 60 * 1000;
		const runs = data.runs.filter(
			(run) =>
				(!filters.repo || run.queueKey === filters.repo) &&
				(!filters.state || run.state === filters.state) &&
				(!filters.model || run.models.includes(filters.model)) &&
				run.startedAt >= cutoff,
		);
		const spent = runs.reduce((sum, run) => sum + run.costUsd, 0);
		const verified = runs.reduce((sum, run) => sum + (run.verified ?? 0), 0);
		replace(
			root,
			pageHead("Runs", `${runs.length} ${runs.length === 1 ? "run" : "runs"}, ${usd(spent)}`, [
				`${verified} tasks verified in the runs shown. A run is one `,
				h("code", {}, "relay queue run"),
				".",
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
				h(
					"label",
					{ class: "field" },
					"When",
					select(
						"window",
						WINDOWS.map(({ value, label }) => ({ value, label })),
					),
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
