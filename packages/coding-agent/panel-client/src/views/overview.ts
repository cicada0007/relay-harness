/** The fleet at a glance: what is running, what is parked and why, and what it cost. Every number links to its runs. */

import type { PanelOverview, PanelQueue, PanelTask } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { type Child, h, replace, statusChip, toast } from "../dom.js";
import { ago, DASH, firstLine, plural, shortModel, usd } from "../format.js";
import type { View } from "./types.js";

export function overviewView(): View {
	const root = h("div", { class: "content" });
	let data: PanelOverview | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelOverview>("overview");
		render();
	}

	function render(): void {
		if (!data) return;
		const { spend, resolved } = data;
		const max = Math.max(...spend.daily.map((day) => day.usd), 0.0001);
		replace(
			root,
			h(
				"div",
				{ class: "page-head" },
				h(
					"div",
					{},
					h("p", { class: "eyebrow" }, "Overview"),
					h("h1", {}, headline(data)),
					h(
						"p",
						{ class: "lede" },
						"Read from the queues and run logs on this machine. Nothing here is a second copy.",
					),
				),
			),
			h(
				"div",
				{ class: "tiles" },
				tile(
					"Running now",
					String(data.running.length),
					data.running.length ? "sessions working tasks" : "nothing is working",
				),
				tile(
					"Parked",
					String(data.parked.length),
					data.parked.length ? "waiting on a person" : "nothing waits on you",
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Spend · 30 days"),
					h("span", { class: "value" }, usd(spend.monthUsd)),
					h("span", { class: "note num" }, `today ${usd(spend.todayUsd)} · 7 days ${usd(spend.weekUsd)}`),
					h(
						"div",
						{ class: "spark", "aria-label": "Spend per day for the last 30 days" },
						spend.daily.map((day, index) =>
							h("span", {
								class: index === spend.daily.length - 1 ? "today" : "",
								style: `height: ${Math.max(2, (day.usd / max) * 100)}%`,
								title: `${day.day}: ${usd(day.usd)}`,
							}),
						),
					),
				),
				tile(
					"Cost per resolved task",
					resolved.costPerTaskUsd === undefined ? DASH : usd(resolved.costPerTaskUsd),
					resolved.count
						? `${plural(resolved.count, "task")} verified in 30 days`
						: "no task verified in 30 days yet",
				),
			),
			data.running.length > 0
				? section(
						"Running",
						taskRows(data.running, data.queues, (entry) => [
							h(
								"span",
								{ class: "meta nowrap" },
								entry.task.progress
									? `turn ${entry.task.progress.turn} · ${usd(entry.task.progress.costUsd)} · ${ago(entry.task.progress.at)}`
									: "starting",
							),
						]),
					)
				: null,
			data.stopped.length > 0
				? section(
						"Stopped mid-attempt",
						h(
							"p",
							{ class: "muted" },
							"A run stopped while these were working. Each resumes where it left off when its queue runs again.",
						),
						taskRows(data.stopped, data.queues, (entry) => [
							h(
								"button",
								{
									type: "button",
									onclick: () => {
										api.post(`${queuePath(entry.queueKey)}/run`)
											.then(() => {
												toast("The run started; the attempt resumes.");
												return refresh();
											})
											.catch((error: Error) => toast(error.message, "error"));
									},
								},
								"Resume",
							),
						]),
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
									"button",
									{
										type: "button",
										onclick: () => {
											api.post(
												`${queuePath(entry.queueKey)}/tasks/${encodeURIComponent(entry.task.id)}/retry`,
											)
												.then(() => {
													toast(`${entry.task.id} is back in the queue.`);
													return refresh();
												})
												.catch((error: Error) => toast(error.message, "error"));
										},
									},
									"Retry",
								),
							],
							(entry) => firstLine(entry.task.parkedReason ?? entry.task.lastFailure, 220),
						),
					)
				: null,
			section("Repositories", queueTable(data.queues)),
			Object.keys(spend.byModel).length > 0
				? section(
						"Spend by model · 30 days",
						h(
							"div",
							{ class: "card flush table-wrap" },
							h(
								"table",
								{},
								h("thead", {}, h("tr", {}, h("th", {}, "Model"), h("th", {}, "Spend"))),
								h(
									"tbody",
									{},
									Object.entries(spend.byModel)
										.sort((left, right) => right[1] - left[1])
										.map(([model, value]) =>
											h("tr", {}, h("td", { class: "mono" }, model), h("td", { class: "num" }, usd(value))),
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
		title: "Overview",
		load: refresh,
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

function tile(label: string, value: string, note: string): HTMLElement {
	return h(
		"div",
		{ class: "tile" },
		h("span", { class: "eyebrow" }, label),
		h("span", { class: "value" }, value),
		h("span", { class: "note" }, note),
	);
}

function section(title: string, ...children: Child[]): HTMLElement {
	return h("section", { class: "stack" }, h("h2", {}, title), ...children);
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
					{ class: "stack", style: "gap: 4px; min-width: 0" },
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
	return h(
		"div",
		{ class: "card flush table-wrap" },
		h(
			"table",
			{},
			h(
				"thead",
				{},
				h("tr", {}, h("th", {}, "Repository"), h("th", {}, "State"), h("th", {}, "Tasks"), h("th", {}, "Last run")),
			),
			h(
				"tbody",
				{},
				queues.map((queue) =>
					h(
						"tr",
						{
							class: "clickable",
							onclick: () => {
								window.location.hash = `#/${queuePath(queue.key)}`;
							},
						},
						h(
							"td",
							{},
							h("a", { class: "title", href: `#/${queuePath(queue.key)}` }, queue.name),
							h("div", { class: "sub" }, queue.displayPath),
						),
						h("td", {}, queueState(queue)),
						h(
							"td",
							{ class: "mono nowrap" },
							`${queue.counts.queued} waiting · ${queue.counts.verified} verified${queue.counts.parked ? ` · ${queue.counts.parked} parked` : ""}`,
						),
						h(
							"td",
							{ class: "mono nowrap" },
							queue.lastRun ? `${ago(queue.lastRun.startedAt)} · ${usd(queue.lastRun.costUsd)}` : DASH,
						),
					),
				),
			),
		),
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
