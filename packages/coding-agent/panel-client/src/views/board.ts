/**
 * The Queue (D-56): every task on this machine in four columns: backlog, running, parked, and done in the last seven
 * days. The backlog reorders by dragging, or with the move buttons; the scheduler still decides what runs, so nothing
 * can be dragged into Running. A card opens the task in its repository's queue.
 */

import type { PanelBoard, PanelRunStart, PanelTask } from "../../../src/panel/api-types.js";
import { addWork, api, queuePath, taskPath } from "../api.js";
import { h, onEnter, replace } from "../dom.js";
import { ago, firstLine, shortModel, usd } from "../format.js";
import { ATTACHED_RUN_NOTE, act, FieldSet, pageHead, pricesNote, runButton } from "../ui.js";
import type { View } from "./types.js";

type Column = "queued" | "running" | "parked" | "verified";

const COLUMNS: Array<{ id: Column; title: string; empty: string }> = [
	{ id: "queued", title: "Backlog", empty: "Nothing waiting." },
	{ id: "running", title: "Running", empty: "Nothing running." },
	{ id: "parked", title: "Parked", empty: "Nothing waits on you." },
	{ id: "verified", title: "Done, 7 days", empty: "Nothing verified this week." },
];

function headline(entries: readonly Entry[]): string {
	const count = (test: (task: PanelTask) => boolean) => entries.filter((entry) => test(entry.task)).length;
	const parts = [
		`${count((task) => task.status === "queued")} waiting`,
		`${count((task) => task.status === "running" && !task.stopped)} running`,
	];
	const stopped = count((task) => task.status === "running" && task.stopped === true);
	if (stopped > 0) parts.push(`${stopped} stopped mid-attempt`);
	return parts.join(", ");
}

interface Entry {
	queueKey: string;
	queueName: string;
	task: PanelTask;
}

export function boardView(params: URLSearchParams): View {
	const root = h("div", { class: "content wide" });
	const fields = new FieldSet();
	let data: PanelBoard | undefined;
	let repo = params.get("repo") ?? "";
	const focus = params.get("status");
	let dragging: Entry | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelBoard>("board");
		render();
	}

	function render(): void {
		if (!data) return;
		const visible = data.tasks.filter((entry) => !repo || entry.queueKey === repo);
		const target =
			data.repos.find((candidate) => candidate.key === repo) ??
			(data.repos.length === 1 ? data.repos[0] : undefined);
		replace(
			root,
			pageHead(
				"Queue",
				headline(visible),
				`Drag a waiting task to reorder it within its repository. The run takes higher priorities first, then this order. ${pricesNote()}`,
			),
			h(
				"div",
				{ class: "toolbar" },
				h(
					"div",
					{ class: "chips", role: "group", "aria-label": "Repository" },
					chip("All repositories", repo === ""),
					data.repos.map((candidate) => chip(candidate.name, repo === candidate.key, candidate.key)),
				),
			),
			target
				? bulk(target)
				: data.repos.length > 1
					? h("p", { class: "faint note" }, "Choose a repository to add work, import issues or start a run.")
					: null,
			data.repos.length === 0
				? h(
						"div",
						{ class: "empty" },
						h("p", {}, "No repository has a queue yet."),
						h("a", { class: "button primary", href: "#/setup" }, "Add a repository"),
					)
				: h(
						"div",
						{ class: "board" },
						COLUMNS.map((column) => {
							const entries = visible
								.filter((entry) => entry.task.status === column.id)
								.sort((left, right) =>
									column.id === "verified" || column.id === "parked"
										? (right.task.finishedAt ?? 0) - (left.task.finishedAt ?? 0)
										: 0,
								);
							return h(
								"section",
								{ class: `column${focus === column.id ? " focus" : ""}`, "aria-label": column.title },
								h(
									"header",
									{},
									h("h2", {}, column.title),
									h("span", { class: "count num" }, String(entries.length)),
								),
								entries.length === 0
									? h("p", { class: "faint note" }, column.empty)
									: h(
											"ol",
											{ class: "cards" },
											entries.map((entry) => card(entry, column.id, entries)),
										),
							);
						}),
					),
		);
	}

	function chip(label: string, active: boolean, key = ""): HTMLButtonElement {
		return h(
			"button",
			{
				type: "button",
				class: `chip${active ? " active" : ""}`,
				"aria-pressed": active ? "true" : "false",
				onclick: () => {
					repo = key;
					window.history.replaceState(null, "", key ? `#/queue?repo=${encodeURIComponent(key)}` : "#/queue");
					render();
				},
			},
			label,
		);
	}

	function bulk(target: PanelBoard["repos"][number]): HTMLElement {
		const add = fields.input("add", { placeholder: `Add a task to ${target.name}` });
		const label = fields.input("label", { placeholder: "issue label", class: "mono-input" });
		const hours = fields.input("hours", { type: "number", min: "1", step: "1", placeholder: "hours" });
		const addTask = () => {
			const text = fields.value("add");
			if (!text) return;
			act(
				() => addWork(target.key, text),
				(imported) => imported ?? "Added to the backlog.",
				() => {
					fields.set("add", "");
					return refresh();
				},
			);
		};
		const importLabel = () => {
			const name = fields.value("label");
			if (!name) return;
			act(
				() => api.post<{ id: string }>(`${queuePath(target.key)}/import`, { label: name }),
				`Importing open issues labelled ${name}.`,
				() => {
					fields.set("label", "");
					window.setTimeout(() => void refresh(), 4000);
				},
			);
		};
		return h(
			"div",
			{ class: "card bulk" },
			h(
				"div",
				{ class: "row grow" },
				onEnter(add, addTask),
				h("button", { type: "button", class: "primary", onclick: addTask }, "Add"),
			),
			h(
				"div",
				{ class: "row" },
				target.github
					? [
							h("span", { class: "faint mono" }, "import issues"),
							onEnter(label, importLabel),
							h("button", { type: "button", onclick: importLabel }, "Import"),
							h("span", { class: "divider" }),
						]
					: null,
				h("span", { class: "faint mono" }, "run for"),
				hours,
				// D-64: on Free the run is attached to the panel rather than unattended, and says so before it starts.
				runButton(
					target.startsAttached ? "Start a run" : "Start unattended",
					{
						attached: target.startsAttached,
						className: "",
						disabled: target.running || target.paused || target.quarantined,
						title: target.quarantined
							? "The repository is quarantined"
							: target.paused
								? "The queue is paused"
								: target.running
									? "A run is already working it"
									: undefined,
					},
					(confirmed) => {
						const value = Number(fields.value("hours"));
						const limited = Number.isFinite(value) && value > 0;
						act(
							() =>
								api.post<PanelRunStart>(`${queuePath(target.key)}/run`, {
									...(limited ? { hours: value } : {}),
									...confirmed,
								}),
							(started) =>
								started.alreadyRunning
									? "A run is already working this queue."
									: started.attached
										? `Working the backlog${limited ? ` for ${value} h` : ""} while the panel is open.`
										: `Working the backlog unattended${limited ? ` for ${value} h` : ""}.`,
							refresh,
						);
					},
				),
				target.startsAttached ? h("span", { class: "note" }, ATTACHED_RUN_NOTE) : null,
				target.paused
					? h(
							"button",
							{
								type: "button",
								onclick: () => act(() => api.post(`${queuePath(target.key)}/resume`), "Resumed.", refresh),
							},
							"Resume queue",
						)
					: h(
							"button",
							{
								type: "button",
								class: "quiet",
								onclick: () =>
									act(
										() => api.post(`${queuePath(target.key)}/pause`),
										"Paused. A running attempt stops at the end of its turn and resumes on the next run.",
										refresh,
									),
							},
							"Pause queue",
						),
			),
		);
	}

	function card(entry: Entry, column: Column, siblings: Entry[]): HTMLElement {
		const { task } = entry;
		const href = `#/${queuePath(entry.queueKey)}?task=${encodeURIComponent(task.id)}`;
		const sameRepo = siblings.filter((other) => other.queueKey === entry.queueKey);
		const position = sameRepo.indexOf(entry);
		const move = (body: Record<string, string>, done: string) =>
			act(() => api.post(`${taskPath(entry.queueKey, task.id)}/move`, body), done, refresh);
		const element = h(
			"li",
			{ class: `task-card ${task.priority}`, draggable: column === "queued" ? "true" : undefined },
			h(
				"div",
				{ class: "row between" },
				h("span", { class: "mono faint" }, `${entry.queueName} · ${task.id}`),
				task.priority !== "normal" ? h("span", { class: "pill" }, task.priority) : null,
			),
			h("a", { class: "title", href }, task.title),
			h(
				"p",
				{ class: "meta" },
				[
					task.route ? `${task.route.tier} · ${shortModel(task.route.model)}` : "not routed yet",
					`${task.budgets.turns} turns${task.budgets.usd ? ` · ${usd(task.budgets.usd)}` : ""}`,
					task.attempts > 0 ? `attempt ${task.attempts}/${task.maxAttempts}` : undefined,
					task.source.kind === "issue" ? `issue #${task.source.number}` : undefined,
					task.dependsOn ? `after ${task.dependsOn}` : undefined,
				]
					.filter(Boolean)
					.join(" · "),
			),
			column === "running" && task.progress
				? h(
						"p",
						{ class: "meta" },
						`turn ${task.progress.turn} · ${usd(task.progress.costUsd)} · ${ago(task.progress.at)}`,
					)
				: null,
			column === "running" && task.stopped
				? h("p", { class: "meta" }, "stopped mid-attempt; resumes on the next run")
				: null,
			column === "parked" ? h("p", { class: "why" }, firstLine(task.parkedReason ?? task.lastFailure, 160)) : null,
			column === "verified" && task.pullRequest
				? h("a", { class: "meta", href: task.pullRequest, target: "_blank", rel: "noreferrer" }, "pull request ↗")
				: null,
			column === "queued"
				? h(
						"div",
						{ class: "row card-actions" },
						h(
							"button",
							{
								type: "button",
								class: "quiet",
								disabled: position <= 0,
								"aria-label": `Move ${task.id} up`,
								onclick: () => {
									const before = sameRepo[position - 1];
									if (before) move({ before: before.task.id }, `${task.id} moved up.`);
								},
							},
							"↑",
						),
						h(
							"button",
							{
								type: "button",
								class: "quiet",
								disabled: position >= sameRepo.length - 1,
								"aria-label": `Move ${task.id} down`,
								onclick: () => {
									const after = sameRepo[position + 2];
									move(after ? { before: after.task.id } : { position: "bottom" }, `${task.id} moved down.`);
								},
							},
							"↓",
						),
						h(
							"button",
							{
								type: "button",
								class: "quiet",
								disabled: position <= 0,
								onclick: () => move({ position: "top" }, `${task.id} is next in its priority.`),
							},
							"Top",
						),
					)
				: null,
			column === "parked"
				? h(
						"div",
						{ class: "row card-actions" },
						h("a", { class: "button quiet", href }, "Fix"),
						h(
							"button",
							{
								type: "button",
								onclick: () =>
									act(
										() => api.post(`${taskPath(entry.queueKey, task.id)}/retry`),
										`${task.id} is back in the backlog.`,
										refresh,
									),
							},
							"Retry",
						),
					)
				: null,
		);
		if (column === "queued") {
			element.addEventListener("dragstart", (event) => {
				dragging = entry;
				event.dataTransfer?.setData("text/plain", task.id);
				element.classList.add("dragging");
			});
			element.addEventListener("dragend", () => {
				dragging = undefined;
				element.classList.remove("dragging");
			});
			element.addEventListener("dragover", (event) => {
				if (dragging && dragging !== entry && dragging.queueKey === entry.queueKey) {
					event.preventDefault();
					element.classList.add("drop");
				}
			});
			element.addEventListener("dragleave", () => element.classList.remove("drop"));
			element.addEventListener("drop", (event) => {
				event.preventDefault();
				element.classList.remove("drop");
				const moved = dragging;
				if (!moved || moved.queueKey !== entry.queueKey || moved === entry) return;
				act(
					() => api.post(`${taskPath(moved.queueKey, moved.task.id)}/move`, { before: task.id }),
					`${moved.task.id} now runs before ${task.id}.`,
					refresh,
				);
			});
		}
		return element;
	}

	return {
		element: root,
		title: "Queue",
		load: refresh,
		onChange() {
			if (!fields.focused && !dragging) void refresh();
		},
		dispose() {},
	};
}
