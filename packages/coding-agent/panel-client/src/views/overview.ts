/**
 * The loop at a glance (D-56): the four indicators with their counter-indicators, what is running, what waits on a
 * person, and what it cost against the ceilings. Every number links to the page that shows the runs behind it.
 */

import type {
	IndicatorTile,
	LiveCard,
	PanelIndicators,
	PanelOverview,
	PanelQueue,
	PanelRunStart,
	PanelTask,
} from "../../../src/panel/api-types.js";
import { api, queuePath, taskPath } from "../api.js";
import { type Child, h, replace, statusChip } from "../dom.js";
import {
	ago,
	DASH,
	dateTime,
	duration,
	firstLine,
	plural,
	points,
	share,
	shortModel,
	until,
	usd,
	usdChange,
} from "../format.js";
import { ATTACHED_RUN_NOTE, act, pageHead, runButton, section, sparkline, table, tile } from "../ui.js";
import type { View } from "./types.js";

export function overviewView(): View {
	const root = h("div", { class: "content" });
	let data: PanelOverview | undefined;
	let indicators: PanelIndicators | undefined;
	let indicatorError: string | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelOverview>("overview");
		render();
	}

	function loadIndicators(): void {
		api.get<PanelIndicators>("indicators")
			.then((result) => {
				indicators = result;
				indicatorError = undefined;
				render();
			})
			.catch((error: Error) => {
				indicatorError = error.message;
				render();
			});
	}

	function render(): void {
		if (!data) return;
		// D-64: on Free, a run started here is attached to the panel. The plan is the machine's, so every queue agrees.
		const attached = data.queues.some((queue) => queue.startsAttached);
		replace(
			root,
			pageHead(
				"Overview",
				headline(data),
				"Is the loop improving, what is it doing, and what is it costing. Read from this machine's queues and run logs.",
			),
			section(
				"Is it improving",
				indicators
					? h("div", { class: "indicators" }, indicators.tiles.map(indicatorTile))
					: h("p", { class: "loading" }, indicatorError ?? "Measuring the last 30 days…"),
			),
			liveSection(data, refresh),
			data.stopped.length > 0
				? section(
						"Stopped mid-attempt",
						h(
							"p",
							{ class: "muted" },
							"A run stopped while these were working. Each resumes where it left off when its queue runs again.",
						),
						attached ? h("p", { class: "note" }, ATTACHED_RUN_NOTE) : null,
						taskRows(data.stopped, data.queues, (entry) =>
							runButton("Resume", { attached, className: "" }, (confirmed) =>
								act(
									() => api.post<PanelRunStart>(`${queuePath(entry.queueKey)}/run`, confirmed),
									(started) =>
										started.alreadyRunning
											? "A run is already working this queue."
											: started.attached
												? "The run started; the attempt resumes while the panel is open."
												: "The run started; the attempt resumes.",
									refresh,
								),
							),
						),
					)
				: null,
			data.parked.length > 0
				? section(
						"Parked, waiting on you",
						taskRows(
							data.parked,
							data.queues,
							(entry) => [
								h(
									"a",
									{
										class: "button quiet",
										href: `#/${queuePath(entry.queueKey)}?task=${encodeURIComponent(entry.task.id)}`,
									},
									"Fix and retry",
								),
								h(
									"button",
									{
										type: "button",
										onclick: () =>
											act(
												() => api.post(`${taskPath(entry.queueKey, entry.task.id)}/retry`),
												`${entry.task.id} is back in the queue.`,
												refresh,
											),
									},
									"Retry",
								),
							],
							(entry) => firstLine(entry.task.parkedReason ?? entry.task.lastFailure, 220),
						),
					)
				: null,
			spendSection(data),
			section(
				"Repositories",
				queueTable(data.queues),
				data.latestRun
					? h(
							"p",
							{ class: "muted" },
							"Latest run: ",
							h(
								"a",
								{
									href: `#/${queuePath(data.latestRun.queueKey)}/runs/${encodeURIComponent(data.latestRun.id)}`,
								},
								`${dateTime(data.latestRun.startedAt)}, ${usd(data.latestRun.costUsd)}`,
							),
						)
					: null,
			),
		);
	}

	return {
		element: root,
		title: "Overview",
		async load() {
			await refresh();
			loadIndicators();
		},
		onChange() {
			void refresh();
		},
		dispose() {},
	};
}

function headline(data: PanelOverview): string {
	if (data.queues.length === 0) return "No repositories yet";
	if (data.running.length > 0) return `${plural(data.running.length, "task")} running`;
	if (data.stopped.length > 0) return `${plural(data.stopped.length, "task")} stopped mid-attempt`;
	if (data.parked.length > 0) return `${plural(data.parked.length, "task")} waiting on you`;
	return "All quiet";
}

function indicatorTile(indicator: IndicatorTile): HTMLElement {
	const measured = indicator.status === "measured" && indicator.value !== undefined;
	const value = measured ? (indicator.unit === "usd" ? usd(indicator.value) : share(indicator.value)) : undefined;
	const change =
		indicator.change === undefined
			? undefined
			: indicator.unit === "usd"
				? usdChange(indicator.change)
				: points(indicator.change);
	const counterValue =
		indicator.counter.value === undefined
			? DASH
			: indicator.counter.unit === "usd"
				? usd(indicator.counter.value)
				: indicator.counter.unit === "share"
					? share(indicator.counter.value)
					: String(indicator.counter.value);
	const hasSeries = indicator.series.some((point) => point !== null);
	return h(
		"article",
		{ class: `indicator ${indicator.status}` },
		h(
			"div",
			{ class: "row between" },
			h("span", { class: "eyebrow" }, indicator.title),
			h("a", { class: "more", href: indicator.href }, "runs →"),
		),
		value
			? h(
					"div",
					{ class: "row baseline" },
					h("span", { class: "value" }, value),
					change ? h("span", { class: "change num" }, `${change} vs the 30 days before`) : null,
				)
			: h(
					"span",
					{ class: "unmeasured" },
					indicator.status === "not_measurable" ? "Not yet measurable" : "No number yet",
				),
		hasSeries
			? sparkline(indicator.series, `${indicator.title}, trailing 7 days, for each of the last 30 days`)
			: null,
		h("p", { class: "note" }, indicator.note),
		indicator.breakdown
			? h(
					"ul",
					{ class: "breakdown" },
					indicator.breakdown
						.slice(0, 4)
						.map((row) =>
							h(
								"li",
								{},
								h("span", { class: "mono" }, shortModel(row.label)),
								h("span", { class: "num" }, `${usd(row.value)} · ${row.resolved} resolved`),
							),
						),
				)
			: null,
		h("p", { class: "improving" }, `Improving: ${indicator.improving}`),
		h(
			"div",
			{ class: "counter" },
			h(
				"div",
				{ class: "row between" },
				h("span", { class: "eyebrow" }, indicator.counter.title),
				h("span", { class: "counter-value num" }, counterValue),
			),
			h("p", { class: "note" }, indicator.counter.note),
		),
	);
}

function liveSection(data: PanelOverview, refresh: () => Promise<void>): HTMLElement {
	return section(
		"Running now",
		data.live.length === 0
			? h(
					"div",
					{ class: "empty" },
					h(
						"p",
						{},
						data.queues.length === 0 ? "Add a repository to start." : "Nothing is working a task right now.",
					),
					data.queues.length === 0
						? h("a", { class: "button primary", href: "#/setup" }, "Get started")
						: h("a", { class: "button", href: "#/queue" }, "Open the queue"),
				)
			: h(
					"div",
					{ class: "live-cards" },
					data.live.map((card) => liveCard(card, refresh)),
				),
	);
}

function liveCard(card: LiveCard, refresh: () => Promise<void>): HTMLElement {
	const progress = card.task.progress;
	return h(
		"article",
		{ class: "live-card" },
		h(
			"div",
			{ class: "row between" },
			h("span", { class: "mono faint" }, card.queueName),
			statusChip("running", "running"),
		),
		h(
			"a",
			{ class: "title", href: `#/${queuePath(card.queueKey)}?task=${encodeURIComponent(card.task.id)}` },
			card.task.title,
		),
		h(
			"dl",
			{ class: "facts" },
			h("dt", {}, "turn"),
			h("dd", { class: "num" }, progress ? `${progress.turn} of ${card.task.budgets.turns}` : "starting"),
			h("dt", {}, "time"),
			h("dd", { class: "num" }, card.minutes === undefined ? DASH : duration(card.minutes * 60_000)),
			h("dt", {}, "spend"),
			h(
				"dd",
				{ class: "num" },
				`${usd(progress?.costUsd)}${card.task.budgets.usd ? ` of ${usd(card.task.budgets.usd)}` : ""}`,
			),
			h("dt", {}, "model"),
			h("dd", { class: "mono" }, shortModel(card.task.route?.model)),
		),
		h(
			"p",
			{ class: "note" },
			card.lastAction ? `Last: ${card.lastAction}, ${ago(progress?.at)}` : "No turn has finished yet.",
		),
		card.until
			? h("p", { class: "note" }, `The run starts no new task after ${dateTime(card.until)} (${until(card.until)}).`)
			: null,
		h(
			"div",
			{ class: "row" },
			h(
				"a",
				{ class: "button", href: `#/${queuePath(card.queueKey)}?task=${encodeURIComponent(card.task.id)}` },
				"Message or budget",
			),
			h(
				"button",
				{
					type: "button",
					class: "quiet",
					onclick: () =>
						act(
							() => api.post(`${queuePath(card.queueKey)}/stop`),
							"Stopping the run. The attempt goes back to the queue.",
							refresh,
						),
				},
				"Stop run",
			),
		),
	);
}

function spendSection(data: PanelOverview): HTMLElement {
	const { spend, ceilings } = data;
	const against = (value: number, ceiling: number | undefined) =>
		ceiling === undefined
			? "no ceiling set"
			: `${Math.round((value / ceiling) * 100)}% of the ${usd(ceiling)} ceiling`;
	const byRepo = Object.entries(spend.byRepo).sort((left, right) => right[1] - left[1]);
	const byModel = Object.entries(spend.byModel).sort((left, right) => right[1] - left[1]);
	return section(
		"What it cost",
		h(
			"div",
			{ class: "tiles" },
			tile("Today", usd(spend.todayUsd), against(spend.todayUsd, ceilings.dayUsd)),
			tile("7 days", usd(spend.weekUsd), "model spend, as the run logs recorded it"),
			tile(
				"30 days",
				usd(spend.monthUsd),
				against(spend.monthUsd, ceilings.monthUsd),
				sparkline(
					spend.daily.map((day) => day.usd),
					"Spend per day for the last 30 days",
				),
			),
			tile(
				"Tasks verified · 30 days",
				String(data.resolved.count),
				data.resolved.count ? "cost per resolved task is under Is it improving" : "no task verified in 30 days yet",
			),
		),
		h(
			"div",
			{ class: "split" },
			table(
				[
					{ label: "Repository", cell: (row: [string, number]) => row[0] },
					{ label: "30 days", class: "num", cell: (row) => usd(row[1]) },
				],
				byRepo,
				{
					empty: "No spend recorded in 30 days.",
				},
			),
			table(
				[
					{ label: "Model", class: "mono", cell: (row: [string, number]) => row[0] },
					{ label: "30 days", class: "num", cell: (row) => usd(row[1]) },
				],
				byModel,
				{
					empty: "No spend recorded in 30 days.",
				},
			),
		),
		h(
			"p",
			{ class: "faint note" },
			"Spend is what your providers charge, from their price sheets. Relay meters nothing. ",
			h("a", { href: "#/policies" }, "Set ceilings →"),
		),
	);
}

function taskRows(
	entries: Array<{ queueKey: string; task: PanelTask }>,
	queues: PanelQueue[],
	actions: (entry: { queueKey: string; task: PanelTask }) => Child,
	why?: (entry: { queueKey: string; task: PanelTask }) => string,
): HTMLUListElement {
	const names = new Map(queues.map((queue) => [queue.key, queue.name]));
	return h(
		"ul",
		{ class: "rows" },
		entries.map((entry) =>
			h(
				"li",
				{},
				h(
					"div",
					{ class: "stack tight" },
					h(
						"div",
						{ class: "line" },
						statusChip(
							entry.task.stopped ? "paused" : entry.task.status,
							entry.task.stopped ? "stopped" : entry.task.status,
						),
						h(
							"a",
							{
								class: "title",
								href: `#/${queuePath(entry.queueKey)}?task=${encodeURIComponent(entry.task.id)}`,
							},
							entry.task.title,
						),
					),
					h(
						"span",
						{ class: "meta" },
						[
							names.get(entry.queueKey) ?? entry.queueKey,
							entry.task.id,
							entry.task.route ? `${entry.task.route.tier} · ${shortModel(entry.task.route.model)}` : undefined,
							`attempt ${Math.max(entry.task.attempts, 1)} of ${entry.task.maxAttempts}`,
							entry.task.lastOutcome ? entry.task.lastOutcome.replaceAll("_", " ") : undefined,
						]
							.filter(Boolean)
							.join(" · "),
					),
				),
				h("div", { class: "side-actions" }, actions(entry)),
				why ? h("p", { class: "why" }, why(entry)) : null,
			),
		),
	);
}

function queueTable(queues: PanelQueue[]): HTMLElement {
	if (queues.length === 0) {
		return h(
			"div",
			{ class: "empty" },
			h("p", {}, "No repository is connected yet."),
			h("a", { class: "button primary", href: "#/setup" }, "Add a repository"),
		);
	}
	return table(
		[
			{
				label: "Repository",
				cell: (queue: PanelQueue) => [
					h("a", { class: "title", href: `#/repos/${queue.key}` }, queue.name),
					h("div", { class: "sub" }, queue.displayPath),
				],
			},
			{ label: "State", cell: (queue) => queueState(queue) },
			{
				label: "Tasks",
				class: "mono nowrap",
				cell: (queue) =>
					`${queue.counts.queued} waiting · ${queue.counts.verified} verified${queue.counts.parked ? ` · ${queue.counts.parked} parked` : ""}`,
			},
			{
				label: "Last run",
				class: "mono nowrap",
				cell: (queue) => (queue.lastRun ? `${ago(queue.lastRun.startedAt)} · ${usd(queue.lastRun.costUsd)}` : DASH),
			},
		],
		queues,
		{
			onRow: (queue) => {
				window.location.hash = `#/${queuePath(queue.key)}`;
			},
		},
	);
}

export function queueState(queue: PanelQueue): HTMLElement {
	if (queue.run) {
		return statusChip(
			"running",
			queue.run.responding ? `running · pid ${queue.run.pid}` : `not responding · pid ${queue.run.pid}`,
		);
	}
	if (queue.paused) return statusChip("paused", "paused");
	return statusChip("queued", "idle");
}
