/**
 * Schedules (PRO-01, DASHBOARD §5): what runs later or on a timetable on this machine. `relay schedule` entries and
 * heartbeats with their prompts, and the repositories that run unattended, each with its fires. The prompts are shown
 * because this page is the machine's own; relayevals.com gets the numbers and a label only.
 */

import type {
	PanelScheduledJob,
	PanelScheduleFire,
	PanelSchedules,
	PanelUnattendedRuns,
} from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { h, replace, statusChip } from "../dom.js";
import { ago, DASH, dateTime, duration, firstLine, until } from "../format.js";
import { commandBlock, flag, pageHead, section, table, tile } from "../ui.js";
import type { View } from "./types.js";

export function schedulesView(): View {
	const root = h("div", { class: "content" });
	let schedules: PanelSchedules | undefined;

	async function refresh(): Promise<void> {
		schedules = await api.get<PanelSchedules>("schedules");
		render();
	}

	function render(): void {
		if (!schedules) return;
		const jobs = [...schedules.jobs].sort(byNext);
		const active = jobs.filter((job) => job.status === "active");
		const next = active
			.map((job) => job.nextRunAt)
			.filter((at): at is number => at !== undefined)
			.sort((left, right) => left - right)[0];
		const live = schedules.unattended.filter((row) => row.live);
		replace(
			root,
			pageHead(
				"Schedules",
				"What runs later",
				"Prompts scheduled with relay schedule, heartbeats, and repositories that run unattended. With sync on, relayevals.com sees each one's times, counts and label, never its prompt.",
			),
			h(
				"div",
				{ class: "tiles" },
				tile("Active", String(active.length), `${jobs.length - active.length} paused, done or cancelled`),
				tile(
					"Next fire",
					next === undefined ? DASH : until(next),
					next === undefined ? "nothing is due" : dateTime(next),
				),
				tile("Unattended runs", String(live.length), live.length ? "working a repository now" : "none running"),
			),
			listingNote(schedules),
			section(
				"Scheduled prompts and heartbeats",
				table(
					[
						{ label: "Schedule", cell: (job: PanelScheduledJob) => name(job) },
						{ label: "When", class: "mono small", cell: (job) => job.expression },
						{ label: "Status", cell: (job) => jobStatus(job) },
						{
							label: "Next",
							class: "num",
							cell: (job) =>
								job.nextRunAt === undefined ? DASH : `${dateTime(job.nextRunAt)} (${until(job.nextRunAt)})`,
						},
						{ label: "Last", class: "num", cell: (job) => ago(job.lastRunAt) },
						{ label: "Runs", class: "num", cell: (job) => String(job.runCount) },
						{ label: "Fires", cell: (job) => fireHistory(job.fires, "Session", job.lastError) },
					],
					jobs,
					{ empty: "Nothing is scheduled on this machine." },
				),
				h(
					"p",
					{ class: "faint small" },
					"Name one with a label, which is what relayevals.com shows in place of its prompt:",
				),
				commandBlock('relay schedule add <agent> "0 9 * * 1-5" --label "Morning check" -- <message>'),
				commandBlock("relay schedule edit <job-id> --label <text>"),
			),
			section(
				"Unattended queue runs",
				table(
					[
						{
							label: "Repository",
							cell: (row: PanelUnattendedRuns) =>
								h("a", { class: "title", href: `#/${queuePath(row.queueKey)}` }, row.queueName),
						},
						{
							label: "Status",
							cell: (row) =>
								row.live ? statusChip("running", "running") : statusChip("verified", "not running"),
						},
						{
							label: "Ends",
							class: "num",
							cell: (row) =>
								row.live
									? row.endsAt === undefined
										? "when the backlog is done"
										: `${dateTime(row.endsAt)} (${until(row.endsAt)})`
									: DASH,
						},
						{ label: "Last", class: "num", cell: (row) => ago(row.lastRunAt) },
						{ label: "Runs", class: "num", cell: (row) => String(row.runCount) },
						{ label: "Fires", cell: (row) => fireHistory(row.fires, "Run") },
					],
					schedules.unattended,
					{ empty: "No repository has run unattended in the last 30 days." },
				),
			),
		);
	}

	return {
		element: root,
		title: "Schedules",
		load: refresh,
		onChange() {
			void refresh();
		},
		dispose() {},
	};
}

function listingNote(schedules: PanelSchedules): HTMLElement | null {
	if (schedules.listed === "no_daemon") {
		return h(
			"p",
			{ class: "notice" },
			"No agent daemon is running, so no scheduled prompt can fire until one starts. Unattended queue runs do not need it.",
		);
	}
	if (schedules.listed === "partial") {
		return h("p", { class: "notice" }, "A daemon did not answer, so this list may be missing its schedules.");
	}
	return null;
}

/** The label its person gave it, else a dash that says so; the prompt under it, since it is this machine's own. */
function name(job: PanelScheduledJob): HTMLElement {
	return h(
		"div",
		{},
		job.label
			? h("div", { class: "title" }, job.label)
			: h("div", {}, "— ", h("span", { class: "faint small" }, "no label")),
		h("div", { class: "sub" }, `${job.kind === "heartbeat" ? "heartbeat · " : ""}${firstLine(job.prompt)}`),
		h("div", { class: "mono small faint", title: job.id }, job.id.slice(0, 8)),
	);
}

function jobStatus(job: PanelScheduledJob): HTMLElement {
	switch (job.status) {
		case "active":
			return statusChip("running", "active");
		case "paused":
			return statusChip("paused", "paused");
		case "completed":
			return statusChip("verified", "done");
		default:
			return statusChip("removed", "cancelled");
	}
}

/** Each fire as numbers: when, what came of it, how long, and the session or run it started. Newest first. */
function fireHistory(fires: readonly PanelScheduleFire[], what: string, lastError?: string): HTMLElement {
	if (fires.length === 0) return h("span", { class: "faint small" }, "none yet");
	const newest = [...fires].reverse();
	const trouble = newest.find((fire) => fire.outcome === "failed" || fire.outcome === "interrupted");
	return h(
		"details",
		{},
		h(
			"summary",
			{},
			`${fires.length} ${fires.length === 1 ? "fire" : "fires"}`,
			trouble ? " · " : "",
			trouble ? flag("warn", `${trouble.outcome} ${ago(trouble.at)}`) : null,
		),
		lastError ? h("p", { class: "small" }, `Last error: ${lastError}`) : null,
		table(
			[
				{ label: "When", class: "num", cell: (fire: PanelScheduleFire) => dateTime(fire.at) },
				{ label: "Outcome", cell: (fire) => fire.outcome },
				{
					label: "Took",
					class: "num",
					cell: (fire) => (fire.durationMs === undefined ? DASH : duration(fire.durationMs)),
				},
				{ label: what, class: "mono small", cell: (fire) => fire.runId ?? DASH },
			],
			newest,
		),
	);
}

/** What fires next first, then what is paused, then what is done, most recent first. */
function byNext(left: PanelScheduledJob, right: PanelScheduledJob): number {
	const rank = (job: PanelScheduledJob) => (job.status === "active" ? 0 : job.status === "paused" ? 1 : 2);
	const difference = rank(left) - rank(right);
	if (difference !== 0) return difference;
	if (rank(left) === 0) {
		return (left.nextRunAt ?? Number.POSITIVE_INFINITY) - (right.nextRunAt ?? Number.POSITIVE_INFINITY);
	}
	return (right.lastRunAt ?? 0) - (left.lastRunAt ?? 0);
}
