/**
 * One run: its timeline, read from the run's own log and followed live, and its report. Events are described in words;
 * nothing here shows raw JSON or a model's thinking.
 */

import type { PanelEvent, PanelRunDetail } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { type Child, h, replace, statusChip } from "../dom.js";
import { clock, DASH, dateTime, duration, firstLine, shortModel, usd } from "../format.js";
import type { View } from "./types.js";

const MAJOR = new Set([
	"run.started",
	"run.finished",
	"task.verified",
	"task.parked",
	"attempt.finished",
	"review.final",
]);

export function runView(key: string, runId: string): View {
	const root = h("div", { class: "content" });
	const timeline = h("ol", { class: "timeline" });
	const reportBox = h("div", { class: "report card" });
	let detail: PanelRunDetail | undefined;
	let tab: "timeline" | "report" = "timeline";
	let taskFilter = "";
	const events: PanelEvent[] = [];
	const path = `${queuePath(key)}/runs/${encodeURIComponent(runId)}`;

	async function refresh(): Promise<void> {
		const next = await api.get<PanelRunDetail>(`${path}?from=${events.length}`);
		events.push(...next.events);
		detail = next;
		render();
	}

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
					run.finishedAt ? statusChip("verified", run.stopReason ?? "finished") : statusChip("running", "running"),
					h("span", { class: "pill" }, `${usd(run.costUsd)} spent`),
					h("span", { class: "pill" }, run.finishedAt ? duration(run.finishedAt - run.startedAt) : "live"),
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
			),
			tab === "timeline" ? h("div", { class: "card" }, timeline) : reportBox,
		);
		if (tab === "timeline") renderTimeline();
		else renderReport();
	}

	function setTab(next: "timeline" | "report"): void {
		tab = next;
		render();
	}

	function renderTimeline(): void {
		const shown = taskFilter ? events.filter((event) => !event.taskId || event.taskId === taskFilter) : events;
		replace(
			timeline,
			groupProgress(shown).map((entry) =>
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
			void refresh();
		},
		dispose() {},
	};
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
		case "attempt.finished":
			return `Attempt ${num(event.attempt) ?? 1} ended: ${text(event.outcome)}, ${num(event.turns) ?? 0} turns, ${usd(num(event.costUsd))}`;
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
		default:
			return event.type.replaceAll(".", " ");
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
