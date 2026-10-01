/**
 * Every run on this machine, filterable by repository, state, model, date and the budget that bound. Every aggregate
 * elsewhere links here with the filters that name its runs (DASHBOARD §2 principle 4), by the rule `run-filters.ts`
 * keeps for this page and GET /api/runs alike.
 *
 * Three views, named by `view` in the link (DASH-09): a row per queue run (the default); a row per task session, each
 * attempt's agent session grouped under its run, which opens its session's timeline (DASH-11); and the person's own
 * interactive sessions, which open read-only.
 */

import type {
	PanelRunRow,
	PanelRunsIndex,
	PanelSavedSession,
	PanelSavedSessions,
	PanelSessionRow,
	PanelTaskSessionRow,
} from "../../../src/panel/api-types.js";
import {
	type RunFilters,
	type RunsView,
	runFiltersOf,
	runMatches,
	runsHref,
	runsViewOf,
	sessionMatches,
} from "../../../src/panel/run-filters.js";
import { api, queuePath } from "../api.js";
import { h, replace, statusChip } from "../dom.js";
import { ago, bytes, DASH, dateTime, duration, shortModel, usd, usdFor } from "../format.js";
import { BUDGET_WORDS, boundLabel, FieldSet, pageHead, pricesNote, section, table } from "../ui.js";
import { attemptSessionHref } from "./attempt-session.js";
import type { View } from "./types.js";

/** The When filter. A link that names days (`from`, `to`) shows them as its own choice. */
const WINDOWS: Array<{ value: string; label: string }> = [
	{ value: "7", label: "Last 7 days" },
	{ value: "30", label: "Last 30 days" },
	{ value: "90", label: "Last 90 days" },
	{ value: "all", label: "Any time" },
];
const DAYS = "days";
const VIEWS: Array<{ value: RunsView; label: string }> = [
	{ value: "runs", label: "Runs" },
	{ value: "sessions", label: "Task sessions" },
	{ value: "interactive", label: "Interactive sessions" },
];
/** The columns of the task sessions table, for the row that heads each run. */
const SESSION_COLUMNS = 9;

export function runsView(params: URLSearchParams): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let view: RunsView = runsViewOf(params);
	let data: PanelRunsIndex | undefined;
	let saved: PanelSavedSessions | undefined;
	let offset = 0;
	const filters: RunFilters = runFiltersOf(params);
	// With no days named, the page opens on the last 30 days.
	if (!filters.from && !filters.to && !filters.window) filters.window = "30";

	async function refresh(): Promise<void> {
		if (view === "interactive") {
			saved = await api.get<PanelSavedSessions>(`sessions?offset=${offset}`);
		} else {
			// The task sessions come only when asked for, one row per attempt, and only for the runs the filters let
			// through: a live run asks again on every record, and every attempt of every run is a lot to send each time.
			data = await api.get<PanelRunsIndex>(
				view === "sessions" ? `runs?${runsHref(filters, view).split("?")[1]}` : "runs",
			);
		}
		render();
	}

	function follow(): void {
		window.history.replaceState(null, "", runsHref(filters, view));
		// The task sessions were asked for with the filters, so a new filter asks again.
		if (view === "sessions")
			refresh().catch((error: Error) => replace(root, h("p", { class: "notice" }, error.message)));
		else render();
	}

	function show(next: RunsView): void {
		if (next === view) return;
		view = next;
		offset = 0;
		window.history.replaceState(null, "", runsHref(filters, view));
		refresh().catch((error: Error) => replace(root, h("p", { class: "notice" }, error.message)));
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

	function tabs(): HTMLElement {
		return h(
			"div",
			{ class: "row", role: "tablist", "aria-label": "What to list" },
			VIEWS.map((choice) =>
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: choice.value === view ? "primary" : "",
						"aria-selected": String(choice.value === view),
						onclick: () => show(choice.value),
					},
					choice.label,
				),
			),
		);
	}

	function filterBar(index: PanelRunsIndex): HTMLElement {
		return h(
			"div",
			{ class: "filters" },
			h(
				"label",
				{ class: "field" },
				"Repository",
				select("repo", [
					{ value: "", label: "All" },
					...index.repos.map((repo) => ({ value: repo.key, label: repo.name })),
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
					...index.models.map((model) => ({ value: model, label: model })),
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
		);
	}

	function render(): void {
		if (view === "interactive") {
			renderInteractive();
			return;
		}
		if (!data) return;
		const now = Date.now();
		const runs = data.runs.filter((run) => runMatches(run, filters, now));
		if (view === "sessions") {
			renderSessions(data, runs);
			return;
		}
		const spent = runs.reduce((sum, run) => sum + run.costUsd, 0);
		const verified = runs.reduce((sum, run) => sum + (run.verified ?? 0), 0);
		replace(
			root,
			pageHead("Runs", `${runs.length} ${runs.length === 1 ? "run" : "runs"}, ${usd(spent)}`, [
				`${verified} tasks verified in the runs shown. A run is one `,
				h("code", {}, "relay queue run"),
				`. ${pricesNote()}`,
			]),
			tabs(),
			filterBar(data),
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
					{ label: "State", cell: (run) => runStateChip(run) },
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
		);
	}

	/** One row per attempt, under a row for its run, for the runs the filters let through. */
	function renderSessions(index: PanelRunsIndex, runs: readonly PanelRunRow[]): void {
		const byRun = new Map(runs.map((run) => [runKey(run.queueKey, run.id), run]));
		const rows = (index.taskSessions ?? []).filter(
			(session) => byRun.has(runKey(session.queueKey, session.runId)) && sessionMatches(session, filters),
		);
		// The report counts an attempt's spend once it ended (D-54); a working or stopped one shows its spend so far on
		// its row, but the sum is what the report says.
		const spent = rows.reduce((sum, session) => sum + (session.state === "finished" ? (session.costUsd ?? 0) : 0), 0);
		const turns = rows.reduce((sum, session) => sum + (session.turns ?? 0), 0);
		replace(
			root,
			pageHead(
				"Runs",
				`${rows.length} task ${rows.length === 1 ? "session" : "sessions"}, ${usd(spent)}`,
				`${turns} turns in the sessions shown. Each attempt at a task is one agent session, and Open session shows what it did; its turns, spend and the budget that bound are its attempt's record, as the run's report counts them. The spend above sums the attempts that ended, as the report does; one still working or stopped shows its spend so far. The Decider's routing, consults and reviews are its run's spend, not a session's. ${pricesNote()}`,
			),
			tabs(),
			filterBar(index),
			rows.length === 0
				? h(
						"div",
						{ class: "empty" },
						h(
							"p",
							{},
							index.repos.length === 0
								? "No run yet. Start one from the Queue."
								: "No task session matches these filters.",
						),
					)
				: sessionsTable(rows, byRun),
		);
	}

	function renderInteractive(): void {
		if (!saved) return;
		const page = saved;
		const last = Math.min(page.offset + page.sessions.length, page.total);
		replace(
			root,
			pageHead("Runs", `${page.total} interactive ${page.total === 1 ? "session" : "sessions"}`, [
				"Your own sessions with Relay, saved in ",
				h("code", {}, page.folder),
				". Each opens read-only: its messages and tool calls in order. Nothing here changes a session or sends it anywhere.",
			]),
			tabs(),
			page.note ? h("p", { class: "notice" }, page.note) : null,
			table(
				[
					{
						label: "Session",
						cell: (session: PanelSavedSession) => [
							h("a", { class: "title", href: sessionHref(session.id) }, session.title),
							h("div", { class: "sub" }, session.id),
						],
					},
					{ label: "Folder", class: "mono small", cell: (session) => session.cwd ?? DASH },
					{ label: "Messages", class: "num", cell: (session) => String(session.messages) },
					{ label: "Size", class: "num nowrap", cell: (session) => bytes(session.bytes) },
					{ label: "Changed", class: "num nowrap", cell: (session) => ago(session.updatedAt) },
					{
						label: "Now",
						cell: (session) =>
							session.live
								? statusChip(session.live.state === "working" ? "running" : "queued", session.live.state)
								: h("span", { class: "faint small" }, "saved"),
					},
				],
				page.sessions,
				{
					empty: page.total === 0 ? `No session saved in ${page.folder} yet.` : "No session on this page.",
					onRow: (session) => {
						window.location.hash = sessionHref(session.id);
					},
				},
			),
			page.total > page.limit
				? h(
						"div",
						{ class: "row" },
						h(
							"button",
							{
								type: "button",
								disabled: page.offset === 0,
								onclick: () => turnPage(Math.max(0, page.offset - page.limit)),
							},
							"Newer",
						),
						h("span", { class: "faint small" }, `${page.offset + 1}–${last} of ${page.total}`),
						h(
							"button",
							{
								type: "button",
								disabled: last >= page.total,
								onclick: () => turnPage(page.offset + page.limit),
							},
							"Older",
						),
					)
				: null,
			page.unsaved.length > 0
				? section(
						"Held by a daemon, not saved here",
						h(
							"p",
							{ class: "muted" },
							`Sessions a daemon on this machine holds that have no file in ${page.folder}.`,
						),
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
							page.unsaved,
						),
					)
				: null,
		);
	}

	function turnPage(next: number): void {
		offset = next;
		refresh().catch((error: Error) => replace(root, h("p", { class: "notice" }, error.message)));
	}

	return {
		element: root,
		title: "Runs",
		load: refresh,
		onChange() {
			// A queue or a run log changed; the saved sessions are not among what the live streams watch.
			if (!fields.focused && view !== "interactive") void refresh();
		},
		dispose() {},
	};
}

/** The task sessions table: a row that heads each run, then one row per attempt, each opening the run on its task. */
function sessionsTable(rows: readonly PanelTaskSessionRow[], runs: ReadonlyMap<string, PanelRunRow>): HTMLElement {
	const body: HTMLElement[] = [];
	let current = "";
	for (const session of rows) {
		const key = runKey(session.queueKey, session.runId);
		const run = runs.get(key);
		if (key !== current && run) {
			current = key;
			body.push(
				h(
					"tr",
					{ class: "group" },
					h(
						"td",
						{ colspan: SESSION_COLUMNS },
						h(
							"div",
							{ class: "row" },
							h("a", { class: "title", href: runHref(run) }, dateTime(run.startedAt)),
							h("span", {}, run.queueName),
							runStateChip(run),
							h("span", { class: "sub" }, run.id),
						),
					),
				),
			);
		}
		const href = `${runHref(session)}?task=${encodeURIComponent(session.taskId)}`;
		body.push(
			h(
				"tr",
				{
					class: "clickable",
					onclick: (event: Event) => {
						if ((event.target as HTMLElement).closest("a, button")) return;
						window.location.hash = href;
					},
				},
				h(
					"td",
					{},
					h("a", { class: "title", href }, session.title ?? session.taskId),
					h("div", { class: "sub" }, [session.taskId, session.branch].filter(Boolean).join(" · ")),
				),
				h("td", { class: "num" }, String(session.attempt)),
				h("td", { class: "mono small" }, shortModel(session.model)),
				h("td", { class: "num" }, session.turns === undefined ? DASH : String(session.turns)),
				h("td", { class: "num" }, usdFor(session.model, session.costUsd)),
				h("td", { class: "mono small nowrap" }, session.budget ? BUDGET_WORDS[session.budget] : DASH),
				h("td", {}, sessionStateChip(session)),
				h(
					"td",
					{ class: "num nowrap" },
					session.startedAt !== undefined && session.finishedAt !== undefined
						? duration(session.finishedAt - session.startedAt)
						: session.state === "running"
							? ago(session.startedAt)
							: DASH,
				),
				// DASH-11: the session itself, which closes DASH-09's gap: a row used to open only its run's timeline.
				h(
					"td",
					{ class: "nowrap" },
					h(
						"a",
						{ href: attemptSessionHref(session.queueKey, session.runId, session.taskId, session.attempt) },
						"Open session",
					),
				),
			),
		);
	}
	return h(
		"div",
		{ class: "card flush table-wrap" },
		h(
			"table",
			{ class: "sessions" },
			h(
				"thead",
				{},
				h(
					"tr",
					{},
					["Task", "Attempt", "Model", "Turns", "Spend", "Budget that bound", "Ended", "Took", "Session"].map(
						(label) => h("th", {}, label),
					),
				),
			),
			h("tbody", {}, body),
		),
	);
}

function runStateChip(run: PanelRunRow): HTMLElement {
	return run.state === "running"
		? statusChip("running", "running")
		: run.state === "stopped"
			? statusChip("paused", "stopped")
			: statusChip("verified", (run.stopReason ?? "finished").replaceAll("_", " "));
}

function sessionStateChip(session: PanelTaskSessionRow): HTMLElement {
	if (session.state === "running") return statusChip("running", "working");
	if (session.state === "stopped") return statusChip("paused", "stopped");
	const outcome = session.outcome ?? "finished";
	return statusChip(outcome === "verified" ? "verified" : "parked", outcome.replaceAll("_", " "));
}

function runKey(queueKey: string, runId: string): string {
	return `${queueKey} ${runId}`;
}

function runHref(run: { queueKey: string; id: string } | { queueKey: string; runId: string }): string {
	const id = "runId" in run ? run.runId : run.id;
	return `#/${queuePath(run.queueKey)}/runs/${encodeURIComponent(id)}`;
}

function sessionHref(id: string): string {
	return `#/sessions/${encodeURIComponent(id)}`;
}

/** The days a link named, as the When filter shows them (UTC, as spend's days are). */
function daysLabel(filters: RunFilters): string {
	if (filters.from && filters.to) {
		return filters.from === filters.to ? `Active on ${filters.from}` : `Active ${filters.from} to ${filters.to}`;
	}
	return filters.from ? `Active since ${filters.from}` : `Active until ${filters.to ?? ""}`;
}
