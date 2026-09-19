/**
 * One run: its timeline, read from the run's own log and followed live, and its report. Events are described in words;
 * nothing here shows raw JSON or a model's thinking.
 *
 * The page reads the log once, then its own stream pushes the records appended since (DASH-03): it never asks for the
 * log again. The timeline draws its latest lines only, a page of them at a time, so a day-long run of 15,000 records
 * opens, and takes each new record, as fast as a short one (DASHBOARD §11).
 */

import type {
	PanelBudget,
	PanelEvent,
	PanelQueueDetail,
	PanelRunDetail,
	PanelRunTail,
} from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { type Child, confirmButton, h, replace, statusChip } from "../dom.js";
import { clock, DASH, dateTime, duration, firstLine, plural, shortModel, usd } from "../format.js";
import { ATTACHED_RUN_LIVE, act, BUDGET_WORDS, boundLabel, FieldSet, meter, pricesNote, table } from "../ui.js";
import type { View } from "./types.js";

type RunTab = "timeline" | "tasks" | "report";

/** How many timeline lines are drawn at first, and how many more each "earlier" asks for (DASHBOARD §11). */
export const TIMELINE_PAGE = 200;

const MAJOR = new Set([
	"run.started",
	"run.finished",
	"task.verified",
	"task.parked",
	"attempt.finished",
	"review.final",
]);

/** A run page opens on its timeline, or on the tab a link names (`?tab=report` from the Overview's "Needs you"). */
export function runView(key: string, runId: string, openOn?: string): View {
	const root = h("div", { class: "content" });
	const timeline = h("ol", { class: "timeline" });
	const reportBox = h("div", { class: "report card" });
	const tasksBox = h("div", { class: "stack" });
	const fields = new FieldSet();
	const search = fields.input("search", {
		type: "search",
		placeholder: "Search this run",
		"aria-label": "Search this run",
	});
	search.addEventListener("input", () => renderTimeline());
	let detail: PanelRunDetail | undefined;
	let queue: PanelQueueDetail | undefined;
	let tab: RunTab = openOn === "tasks" || openOn === "report" ? openOn : "timeline";
	let taskFilter = "";
	/** How many of the latest timeline lines are drawn: drawing is what a long run's page costs, not reading. */
	let drawn = TIMELINE_PAGE;
	const events: PanelEvent[] = [];
	const path = `${queuePath(key)}/runs/${encodeURIComponent(runId)}`;

	/** Asks for the records after the ones this page has: on opening, and after a control changed the run. */
	async function refresh(): Promise<void> {
		const from = events.length;
		apply({ ...(await api.get<PanelRunDetail>(`${path}?from=${from}`)), from });
	}

	/** Adds what the server sent: an answer to `refresh`, or a message of the run's stream. */
	function apply(tail: PanelRunTail): void {
		if (tail.from > events.length) {
			// Records this page never got: read them rather than leave a gap.
			void refresh();
			return;
		}
		// A log read again from the start comes whole, from 0; anything else starts where this page stopped.
		events.length = tail.from;
		events.push(...tail.events);
		detail = { ...tail, events: [], reportHtml: tail.reportHtml ?? detail?.reportHtml };
		// Typing in the search box keeps its focus: only the timeline is drawn again.
		if (fields.focused && tab === "timeline") renderTimeline();
		else render();
	}

	/** The queue's tasks, for the Tasks tab: their titles, states and budgets. */
	async function loadQueue(): Promise<void> {
		queue = await api.get<PanelQueueDetail>(queuePath(key)).catch(() => queue);
		if (tab === "tasks") renderTasks();
	}

	const live = () => detail?.state === "running";

	function render(): void {
		if (!detail) return;
		const { run } = detail;
		const tasks = run.taskIds;
		replace(
			root,
			h(
				"div",
				{ class: "page-head" },
				h(
					"div",
					{},
					h("p", { class: "eyebrow" }, h("a", { href: `#/${queuePath(key)}` }, detail.queueName), " · run"),
					h("h1", {}, dateTime(run.startedAt)),
					h(
						"p",
						{ class: "lede mono", style: "font-size: 13px" },
						[
							run.id,
							run.tiers?.strong
								? `decider ${shortModel(run.tiers.decider)}, strong ${shortModel(run.tiers.strong)}, fast ${shortModel(run.tiers.fast)}`
								: shortModel(run.model),
							run.sandboxChecks === false ? "checks on this machine" : "checks in sandboxes when signed in",
						].join(" · "),
					),
				),
				h(
					"div",
					{ class: "row" },
					run.finishedAt
						? statusChip("verified", (run.stopReason ?? "finished").replaceAll("_", " "))
						: live()
							? statusChip("running", "running")
							: statusChip("paused", "stopped without finishing"),
					h("span", { class: "pill", title: pricesNote() }, `${usd(run.costUsd)} spent`),
					run.bound
						? h(
								"span",
								{ class: "pill", title: "Attempts in this run that a budget stopped" },
								`budget that bound: ${boundLabel(run.bound)}`,
							)
						: null,
					h("span", { class: "pill" }, run.finishedAt ? duration(run.finishedAt - run.startedAt) : "live"),
					// D-64: a run this panel started on Free stops when the panel closes.
					live() && detail.attached
						? h("span", { class: "pill", title: ATTACHED_RUN_LIVE }, "attached to the panel")
						: null,
					live()
						? confirmButton("Stop the run", "Click again to stop", () =>
								act(
									() => api.post(`${queuePath(key)}/stop`),
									"Stopping. Running attempts go back to the queue.",
									refresh,
								),
							)
						: null,
				),
			),
			h(
				"div",
				{ class: "row", role: "tablist" },
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: tab === "timeline" ? "primary" : "",
						"aria-selected": String(tab === "timeline"),
						onclick: () => setTab("timeline"),
					},
					"Timeline",
				),
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: tab === "tasks" ? "primary" : "",
						"aria-selected": String(tab === "tasks"),
						onclick: () => setTab("tasks"),
					},
					`Tasks · ${tasks.length}`,
				),
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: tab === "report" ? "primary" : "",
						"aria-selected": String(tab === "report"),
						disabled: !detail.reportHtml,
						title: detail.reportHtml ? "" : "The report is written when the run ends",
						onclick: () => setTab("report"),
					},
					"Report",
				),
				tab === "timeline" && tasks.length > 1
					? h(
							"select",
							{
								"aria-label": "Show one task",
								style: "width: auto",
								onchange: (event: Event) => {
									taskFilter = (event.target as HTMLSelectElement).value;
									renderTimeline();
								},
							},
							h("option", { value: "" }, "All tasks"),
							tasks.map((task) => h("option", { value: task, selected: task === taskFilter }, task)),
						)
					: null,
				tab === "timeline" ? search : null,
			),
			tab === "timeline" ? h("div", { class: "card" }, timeline) : tab === "tasks" ? tasksBox : reportBox,
		);
		if (tab === "timeline") renderTimeline();
		else if (tab === "tasks") renderTasks();
		else renderReport();
	}

	function renderTasks(): void {
		if (!detail) return;
		const byId = new Map((queue?.tasks ?? []).map((task) => [task.id, task]));
		const rows = detail.run.taskIds.map((id) => ({ id, task: byId.get(id), usage: usageOf(events, id) }));
		replace(
			tasksBox,
			table(
				[
					{
						label: "Task",
						cell: (row: (typeof rows)[number]) => [
							h(
								"div",
								{ class: "row" },
								row.task
									? statusChip(
											row.task.stopped ? "paused" : row.task.status,
											row.task.stopped ? "stopped" : row.task.status,
										)
									: null,
								h(
									"a",
									{ class: "title", href: `#/${queuePath(key)}?task=${encodeURIComponent(row.id)}` },
									row.task?.title ?? row.id,
								),
							),
							h(
								"div",
								{ class: "sub" },
								[
									row.id,
									row.task?.route ? `${row.task.route.tier} · ${shortModel(row.task.route.model)}` : undefined,
								]
									.filter(Boolean)
									.join(" · "),
							),
						],
					},
					{
						label: "Turns",
						cell: (row) =>
							budgetCell(
								`${row.usage.turns ?? 0} of ${row.task?.budgets.turns ?? DASH}`,
								row.usage.turns,
								row.task?.budgets.turns,
							),
					},
					{
						label: "Spend",
						cell: (row) =>
							row.task?.budgets.usd
								? budgetCell(
										`${usd(row.usage.costUsd)} of ${usd(row.task.budgets.usd)}`,
										row.usage.costUsd,
										row.task.budgets.usd,
									)
								: h("span", { class: "num" }, usd(row.usage.costUsd)),
					},
					{
						label: "In this run",
						class: "small",
						cell: (row) =>
							[
								row.usage.attempts ? plural(row.usage.attempts, "attempt") : undefined,
								row.usage.handoffs ? plural(row.usage.handoffs, "fresh session") : undefined,
								row.usage.consults ? plural(row.usage.consults, "consult") : undefined,
								row.usage.controls ? plural(row.usage.controls, "command") : undefined,
								row.usage.outcome ? `ended ${row.usage.outcome.replaceAll("_", " ")}` : undefined,
								...row.usage.bound.map(
									(bound) => `${BUDGET_WORDS[bound.budget]} budget bound attempt ${bound.attempt}`,
								),
							]
								.filter(Boolean)
								.join(" · ") || DASH,
					},
					{
						label: "Judge",
						cell: (row) =>
							row.usage.review
								? h("span", { class: "small" }, firstLine(row.usage.review, 120))
								: h("span", { class: "faint small" }, "not reviewed"),
					},
					{
						label: "",
						cell: (row) =>
							row.task?.status === "running" && live()
								? h(
										"a",
										{ class: "button", href: `#/${queuePath(key)}?task=${encodeURIComponent(row.id)}` },
										"Controls",
									)
								: null,
					},
				],
				rows,
				{ empty: "No task has started in this run yet." },
			),
			h(
				"p",
				{ class: "faint small" },
				`The judge is the Decider's review of a verified task. A running task's controls (message, budget, cancel) are in its queue drawer. ${pricesNote()}`,
			),
		);
	}

	function setTab(next: RunTab): void {
		tab = next;
		render();
		if (next === "tasks") void loadQueue();
	}

	function renderTimeline(): void {
		const needle = search.value.trim().toLowerCase();
		const shown = (
			taskFilter ? events.filter((event) => !event.taskId || event.taskId === taskFilter) : events
		).filter((event) => !needle || `${event.taskId ?? ""} ${describe(event)}`.toLowerCase().includes(needle));
		const entries = groupProgress(shown);
		const hidden = Math.max(0, entries.length - drawn);
		replace(
			timeline,
			hidden > 0
				? h(
						"li",
						{ class: "event" },
						h(
							"button",
							{
								type: "button",
								class: "quiet",
								onclick: () => {
									drawn += TIMELINE_PAGE;
									renderTimeline();
								},
							},
							`Show ${plural(Math.min(hidden, TIMELINE_PAGE), "earlier line")} (${hidden} not shown)`,
						),
					)
				: null,
			entries
				.slice(hidden)
				.map((entry) =>
					h(
						"li",
						{ class: `event ${MAJOR.has(entry.event.type) ? "major" : ""}` },
						h("time", { datetime: entry.event.ts }, clock(entry.event.ts)),
						h("span", { class: "dot", "aria-hidden": "true" }),
						h(
							"div",
							{ class: "what" },
							entry.event.taskId ? h("span", { class: "task" }, entry.event.taskId) : null,
							entry.turns ? describeTurns(entry.turns) : describe(entry.event),
							entry.turns ? null : details(entry.event),
						),
					),
				),
		);
	}

	function renderReport(): void {
		if (!detail?.reportHtml) {
			replace(reportBox, h("p", { class: "faint" }, "The report is written when the run ends."));
			return;
		}
		// The server renders the report with raw HTML escaped and only safe links kept.
		reportBox.innerHTML = detail.reportHtml;
	}

	return {
		element: root,
		get title() {
			return detail ? `${detail.queueName} · run` : runId;
		},
		load: refresh,
		onChange() {
			// The records come on the stream; only the Tasks tab reads the queue again.
			if (tab === "tasks") void loadQueue();
		},
		stream() {
			return {
				path: `${path}/stream?from=${events.length}`,
				on: { records: (data) => apply(JSON.parse(data) as PanelRunTail) },
			};
		},
		dispose() {},
	};
}

interface TaskUsage {
	turns?: number;
	costUsd?: number;
	/** The attempts a budget stopped, and which budget (AttemptRecord.budget). */
	bound: Array<{ attempt: number; budget: PanelBudget }>;
	attempts: number;
	handoffs: number;
	consults: number;
	controls: number;
	outcome?: string;
	review?: string;
}

/** What one task used and met in this run, from its events. */
function usageOf(events: readonly PanelEvent[], taskId: string): TaskUsage {
	const usage: TaskUsage = { bound: [], attempts: 0, handoffs: 0, consults: 0, controls: 0 };
	for (const event of events) {
		if (event.taskId !== taskId) continue;
		if (event.type === "attempt.progress") {
			usage.turns = num(event.turn) ?? usage.turns;
			usage.costUsd = num(event.costUsd) ?? usage.costUsd;
		} else if (event.type === "attempt.started") {
			usage.attempts++;
		} else if (event.type === "attempt.handoff") {
			usage.handoffs++;
		} else if (event.type === "consult.request") {
			usage.consults++;
		} else if (event.type === "control.applied") {
			usage.controls++;
		} else if (event.type === "attempt.finished") {
			usage.outcome = text(event.outcome);
			const budget = budgetOf(event);
			if (budget) usage.bound.push({ attempt: num(event.attempt) ?? 1, budget });
		} else if (event.type === "review.final") {
			usage.review = text(event.summary) || (event.skipped ? "review skipped" : "reviewed");
		}
	}
	return usage;
}

/** The budget an `attempt.finished` record says stopped the attempt, when it names one. */
function budgetOf(event: PanelEvent): PanelBudget | undefined {
	return event.budget === "turns" || event.budget === "spend" || event.budget === "time" ? event.budget : undefined;
}

function budgetCell(label: string, used: number | undefined, limit: number | undefined): HTMLElement {
	return h("div", { class: "meter-cell" }, h("span", { class: "num small" }, label), meter(used, limit, label));
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function describe(event: PanelEvent): string {
	switch (event.type) {
		case "run.started": {
			const tiers =
				event.tiers && typeof event.tiers === "object" ? (event.tiers as Record<string, unknown>) : undefined;
			const routed = tiers && text(tiers.strong) && text(tiers.strong) !== text(tiers.fast);
			return routed
				? `Run started, routing between ${shortModel(text(tiers.strong))} and ${shortModel(text(tiers.fast))} with ${shortModel(text(tiers.decider))} deciding, base ${text(event.base) || DASH}`
				: `Run started on ${shortModel(text(event.model)) || "the default model"}, base ${text(event.base) || DASH}`;
		}
		case "run.finished":
			return `Run finished: ${num(event.verified) ?? 0} verified, ${num(event.parked) ?? 0} parked, ${num(event.retried) ?? 0} retried, ${usd(num(event.costUsd))} (${text(event.stopReason) || "done"})`;
		case "route.assigned":
			return `Routed to the ${text(event.tier)} tier, ${shortModel(text(event.model))}${text(event.row) ? ` (${text(event.row)})` : ""}`;
		case "attempt.started":
			return `Attempt ${num(event.attempt) ?? 1} started on ${text(event.branch)}`;
		case "attempt.progress":
			return `Turn ${num(event.turn) ?? DASH} · ${usd(num(event.costUsd))} · ${num(event.toolCalls) ?? 0} tool calls${event.changed ? " · worktree changed" : ""}`;
		case "attempt.finished": {
			const budget = budgetOf(event);
			return `Attempt ${num(event.attempt) ?? 1} ended: ${text(event.outcome)}, ${num(event.turns) ?? 0} turns, ${usd(num(event.costUsd))}${budget ? `; its ${BUDGET_WORDS[budget]} budget bound` : ""}`;
		}
		case "attempt.stuck":
			return `Looked stuck (${text(event.signal)}): ${firstLine(text(event.detail))}`;
		case "attempt.viability":
			return event.viable
				? "Its model said the task can still be finished"
				: `Its model said the task cannot be finished: ${firstLine(text(event.reason))}`;
		case "attempt.handoff":
			return "Started a fresh session";
		case "consult.request":
			return `Consulted the Decider: ${text(event.reason).replaceAll("_", " ")}${event.skipped ? " (not asked: budget)" : ""}`;
		case "consult.direction":
			return `The Decider says ${text(event.direction).replaceAll("_", " ") || "nothing"}${text(event.instructions) ? `: ${firstLine(text(event.instructions))}` : ""}`;
		case "check.sandbox":
			return `Checks ran in a sandbox for ${num(event.minutes) ?? 0} min`;
		case "check.fallback":
			return `Checks ran on this machine: ${firstLine(text(event.reason))}`;
		case "check.tests": {
			const tests = num(event.tests) ?? 0;
			const failed = num(event.failed) ?? 0;
			const skipped = num(event.skipped) ?? 0;
			return `${text(event.command)}: ${tests - failed - skipped} passed, ${failed} failed, ${skipped} skipped`;
		}
		case "check.artifact":
			return `Kept ${text(event.kind)} ${text(event.path)}`;
		case "fix.tried": {
			// REPO-06: the failing setup command the task was chosen to fix, and how it went on the task's branch. Since
			// REPO-12 it is one of the task's gates, so a verified task has passed it; older runs tried it once more after.
			const command = text(event.command);
			const branch = text(event.branch);
			if (text(event.outcome) === "passed") {
				return `${command} passes on ${branch}; it becomes a gate once that branch is merged`;
			}
			return text(event.outcome) === "not tried"
				? `Could not try ${command} on ${branch}: ${firstLine(text(event.detail))}`
				: `${command} still fails on ${branch} (${firstLine(text(event.detail))}), so it is still not a gate`;
		}
		case "quota.tick":
			return `Sandbox minutes: ${num(event.taskMinutes) ?? 0} of ${num(event.taskLimit) ?? DASH} for the task, ${num(event.dayMinutes) ?? 0} of ${num(event.dayLimit) ?? DASH} today`;
		case "review.final":
			return `${event.taskId ? "Task" : "Run"} reviewed by the Decider${text(event.summary) ? `: ${firstLine(text(event.summary), 160)}` : ""}`;
		case "task.verified":
			return "Verified";
		case "task.parked":
			return `Parked: ${firstLine(text(event.reason))}`;
		case "task.retry":
			return `Not verified (${text(event.outcome)}); one more attempt`;
		case "task.requeued":
			return `Back in the queue: ${firstLine(text(event.reason))}`;
		case "task.interrupted":
			return "Interrupted; back in the queue";
		case "task.cancelled":
			return `Cancelled by a person${text(event.note) ? `: ${firstLine(text(event.note))}` : ""}`;
		case "control.applied":
			return describeControl(event);
		case "policy.block":
			return `A policy refused an action${text(event.command) ? `: ${firstLine(text(event.command))}` : ""}`;
		default:
			return event.type.replaceAll(".", " ");
	}
}

function describeControl(event: PanelEvent): string {
	switch (text(event.action)) {
		case "message":
			return "Received a person's message";
		case "budget": {
			const parts = [
				num(event.turns) ? `${num(event.turns)} turns` : "",
				num(event.usd) ? usd(num(event.usd)) : "",
			].filter(Boolean);
			return `A person changed the budget${parts.length ? ` to ${parts.join(" and ")}` : ""}`;
		}
		case "cancel":
			return "A person cancelled the task; stopping at the end of the turn";
		default:
			return "Applied a person's command";
	}
}

function details(event: PanelEvent): Child {
	const lines: Child[] = [];
	if (event.type === "attempt.finished" && Array.isArray(event.gates)) {
		lines.push(
			h(
				"div",
				{ class: "term" },
				(event.gates as Array<Record<string, unknown>>).map((gate) => {
					const ok = gate.exitCode === 0 && gate.timedOut !== true;
					return h(
						"div",
						{},
						h("span", { class: ok ? "pass" : "block" }, ok ? "✓ " : "✗ "),
						`${text(gate.command)}  `,
						h("span", { class: "dim" }, duration(num(gate.durationMs))),
					);
				}),
			),
		);
		if (text(event.detail)) lines.push(h("div", { class: "term log" }, text(event.detail)));
	}
	if (event.type === "review.final") {
		if (text(event.summary)) lines.push(h("p", {}, text(event.summary)));
		if (Array.isArray(event.needsYou) && event.needsYou.length > 0) {
			lines.push(
				h("span", { class: "eyebrow" }, "Needs you"),
				h(
					"ul",
					{},
					(event.needsYou as unknown[]).map((item) => h("li", {}, text(item))),
				),
			);
		}
		if (Array.isArray(event.changes) && event.changes.length > 0) {
			lines.push(
				h("span", { class: "eyebrow" }, "Changes"),
				h(
					"ul",
					{},
					(event.changes as Array<Record<string, unknown>>).map((change) =>
						h(
							"li",
							{},
							h("code", {}, text(change.path)),
							` ${change.major ? "major" : "minor"}: ${text(change.reason)}`,
						),
					),
				),
			);
		}
	}
	if (event.type === "consult.direction" && text(event.instructions).length > 80) {
		lines.push(h("p", { style: "white-space: pre-wrap" }, text(event.instructions)));
	}
	if (event.type === "task.parked" && text(event.reason).includes("\n")) {
		lines.push(h("div", { class: "term log" }, text(event.reason)));
	}
	if (lines.length === 0) return null;
	return h("details", {}, h("summary", {}, "details"), h("div", { class: "detail stack" }, lines));
}

interface TimelineEntry {
	event: PanelEvent;
	/** A run of consecutive turn updates from one task, shown as one line. */
	turns?: PanelEvent[];
}

export function groupProgress(events: readonly PanelEvent[]): TimelineEntry[] {
	const entries: TimelineEntry[] = [];
	for (const event of events) {
		const last = entries.at(-1);
		if (event.type === "attempt.progress" && last?.turns && last.event.taskId === event.taskId) {
			last.turns.push(event);
			continue;
		}
		entries.push(event.type === "attempt.progress" ? { event, turns: [event] } : { event });
	}
	return entries;
}

function describeTurns(turns: PanelEvent[]): string {
	const first = turns[0];
	const last = turns.at(-1);
	if (!first || !last) return "";
	const tools = turns.reduce((total, turn) => total + (num(turn.toolCalls) ?? 0), 0);
	const changed = turns.some((turn) => turn.changed === true);
	const span =
		turns.length === 1
			? `Turn ${num(first.turn) ?? DASH}`
			: `Turns ${num(first.turn) ?? DASH}–${num(last.turn) ?? DASH}`;
	return `${span} · ${usd(num(last.costUsd))} so far · ${tools} tool calls${changed ? " · worktree changed" : ""}`;
}
