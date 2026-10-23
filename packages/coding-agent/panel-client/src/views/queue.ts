/**
 * One repository's queue: its run, its tasks in the order they run, and every control the engine enforces. A task opens
 * in a drawer with its details, its changes, and, while it runs, the live controls: a message, a new budget, cancel.
 *
 * The page reads the queue once, then its own stream pushes the queue and its commands whenever they change (DASH-03),
 * so following a live run never asks again.
 */

import type {
	CheckpointView,
	ControlCommandView,
	PanelQueueDetail,
	PanelRunStart,
	PanelTask,
	PanelWorkflow,
	PanelWorkflows,
	TaskDiffView,
} from "../../../src/panel/api-types.js";
import { addWork, api, queuePath, taskPath } from "../api.js";
import { diffBlock } from "../diff.js";
import { type Child, confirmButton, h, replace, statusChip, toast } from "../dom.js";
import { ago, clock, DASH, dateTime, duration, firstLine, plural, shortModel, usd } from "../format.js";
import {
	ATTACHED_RUN_LIVE,
	ATTACHED_RUN_NOTE,
	boundLabel,
	FieldSet,
	kv,
	meter,
	numberOrUndefined,
	pricesNote,
	act as run,
	runButton,
	runStarted,
	table,
} from "../ui.js";
import { queueState } from "./overview.js";
import type { View } from "./types.js";

type DrawerTab = "task" | "changes" | "controls";

/**
 * D-97: the repository's saved workflows, each with when it runs, when next, how its last run went, and the change that
 * waits for the person on the Learning page.
 */
function workflowsSection(workflows: PanelWorkflows): HTMLElement {
	return h(
		"section",
		{ class: "stack" },
		h("h2", {}, `Workflows · ${plural(workflows.rows.length, "workflow")}`),
		workflows.notFiring
			? h(
					"p",
					{ class: "muted small" },
					"Nothing fires them by themselves right now: Relay's background service runs them while it runs with workflows on.",
				)
			: null,
		table(
			[
				{
					label: "Workflow",
					cell: (row: PanelWorkflow) => [
						h("span", { class: "title" }, row.name),
						h("div", { class: "sub" }, row.description ?? row.file),
					],
				},
				{
					label: "Runs",
					cell: (row) => [
						row.trigger,
						row.nextRunAt ? h("div", { class: "sub" }, `next ${dateTime(Date.parse(row.nextRunAt))}`) : null,
					],
				},
				{
					label: "Last run",
					cell: (row) => [
						row.lastRun ? row.lastRun.line : "none yet",
						row.waiting ? h("div", { class: "sub" }, `Waits for you on the Learning page: ${row.waiting}`) : null,
					],
				},
			],
			workflows.rows,
			{ empty: "No workflows yet. Add one with relay workflow add <name> --template nightly." },
		),
		...workflows.broken.map((entry) =>
			h(
				"p",
				{ class: "muted small" },
				`${entry.file} is not a workflow, so it does not run: ${entry.problems.join(" ")}`,
			),
		),
	);
}

export function queueView(key: string, initialTask: string | undefined): View {
	const root = h("div", { class: "content" });
	const drawerHost = h("div");
	const fields = new FieldSet();
	let data: PanelQueueDetail | undefined;
	let commands: ControlCommandView[] = [];
	let selected = initialTask;
	let tab: DrawerTab = "task";
	let diff: { taskId: string; view?: TaskDiffView; error?: string } | undefined;
	let checkpoint: { taskId: string; view: CheckpointView | null } | undefined;
	/** Something arrived while a field was being typed in, so it is drawn once the typing stops. */
	let stale = false;
	const base = queuePath(key);
	const add = fields.textarea("add", {
		placeholder: "Describe a change. One task, or a request to plan into several.",
		"aria-label": "New task",
	});

	const post = (path: string, body: unknown, done: string, after?: () => void) =>
		run(
			() => api.post(`${base}/${path}`, body),
			done,
			() => {
				after?.();
				return refresh();
			},
		);

	async function refresh(): Promise<void> {
		[data, { commands }] = await Promise.all([
			api.get<PanelQueueDetail>(base),
			api.get<{ commands: ControlCommandView[] }>(`${base}/control`).catch(() => ({ commands: [] })),
		]);
		render();
	}

	/** Draws what the stream pushed, unless it is what the page already shows or someone is typing. */
	function pushed(apply: () => boolean): void {
		if (!apply()) return;
		if (fields.focused) stale = true;
		else render();
	}

	function render(): void {
		if (!data) return;
		const { queue, tasks, runs } = data;
		const visible = tasks.filter((task) => task.status !== "removed");
		const removed = tasks.filter((task) => task.status === "removed");
		replace(
			root,
			h(
				"div",
				{ class: "page-head" },
				h(
					"div",
					{},
					h("p", { class: "eyebrow" }, h("a", { href: "#/queue" }, "Queue"), " / ", queue.name),
					h("h1", {}, queue.name),
					h(
						"p",
						{ class: "lede mono small" },
						`${queue.displayPath} · base ${queue.baseBranch}${queue.blueprint ? "" : " · no blueprint yet"} · `,
						h("a", { href: `#/repos/${key}` }, "repository"),
						" · ",
						h("a", { href: "#/policies" }, "ceilings"),
					),
				),
				h(
					"div",
					{ class: "row" },
					queueState(queue),
					queue.run
						? confirmButton("Stop the run", "Click again to stop", () =>
								post("stop", {}, "Stopping. Running attempts go back to the queue."),
							)
						: runButton(
								"Start a run",
								{
									attached: queue.startsAttached,
									disabled: queue.counts.queued === 0 || queue.paused !== undefined,
									title: queue.paused
										? "Resume the queue first"
										: queue.counts.queued === 0
											? "Nothing is waiting"
											: "",
								},
								(confirmed) =>
									run(() => api.post<PanelRunStart>(`${base}/run`, confirmed), runStarted, refresh),
							),
					queue.paused
						? h(
								"button",
								{
									type: "button",
									onclick: () =>
										post(
											"resume",
											{},
											queue.run ? "Queue resumed. The run goes on." : "Queue resumed. Start a run to go on.",
										),
								},
								"Resume",
							)
						: drainButton(() =>
								post(
									"pause",
									{},
									queue.run && queue.counts.running > 0
										? "Draining. The running attempt finishes, and no new task starts."
										: "Paused. No task starts until you resume.",
								),
							),
				),
			),
			queue.quarantined
				? h(
						"div",
						{ class: "notice row between" },
						h(
							"span",
							{},
							`Quarantined ${ago(queue.quarantined.at)}${queue.quarantined.reason ? `: ${queue.quarantined.reason}` : ""}. No run starts here until the quarantine is lifted.`,
						),
						confirmButton(
							"Lift the quarantine",
							"Click again to lift",
							() =>
								run(
									() => api.delete(`${base}/quarantine`),
									"Quarantine lifted. The queue is paused; resume it to run.",
									refresh,
								),
							"",
						),
					)
				: queue.paused
					? h(
							"p",
							{ class: "notice" },
							`Paused ${ago(queue.paused.at)}${queue.paused.reason ? `: ${queue.paused.reason}` : ""}. No new task starts until you resume.`,
						)
					: null,
			// D-64: on Free the run lives as long as the panel, and the page says so before and while it runs.
			queue.run?.attached
				? h("p", { class: "notice" }, ATTACHED_RUN_LIVE)
				: !queue.run && queue.startsAttached && queue.counts.queued > 0
					? h("p", { class: "note" }, ATTACHED_RUN_NOTE)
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
							onclick: () =>
								run(
									() => addWork(key, add.value),
									(imported) => imported ?? "Task added.",
									() => {
										fields.set("add", "");
										return refresh();
									},
								),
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
										watchJob(job.id, "Planned. The new tasks are in the queue.");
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
				table(
					[
						{
							label: "Task",
							cell: (task: PanelTask) => [
								h(
									"div",
									{ class: "row" },
									statusChip(task.stopped ? "paused" : task.status, task.stopped ? "stopped" : task.status),
									h(
										"a",
										{ class: "title", href: `#/${base}?task=${encodeURIComponent(task.id)}` },
										task.title,
									),
								),
								h(
									"div",
									{ class: "sub" },
									`${task.id} · ${task.priority}${task.dependsOn?.length ? ` · after ${task.dependsOn.join(", ")}` : ""}${task.status === "parked" ? ` · ${firstLine(task.parkedReason, 80)}` : ""}`,
								),
							],
						},
						{
							label: "Tier",
							class: "mono nowrap",
							cell: (task) => (task.route ? `${task.route.tier} · ${shortModel(task.route.model)}` : DASH),
						},
						{ label: "Attempts", class: "num", cell: (task) => `${task.attempts}/${task.maxAttempts}` },
						{
							label: "Turns",
							class: "num",
							cell: (task) =>
								task.progress
									? `${task.progress.turn} of ${task.budgets.turns}`
									: task.turns
										? `${task.turns}`
										: DASH,
						},
						{
							label: "Spend",
							class: "num",
							cell: (task) =>
								task.progress ? usd(task.progress.costUsd) : task.costUsd ? usd(task.costUsd) : DASH,
						},
						{
							label: "Pull request",
							cell: (task) =>
								task.pullRequest
									? h("a", { href: task.pullRequest, target: "_blank", rel: "noopener noreferrer" }, "Open")
									: DASH,
						},
					],
					visible,
					{
						empty: "Nothing in the queue. Add work above.",
						onRow: (task) => select(task.id),
					},
				),
				removed.length > 0
					? h(
							"details",
							{ class: "quiet-details" },
							h("summary", {}, `${plural(removed.length, "removed task")}`),
							h(
								"ul",
								{ class: "plain" },
								removed.map((task) =>
									h(
										"li",
										{},
										h("span", { class: "mono faint" }, task.id),
										" ",
										task.title,
										task.removedReason ? h("span", { class: "faint" }, ` · ${task.removedReason}`) : null,
									),
								),
							),
						)
					: null,
			),
			data.workflows ? workflowsSection(data.workflows) : null,
			h(
				"section",
				{ class: "stack" },
				h("h2", {}, "Runs"),
				table(
					[
						{
							label: "Started",
							cell: (summary: PanelQueueDetail["runs"][number]) => [
								h(
									"a",
									{ href: `#/${base}/runs/${encodeURIComponent(summary.id)}` },
									dateTime(summary.startedAt),
								),
								h("div", { class: "sub" }, summary.id),
							],
						},
						{
							label: "Model",
							class: "mono",
							cell: (summary) =>
								summary.tiers?.strong
									? `${shortModel(summary.tiers.decider)} decides`
									: shortModel(summary.model),
						},
						{ label: "Tasks", class: "num", cell: (summary) => String(summary.taskIds.length) },
						{
							label: "Outcome",
							cell: (summary) =>
								summary.finishedAt
									? `${summary.verified ?? 0} verified · ${summary.parked ?? 0} parked · ${(summary.stopReason ?? "finished").replaceAll("_", " ")}`
									: statusChip("running", "running"),
						},
						{ label: "Spend", class: "num", cell: (summary) => usd(summary.costUsd) },
						{
							label: "Budget that bound",
							class: "mono small nowrap",
							cell: (summary) => boundLabel(summary.bound),
						},
					],
					runs,
					{
						empty: "No run yet.",
						onRow: (summary) => {
							window.location.hash = `#/${base}/runs/${encodeURIComponent(summary.id)}`;
						},
					},
				),
				runs.length > 0 ? h("p", { class: "faint small" }, pricesNote()) : null,
			),
			drawerHost,
		);
		renderDrawer();
	}

	function select(id: string | undefined): void {
		selected = id;
		tab = "task";
		render();
	}

	function watchJob(id: string, done: string): void {
		const timer = window.setInterval(() => {
			api.get<{ phase: string; lines: string[] }>(`jobs/${encodeURIComponent(id)}`)
				.then((job) => {
					if (job.phase === "working") return;
					window.clearInterval(timer);
					if (job.phase === "done") toast(done);
					else toast(job.lines.at(-1) ?? "The command did not finish.", "error");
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
		// Redrawn only when what it shows changed, so a live refresh never wipes a form being filled in.
		const taskCommands = commands.filter((command) => command.taskId === task.id);
		const drawerKey = [
			task.id,
			task.updatedAt,
			task.status,
			task.progress?.turn,
			tab,
			diff?.view ? 1 : diff?.error ? 2 : 0,
			checkpoint?.taskId,
			JSON.stringify(taskCommands),
		].join(":");
		if (drawer?.key !== drawerKey) {
			drawer = { key: drawerKey, element: taskDrawer(task, taskCommands) };
		}
		replace(drawerHost, h("div", { class: "backdrop", onclick: () => select(undefined) }), drawer?.element);
	}

	function taskDrawer(task: PanelTask, taskCommands: ControlCommandView[]): HTMLElement {
		const close = () => select(undefined);
		const tabs: Array<[DrawerTab, string, boolean]> = [
			["task", "Task", true],
			["changes", "Changes", task.status !== "queued" || task.attempts > 0],
			["controls", task.status === "running" ? "Live controls" : "Controls", true],
		];
		const element = h(
			"aside",
			{ class: "drawer", role: "dialog", "aria-label": `Task ${task.id}` },
			h(
				"header",
				{},
				h(
					"div",
					{ class: "stack tight" },
					h(
						"div",
						{ class: "row" },
						statusChip(task.stopped ? "paused" : task.status, task.stopped ? "stopped" : task.status),
						h("span", { class: "faint mono" }, task.id),
					),
					h("h2", {}, task.title),
				),
				h("button", { class: "quiet", type: "button", onclick: close, "aria-label": "Close" }, "Close"),
			),
			h(
				"nav",
				{ class: "tabs", "aria-label": "Task sections" },
				tabs
					.filter(([, , shown]) => shown)
					.map(([id, label]) =>
						h(
							"button",
							{
								type: "button",
								class: `tab${tab === id ? " active" : ""}`,
								"aria-pressed": tab === id ? "true" : "false",
								onclick: () => {
									tab = id;
									if (id === "changes") loadDiff(task);
									if (id === "controls" && task.status === "running") loadCheckpoint(task);
									renderDrawer();
								},
							},
							label,
						),
					),
			),
			h(
				"div",
				{ class: "body" },
				tab === "task" ? taskTab(task) : tab === "changes" ? changesTab(task) : controlsTab(task, taskCommands),
			),
		);
		element.addEventListener("keydown", (event) => {
			if (event.key === "Escape") close();
		});
		return element;
	}

	function taskTab(task: PanelTask): Child {
		return [
			task.status === "running"
				? h(
						"div",
						{ class: "stack tight" },
						h("span", { class: "eyebrow" }, "Budget used"),
						h(
							"div",
							{ class: "meter-row" },
							h("span", { class: "mono small" }, `turns ${task.progress?.turn ?? 0} of ${task.budgets.turns}`),
							meter(task.progress?.turn, task.budgets.turns, "Turns used"),
						),
						task.budgets.usd
							? h(
									"div",
									{ class: "meter-row" },
									h(
										"span",
										{ class: "mono small" },
										`spend ${usd(task.progress?.costUsd)} of ${usd(task.budgets.usd)}`,
									),
									meter(task.progress?.costUsd, task.budgets.usd, "Spend used"),
								)
							: h(
									"p",
									{ class: "faint small" },
									"No spend budget: only the run's spend cap and the ceilings apply.",
								),
					)
				: null,
			kv([
				["branch", h("span", { class: "mono" }, task.branch)],
				[
					"route",
					h(
						"span",
						{ class: "mono" },
						task.route ? `${task.route.tier} · ${task.route.model} · ${task.route.row}` : "not routed yet",
					),
				],
				[
					"budgets",
					h(
						"span",
						{ class: "mono" },
						`${task.budgets.turns} turns${task.budgets.usd ? ` · ${usd(task.budgets.usd)}` : ""}`,
					),
				],
				[
					"used",
					h(
						"span",
						{ class: "mono" },
						`${task.turns} turns · ${usd(task.costUsd)} · ${task.attempts} of ${task.maxAttempts} attempts`,
					),
				],
				[
					"source",
					task.source.url
						? h(
								"a",
								{ href: task.source.url, target: "_blank", rel: "noopener noreferrer" },
								`issue #${task.source.number}`,
							)
						: task.source.kind,
				],
				["added", dateTime(task.createdAt)],
				[
					"pull request",
					task.pullRequest
						? h("a", { href: task.pullRequest, target: "_blank", rel: "noopener noreferrer" }, task.pullRequest)
						: DASH,
				],
			]),
			h(
				"div",
				{ class: "stack tight" },
				h("span", { class: "eyebrow" }, "Brief"),
				h("p", { class: "pre" }, task.brief),
			),
			task.status === "parked" || task.lastFailure
				? h(
						"div",
						{ class: "stack tight" },
						h(
							"span",
							{ class: "eyebrow" },
							task.status === "parked"
								? `Parked · ${(task.lastOutcome ?? "").replaceAll("_", " ")}`
								: "Last attempt",
						),
						task.failingCommand ? h("p", { class: "mono small" }, `failing: ${task.failingCommand}`) : null,
						h("div", { class: "term log" }, task.parkedReason ?? task.lastFailure ?? ""),
					)
				: null,
			task.status === "parked" ? retryForm(task) : null,
		];
	}

	function retryForm(task: PanelTask): HTMLElement {
		const turns = fields.input(`retry-turns-${task.id}`, {
			type: "number",
			min: "1",
			step: "1",
			placeholder: String(task.budgets.turns),
			"aria-label": "Turn budget",
		});
		const spend = fields.input(`retry-usd-${task.id}`, {
			type: "number",
			min: "0.5",
			step: "0.5",
			placeholder: task.budgets.usd ? String(task.budgets.usd) : "none",
			"aria-label": "Spend budget",
		});
		const note = fields.input(`retry-note-${task.id}`, {
			placeholder: "What changed, for the next attempt",
			"aria-label": "Note",
		});
		return h(
			"form",
			{
				class: "stack card",
				onsubmit: (event: Event) => {
					event.preventDefault();
					post(
						`tasks/${encodeURIComponent(task.id)}/retry`,
						{
							...(turns.value ? { turns: Number(turns.value) } : {}),
							...(spend.value ? { usd: Number(spend.value) } : {}),
							...(note.value.trim() ? { note: note.value.trim() } : {}),
						},
						`${task.id} is back in the queue for one more attempt.`,
						() => select(undefined),
					);
				},
			},
			h("h3", {}, "Resume with the fix applied"),
			h(
				"p",
				{ class: "muted small" },
				"One more attempt, resuming the task's session and told why the last one stopped. Raise a budget, or say what you fixed. To narrow the scope, split it under Controls.",
			),
			h(
				"div",
				{ class: "split" },
				h("label", { class: "field" }, "Turns", turns),
				h("label", { class: "field" }, "Spend budget (USD)", spend),
			),
			h("label", { class: "field" }, "Note", note),
			h("div", {}, h("button", { class: "primary", type: "submit" }, "Retry the task")),
		);
	}

	function loadDiff(task: PanelTask): void {
		if (diff?.taskId === task.id && (diff.view || diff.error)) return;
		diff = { taskId: task.id };
		api.get<TaskDiffView>(`${taskPath(key, task.id)}/diff`)
			.then((view) => {
				diff = { taskId: task.id, view };
				renderDrawer();
			})
			.catch((error: Error) => {
				diff = { taskId: task.id, error: error.message };
				renderDrawer();
			});
	}

	function loadCheckpoint(task: PanelTask): void {
		api.get<{ checkpoint: CheckpointView | null }>(`${taskPath(key, task.id)}/checkpoint`)
			.then((result) => {
				checkpoint = { taskId: task.id, view: result.checkpoint };
				renderDrawer();
			})
			.catch(() => undefined);
	}

	function changesTab(task: PanelTask): Child {
		if (diff?.taskId !== task.id || (!diff.view && !diff.error)) {
			loadDiff(task);
			return h("p", { class: "loading" }, "Reading the branch…");
		}
		if (diff.error) return h("p", { class: "notice" }, diff.error);
		const view = diff.view as TaskDiffView;
		if (view.stat.length === 0) {
			return h(
				"p",
				{ class: "muted" },
				`${view.branch} has no changes against ${view.base} yet, or the branch is gone.`,
			);
		}
		return [
			h("p", { class: "mono small" }, `${view.branch} against ${view.base}`),
			view.commits.length > 0
				? h(
						"ul",
						{ class: "plain" },
						view.commits.map((commit) =>
							h(
								"li",
								{ class: "mono small" },
								`${commit.sha.slice(0, 10)}  ${commit.subject}  `,
								h("span", { class: "faint" }, ago(commit.at)),
							),
						),
					)
				: null,
			h("div", { class: "term" }, view.stat.join("\n")),
			h(
				"details",
				{},
				h("summary", {}, view.truncated ? "The patch (cut to fit)" : "The patch"),
				diffBlock(view.patch),
			),
		];
	}

	function controlsTab(task: PanelTask, taskCommands: ControlCommandView[]): Child {
		const itemId = encodeURIComponent(task.id);
		const turns = fields.input(`budget-turns-${task.id}`, {
			type: "number",
			min: "1",
			step: "1",
			placeholder: String(task.budgets.turns),
			"aria-label": "Turns",
		});
		const spend = fields.input(`budget-usd-${task.id}`, {
			type: "number",
			min: "0.5",
			step: "0.5",
			placeholder: task.budgets.usd ? String(task.budgets.usd) : "none",
			"aria-label": "Spend budget",
		});
		const budgetForm = h(
			"form",
			{
				class: "stack card",
				onsubmit: (event: Event) => {
					event.preventDefault();
					const body = {
						...(numberOrUndefined(turns.value) === undefined ? {} : { turns: Number(turns.value) }),
						...(numberOrUndefined(spend.value) === undefined ? {} : { usd: Number(spend.value) }),
					};
					post(
						`tasks/${itemId}/budget`,
						body,
						task.status === "running"
							? "Sent. The run applies it at the end of the current turn."
							: `${task.id} budgets changed.`,
						() => {
							fields.set(`budget-turns-${task.id}`, "");
							fields.set(`budget-usd-${task.id}`, "");
						},
					);
				},
			},
			h("h3", {}, task.status === "running" ? "Change the budget of this attempt" : "Edit the budget"),
			h(
				"div",
				{ class: "split" },
				h("label", { class: "field" }, "Turns", turns),
				h("label", { class: "field" }, "Spend (USD)", spend),
			),
			h("p", { class: "faint small" }, "A budget above the repository's or this machine's ceiling is refused."),
			h("div", {}, h("button", { type: "submit" }, "Save budget")),
		);
		const parts: Child[] = [];
		if (task.status === "running") {
			const message = fields.textarea(`message-${task.id}`, {
				placeholder: "Tell the agent something. It reads it at the end of its current turn.",
				rows: 3,
			});
			const note = fields.input(`cancel-note-${task.id}`, { placeholder: "Why, for the record (optional)" });
			parts.push(
				checkpoint?.taskId === task.id && checkpoint.view
					? h(
							"div",
							{ class: "stack tight" },
							h("span", { class: "eyebrow" }, "Latest checkpoint"),
							kv([
								["attempt", String(checkpoint.view.attempt)],
								["turns", String(checkpoint.view.turns)],
								["spend", usd(checkpoint.view.costUsd)],
								["time", duration(checkpoint.view.elapsedMs)],
								["written", `${clock(checkpoint.view.writtenAt)} (${ago(checkpoint.view.writtenAt)})`],
								[
									"worktree head",
									checkpoint.view.worktree
										? h("span", { class: "mono" }, checkpoint.view.worktree.slice(0, 12))
										: DASH,
								],
							]),
							h(
								"p",
								{ class: "faint small" },
								"The engine keeps the latest checkpoint only, so rewinding to an earlier turn is not possible yet.",
							),
						)
					: null,
				h(
					"form",
					{
						class: "stack card",
						onsubmit: (event: Event) => {
							event.preventDefault();
							post(
								`tasks/${itemId}/message`,
								{ text: message.value },
								"Sent. It reaches the agent at the end of its turn.",
								() => fields.set(`message-${task.id}`, ""),
							);
						},
					},
					h("h3", {}, "Send a message"),
					message,
					h("div", {}, h("button", { class: "primary", type: "submit" }, "Send")),
				),
				budgetForm,
				h(
					"div",
					{ class: "stack card" },
					h("h3", {}, "Cancel this task"),
					h(
						"p",
						{ class: "muted small" },
						"The attempt stops at the end of its turn and the task leaves the queue. Its branch and worktree are kept.",
					),
					note,
					h(
						"div",
						{},
						confirmButton("Cancel the task", "Click again to cancel", () =>
							post(
								`tasks/${itemId}/cancel`,
								note.value.trim() ? { note: note.value.trim() } : {},
								"Sent. The run cancels it at the end of the turn.",
							),
						),
					),
				),
			);
		} else if (task.status === "queued" || task.status === "parked") {
			const splitText = fields.textarea(`split-${task.id}`, {
				placeholder: "One part per line. Each part runs after the one before.",
				rows: 4,
			});
			const note = fields.input(`cancel-note-${task.id}`, { placeholder: "Why, for the record (optional)" });
			parts.push(
				h(
					"div",
					{ class: "stack tight" },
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
										post(`tasks/${itemId}/priority`, { priority }, `${task.id} priority ${priority}.`),
								},
								priority,
							),
						),
					),
				),
				task.status === "queued"
					? h(
							"div",
							{ class: "stack tight" },
							h("span", { class: "eyebrow" }, "Order"),
							h(
								"div",
								{ class: "row" },
								h(
									"button",
									{
										type: "button",
										onclick: () =>
											post(
												`tasks/${itemId}/move`,
												{ position: "top" },
												`${task.id} is next in its priority.`,
											),
									},
									"Move to the top",
								),
								h(
									"button",
									{
										type: "button",
										onclick: () =>
											post(
												`tasks/${itemId}/move`,
												{ position: "bottom" },
												`${task.id} is last in its priority.`,
											),
									},
									"Move to the bottom",
								),
								h(
									"a",
									{ class: "button quiet", href: `#/queue?repo=${encodeURIComponent(key)}` },
									"Drag on the board",
								),
							),
						)
					: null,
				budgetForm,
				h(
					"form",
					{
						class: "stack card",
						onsubmit: (event: Event) => {
							event.preventDefault();
							const lines = splitText.value
								.split("\n")
								.map((line) => line.trim())
								.filter(Boolean);
							post(
								`tasks/${itemId}/split`,
								{ parts: lines },
								`${task.id} split into ${plural(lines.length, "task")}.`,
								() => {
									fields.set(`split-${task.id}`, "");
									select(undefined);
								},
							);
						},
					},
					h("h3", {}, "Split into narrower tasks"),
					h(
						"p",
						{ class: "muted small" },
						"The task leaves the queue and each part takes its place, in order. Tasks that built on it build on the last part.",
					),
					splitText,
					h("div", {}, h("button", { type: "submit" }, "Split")),
				),
				h(
					"div",
					{ class: "stack card" },
					h("h3", {}, "Cancel"),
					note,
					h(
						"div",
						{},
						confirmButton("Cancel the task", "Click again to cancel", () =>
							post(
								`tasks/${itemId}/cancel`,
								note.value.trim() ? { note: note.value.trim() } : {},
								`${task.id} cancelled. Its branch is kept.`,
								() => select(undefined),
							),
						),
					),
				),
			);
		} else if (task.status === "verified") {
			parts.push(
				h("p", { class: "muted" }, "Verified. Nothing to control; review its pull request."),
				h(
					"div",
					{},
					confirmButton("Take off the queue", "Click again to remove", () => {
						api.delete(`${base}/tasks/${itemId}`)
							.then(() => {
								toast(`${task.id} removed. Its branch is kept.`);
								select(undefined);
								return refresh();
							})
							.catch((error: Error) => toast(error.message, "error"));
					}),
				),
			);
		}
		parts.push(
			h(
				"div",
				{ class: "stack tight" },
				h("span", { class: "eyebrow" }, "Commands sent to this task"),
				taskCommands.length === 0
					? h("p", { class: "faint small" }, "None.")
					: h(
							"ul",
							{ class: "plain" },
							taskCommands.map((command) =>
								h(
									"li",
									{ class: "small" },
									h("span", { class: "mono" }, `${clock(command.at)} ${command.action}`),
									" ",
									describeCommand(command),
									" · ",
									command.appliedAt
										? h("span", {}, `applied ${clock(command.appliedAt)}`)
										: h(
												"span",
												{ class: "faint" },
												task.status === "running"
													? "waiting for the turn to end"
													: "not applied: the task was not running",
											),
								),
							),
						),
			),
		);
		return parts;
	}

	return {
		element: root,
		get title() {
			return data?.queue.name ?? key;
		},
		load: refresh,
		onChange() {
			// The queue and its commands come on the stream; this only draws what arrived during typing.
			if (stale && !fields.focused) {
				stale = false;
				render();
			}
		},
		stream() {
			return {
				path: `${base}/stream`,
				on: {
					queue: (text) =>
						pushed(() => {
							if (text === JSON.stringify(data)) return false;
							data = JSON.parse(text) as PanelQueueDetail;
							return true;
						}),
					control: (text) =>
						pushed(() => {
							if (text === JSON.stringify({ commands })) return false;
							({ commands } = JSON.parse(text) as { commands: ControlCommandView[] });
							return true;
						}),
				},
			};
		},
		dispose() {},
	};
}

/**
 * The queue's own pause, a drain (DASH-10): the running attempt finishes and is verified, and no new task starts. A run
 * page's Pause is the one that stops the attempt at the end of its turn.
 */
function drainButton(onConfirm: () => void): HTMLButtonElement {
	const button = confirmButton("Drain", "Click again to drain", onConfirm, "");
	button.title =
		"Pause the queue after the running attempt: it finishes, and no new task starts. To stop it at the end of its current turn instead, use Pause on its run page.";
	return button;
}

function describeCommand(command: ControlCommandView): string {
	switch (command.action) {
		case "message":
			return `“${firstLine(command.text, 80)}”`;
		case "budget":
			return [command.turns ? `${command.turns} turns` : "", command.usd ? usd(command.usd) : ""]
				.filter(Boolean)
				.join(", ");
		case "cancel":
			return command.note ? `“${firstLine(command.note, 60)}”` : "";
		case "pause":
			return command.reason
				? `“${firstLine(command.reason, 60)}”, at the end of the turn`
				: "at the end of the turn";
		case "resume":
			return "go on without pausing";
	}
}
