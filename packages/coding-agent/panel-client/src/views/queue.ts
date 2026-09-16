/** One repository's queue: its run, its tasks in the order they run, and the controls the engine enforces. */

import type { PanelQueueDetail, PanelTask } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { confirmButton, h, replace, statusChip, toast } from "../dom.js";
import { ago, DASH, dateTime, firstLine, plural, shortModel, usd } from "../format.js";
import { queueState } from "./overview.js";
import type { View } from "./types.js";

export function queueView(key: string, initialTask: string | undefined): View {
	const root = h("div", { class: "content" });
	const drawerHost = h("div");
	let data: PanelQueueDetail | undefined;
	let selected = initialTask;
	const base = queuePath(key);
	// Made once, so a live refresh never wipes what is being typed.
	const add = h("textarea", {
		placeholder: "Describe a change. One task, or a request to plan into several.",
		"aria-label": "New task",
	});

	const act = (path: string, body: unknown, done: string) =>
		api
			.post(`${base}/${path}`, body)
			.then(() => {
				toast(done);
				return refresh();
			})
			.catch((error: Error) => toast(error.message, "error"));

	async function refresh(): Promise<void> {
		data = await api.get<PanelQueueDetail>(base);
		render();
	}

	function render(): void {
		if (!data) return;
		const { queue, tasks, runs } = data;
		const visible = tasks.filter((task) => task.status !== "removed");
		replace(
			root,
			h(
				"div",
				{ class: "page-head" },
				h(
					"div",
					{},
					h("p", { class: "eyebrow" }, "Queue"),
					h("h1", {}, queue.name),
					h(
						"p",
						{ class: "lede mono", style: "font-size: 13px" },
						`${queue.displayPath} · base ${queue.baseBranch}${queue.blueprint ? "" : " · no blueprint yet"}`,
					),
				),
				h(
					"div",
					{ class: "row" },
					queueState(queue),
					queue.run
						? confirmButton(
								"Stop the run",
								"Click again to stop",
								() => void act("stop", {}, "Stopping. Running attempts go back to the queue."),
							)
						: h(
								"button",
								{
									class: "primary",
									type: "button",
									disabled: queue.counts.queued === 0 || queue.paused !== undefined,
									title: queue.paused
										? "Resume the queue first"
										: queue.counts.queued === 0
											? "Nothing is waiting"
											: "",
									onclick: () =>
										void act("run", {}, "The run started. It keeps going if you close this page."),
								},
								"Start a run",
							),
					queue.paused
						? h("button", { type: "button", onclick: () => void act("resume", {}, "Queue resumed.") }, "Resume")
						: confirmButton(
								"Pause",
								"Click again to pause",
								() => void act("pause", {}, "Paused. A running attempt finishes first."),
								"",
							),
				),
			),
			queue.paused
				? h(
						"p",
						{ class: "notice" },
						`Paused ${ago(queue.paused.at)}${queue.paused.reason ? `: ${queue.paused.reason}` : ""}. No new task starts until you resume.`,
					)
				: null,
			h(
				"section",
				{ class: "card stack" },
				h("h2", {}, "Add work"),
				add,
				h(
					"div",
					{ class: "row" },
					h(
						"button",
						{
							class: "primary",
							type: "button",
							onclick: () => {
								api.post(`${base}/tasks`, { text: add.value })
									.then(() => {
										add.value = "";
										toast("Task added.");
										return refresh();
									})
									.catch((error: Error) => toast(error.message, "error"));
							},
						},
						"Add as one task",
					),
					h(
						"button",
						{
							type: "button",
							onclick: () => {
								api.post<{ id: string }>(`${base}/plan`, { text: add.value })
									.then((job) => {
										toast("Planning. The tasks appear here when the Decider answers.");
										watchJob(job.id);
									})
									.catch((error: Error) => toast(error.message, "error"));
							},
						},
						"Plan it into tasks",
					),
				),
			),
			h(
				"section",
				{ class: "stack" },
				h("h2", {}, `Tasks · ${plural(visible.length, "task")}`),
				visible.length === 0
					? h("div", { class: "empty" }, h("p", {}, "Nothing in the queue. Add work above."))
					: h(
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
										h("th", {}, "Task"),
										h("th", {}, "Tier"),
										h("th", {}, "Attempts"),
										h("th", {}, "Turns"),
										h("th", {}, "Spend"),
										h("th", {}, "Pull request"),
									),
								),
								h(
									"tbody",
									{},
									visible.map((task) =>
										h(
											"tr",
											{
												class: `clickable ${selected === task.id ? "selected" : ""}`,
												onclick: () => {
													selected = task.id;
													render();
												},
											},
											h(
												"td",
												{},
												h(
													"div",
													{ class: "row" },
													statusChip(
														task.stopped ? "paused" : task.status,
														task.stopped ? "stopped" : task.status,
													),
													h("span", { class: "title" }, task.title),
												),
												h(
													"div",
													{ class: "sub" },
													`${task.id} · ${task.priority}${task.dependsOn ? ` · after ${task.dependsOn}` : ""}${task.status === "parked" ? ` · ${firstLine(task.parkedReason, 80)}` : ""}`,
												),
											),
											h(
												"td",
												{ class: "mono nowrap" },
												task.route ? `${task.route.tier} · ${shortModel(task.route.model)}` : DASH,
											),
											h("td", { class: "num" }, `${task.attempts}/${task.maxAttempts}`),
											h(
												"td",
												{ class: "num" },
												task.progress
													? `${task.progress.turn} now`
													: task.turns
														? String(task.turns)
														: DASH,
											),
											h(
												"td",
												{ class: "num" },
												task.costUsd
													? usd(task.costUsd)
													: task.progress
														? usd(task.progress.costUsd)
														: DASH,
											),
											h(
												"td",
												{},
												task.pullRequest
													? h(
															"a",
															{ href: task.pullRequest, target: "_blank", rel: "noopener noreferrer" },
															"Open",
														)
													: DASH,
											),
										),
									),
								),
							),
						),
			),
			h(
				"section",
				{ class: "stack" },
				h("h2", {}, "Runs"),
				runs.length === 0
					? h("p", { class: "faint" }, "No run yet.")
					: h(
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
										h("th", {}, "Started"),
										h("th", {}, "Model"),
										h("th", {}, "Tasks"),
										h("th", {}, "Outcome"),
										h("th", {}, "Spend"),
									),
								),
								h(
									"tbody",
									{},
									runs.map((run) =>
										h(
											"tr",
											{
												class: "clickable",
												onclick: () => {
													window.location.hash = `#/${base}/runs/${encodeURIComponent(run.id)}`;
												},
											},
											h(
												"td",
												{},
												h(
													"a",
													{ href: `#/${base}/runs/${encodeURIComponent(run.id)}` },
													dateTime(run.startedAt),
												),
												h("div", { class: "sub" }, run.id),
											),
											h(
												"td",
												{ class: "mono" },
												run.tiers?.strong
													? `${shortModel(run.tiers.decider)} decides`
													: shortModel(run.model),
											),
											h("td", { class: "num" }, String(run.taskIds.length)),
											h(
												"td",
												{},
												run.finishedAt
													? `${run.verified ?? 0} verified · ${run.parked ?? 0} parked · ${run.stopReason ?? "finished"}`
													: statusChip("running", "running"),
											),
											h("td", { class: "num" }, usd(run.costUsd)),
										),
									),
								),
							),
						),
			),
			drawerHost,
		);
		renderDrawer();
	}

	function watchJob(id: string): void {
		const timer = window.setInterval(() => {
			api.get<{ phase: string; lines: string[] }>(`jobs/${encodeURIComponent(id)}`)
				.then((job) => {
					if (job.phase === "working") return;
					window.clearInterval(timer);
					if (job.phase === "done") {
						toast("Planned. The new tasks are in the queue.");
					} else {
						toast(job.lines.at(-1) ?? "Planning did not finish.", "error");
					}
					void refresh();
				})
				.catch(() => window.clearInterval(timer));
		}, 1500);
	}

	let drawer: { key: string; element: HTMLElement } | undefined;

	function renderDrawer(): void {
		const task = data?.tasks.find((candidate) => candidate.id === selected);
		if (!task) {
			drawer = undefined;
			replace(drawerHost);
			return;
		}
		// Redrawn only when the task changed, so a live refresh never wipes a retry being filled in.
		const drawerKey = `${task.id}:${task.updatedAt}:${task.status}`;
		if (drawer?.key !== drawerKey) {
			drawer = { key: drawerKey, element: taskDrawer(task) };
		}
		replace(
			drawerHost,
			h("div", {
				class: "backdrop",
				onclick: () => {
					selected = undefined;
					render();
				},
			}),
			drawer.element,
		);
	}

	function taskDrawer(task: PanelTask): HTMLElement {
		const turns = h("input", {
			type: "number",
			min: "1",
			step: "1",
			placeholder: String(task.budgets.turns),
			"aria-label": "Turn budget",
		});
		const spend = h("input", {
			type: "number",
			min: "0.5",
			step: "0.5",
			placeholder: task.budgets.usd ? String(task.budgets.usd) : "none",
			"aria-label": "Spend budget",
		});
		const note = h("input", {
			type: "text",
			placeholder: "What changed, for the next attempt",
			"aria-label": "Note",
		});
		const close = () => {
			selected = undefined;
			render();
		};
		const drawer = h(
			"aside",
			{ class: "drawer", role: "dialog", "aria-label": `Task ${task.id}` },
			h(
				"header",
				{},
				h(
					"div",
					{ class: "stack", style: "gap: 6px" },
					h("div", { class: "row" }, statusChip(task.status), h("span", { class: "faint mono" }, task.id)),
					h("h2", {}, task.title),
				),
				h("button", { class: "quiet", type: "button", onclick: close, "aria-label": "Close" }, "Close"),
			),
			h(
				"div",
				{ class: "body" },
				h(
					"dl",
					{ class: "kv" },
					h("dt", {}, "branch"),
					h("dd", { class: "mono" }, task.branch),
					h("dt", {}, "route"),
					h(
						"dd",
						{ class: "mono" },
						task.route ? `${task.route.tier} · ${task.route.model} · ${task.route.row}` : "not routed yet",
					),
					h("dt", {}, "budgets"),
					h(
						"dd",
						{ class: "mono" },
						`${task.budgets.turns} turns${task.budgets.usd ? ` · ${usd(task.budgets.usd)}` : ""}`,
					),
					h("dt", {}, "used"),
					h(
						"dd",
						{ class: "mono" },
						`${task.turns} turns · ${usd(task.costUsd)} · ${task.attempts} of ${task.maxAttempts} attempts`,
					),
					h("dt", {}, "source"),
					h(
						"dd",
						{},
						task.source.url
							? h(
									"a",
									{ href: task.source.url, target: "_blank", rel: "noopener noreferrer" },
									`issue #${task.source.number}`,
								)
							: task.source.kind,
					),
					h("dt", {}, "added"),
					h("dd", {}, dateTime(task.createdAt)),
					task.pullRequest
						? [
								h("dt", {}, "pull request"),
								h(
									"dd",
									{},
									h(
										"a",
										{ href: task.pullRequest, target: "_blank", rel: "noopener noreferrer" },
										task.pullRequest,
									),
								),
							]
						: null,
				),
				h(
					"div",
					{ class: "stack" },
					h("span", { class: "eyebrow" }, "Brief"),
					h("p", { style: "white-space: pre-wrap" }, task.brief),
				),
				task.status === "parked" || task.lastFailure
					? h(
							"div",
							{ class: "stack" },
							h(
								"span",
								{ class: "eyebrow" },
								task.status === "parked" ? `Parked · ${task.lastOutcome ?? ""}` : "Last attempt",
							),
							task.failingCommand
								? h("p", { class: "mono", style: "font-size: 12px" }, `failing: ${task.failingCommand}`)
								: null,
							h("div", { class: "term log" }, task.parkedReason ?? task.lastFailure ?? ""),
						)
					: null,
				task.status === "parked"
					? h(
							"form",
							{
								class: "stack card",
								onsubmit: (event: Event) => {
									event.preventDefault();
									void act(
										`tasks/${encodeURIComponent(task.id)}/retry`,
										{
											...(turns.value ? { turns: Number(turns.value) } : {}),
											...(spend.value ? { usd: Number(spend.value) } : {}),
											...(note.value.trim() ? { note: note.value.trim() } : {}),
										},
										`${task.id} is back in the queue for one more attempt.`,
									);
								},
							},
							h("h3", {}, "Send it back"),
							h(
								"p",
								{ class: "muted", style: "font-size: 13px" },
								"One more attempt, resuming the task's session and told why the last one stopped.",
							),
							h(
								"div",
								{ class: "split" },
								h("label", { class: "field" }, "Turns", turns),
								h("label", { class: "field" }, "Spend budget (USD)", spend),
							),
							h("label", { class: "field" }, "Note", note),
							h("div", {}, h("button", { class: "primary", type: "submit" }, "Retry the task")),
						)
					: null,
				task.status === "queued" || task.status === "parked"
					? h(
							"div",
							{ class: "stack" },
							h("span", { class: "eyebrow" }, "Priority"),
							h(
								"div",
								{ class: "row" },
								(["high", "normal", "low"] as const).map((priority) =>
									h(
										"button",
										{
											type: "button",
											class: priority === task.priority ? "primary" : "",
											onclick: () =>
												void act(
													`tasks/${encodeURIComponent(task.id)}/priority`,
													{ priority },
													`${task.id} priority ${priority}.`,
												),
										},
										priority,
									),
								),
							),
						)
					: null,
				task.status === "queued" || task.status === "parked" || task.status === "verified"
					? h(
							"div",
							{},
							confirmButton("Take off the queue", "Click again to remove", () => {
								api.delete(`${base}/tasks/${encodeURIComponent(task.id)}`)
									.then(() => {
										toast(`${task.id} removed. Its branch is kept.`);
										selected = undefined;
										return refresh();
									})
									.catch((error: Error) => toast(error.message, "error"));
							}),
						)
					: null,
				task.status === "running"
					? h(
							"p",
							{ class: "muted", style: "font-size: 13px" },
							"A running task finishes or stops with its run. Stop the run to send it back to the queue.",
						)
					: null,
			),
		);
		drawer.addEventListener("keydown", (event) => {
			if (event.key === "Escape") close();
		});
		return drawer;
	}

	return {
		element: root,
		get title() {
			return data?.queue.name ?? key;
		},
		load: refresh,
		onChange() {
			void refresh();
		},
		dispose() {},
	};
}
