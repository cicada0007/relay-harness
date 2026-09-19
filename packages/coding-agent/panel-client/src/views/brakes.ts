/**
 * Brakes: pause everything, stop everything, quarantine one repository, sign a provider out. Each asks twice and is
 * written to the audit log. Below them, the standing safety view an owner reads once a week.
 */

import type { PanelRepoRow, PanelSafety } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { confirmButton, h, replace } from "../dom.js";
import { ago, dateTime, firstLine } from "../format.js";
import { act, FieldSet, flag, pageHead, section, table } from "../ui.js";
import type { View, ViewContext } from "./types.js";

export function brakesView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let safety: PanelSafety | undefined;
	let repos: PanelRepoRow[] = [];

	async function refresh(): Promise<void> {
		[safety, repos] = await Promise.all([api.get<PanelSafety>("safety"), api.get<PanelRepoRow[]>("repos")]);
		render();
	}

	function render(): void {
		if (!safety) return;
		const view = safety;
		const repoSelect = fields.select(
			"quarantine-repo",
			[
				{ value: "", label: "Choose a repository" },
				...repos.filter((repo) => !repo.quarantined).map((repo) => ({ value: repo.key, label: repo.name })),
			],
			"",
		);
		const reason = fields.input("quarantine-reason", { placeholder: "Why (kept in the audit log)" });
		const providerSelect = fields.select(
			"sign-out-provider",
			[
				{ value: "", label: "Choose a provider" },
				...view.providers.map((provider) => ({
					value: provider.id,
					label: `${provider.name}${provider.via ? ` (${provider.via})` : ""}`,
				})),
			],
			"",
		);
		replace(
			root,
			pageHead(
				"Brakes",
				"Stop the loop, or part of it",
				"Each brake asks for a second click and is written to the audit log. Pause all and Stop all are also in the top bar on every page.",
			),
			h(
				"div",
				{ class: "brake-grid" },
				brakeCard(
					"Pause all",
					"Every queue stops taking tasks, and every running attempt stops at the end of its turn. Its session is kept, and it resumes on the next run.",
					confirmButton("Pause all", "Click again to pause all", () =>
						act(
							() => api.post<{ paused: number; pausing: number }>("brakes/pause-all"),
							(result) =>
								`Paused ${result.paused} queues${result.pausing > 0 ? `; ${result.pausing} running ${result.pausing === 1 ? "attempt stops" : "attempts stop"} at the end of the turn` : ""}.`,
							refresh,
						),
					),
				),
				brakeCard(
					"Stop all",
					"Every queue pauses and every queue run stops now. Attempts go back to their queues, branches are kept, and they resume on the next run.",
					confirmButton("Stop all", "Click again to stop everything", () =>
						act(
							() => api.post<{ stopped: number[] }>("brakes/stop-all"),
							(result) => `Stopped ${result.stopped.length} runs and paused every queue.`,
							refresh,
						),
					),
				),
				brakeCard(
					"Quarantine a repository",
					"Its run stops, its queue pauses, and nothing runs there, from the panel or the terminal, until someone lifts the quarantine on its queue page.",
					h("div", { class: "stack tight" }, repoSelect, reason),
					confirmButton("Quarantine", "Click again to quarantine", () => {
						const key = fields.value("quarantine-repo");
						if (!key) return;
						act(
							() => api.post("brakes/quarantine", { key, reason: fields.value("quarantine-reason") }),
							"Quarantined. Its run was stopped.",
							() => {
								fields.set("quarantine-reason", "");
								return refresh();
							},
						);
					}),
				),
				brakeCard(
					"Sign a provider out",
					"Removes this machine's sign-in or stored key for the provider and pauses the queues whose last run used it. Relay cannot revoke a key at the provider; do that in the provider's console.",
					providerSelect,
					confirmButton("Sign out", "Click again to sign out", () => {
						const provider = fields.value("sign-out-provider");
						if (!provider) return;
						act(
							() => api.post<{ paused: string[] }>("brakes/sign-out", { provider }),
							(result) =>
								`Signed out of ${provider}.${result.paused.length ? ` Paused ${result.paused.join(", ")}.` : ""}`,
							() => {
								context.refreshShell();
								return refresh();
							},
						);
					}),
				),
			),
			view.quarantined.length > 0
				? section(
						"Quarantined",
						table(
							[
								{
									label: "Repository",
									cell: (row: PanelSafety["quarantined"][number]) =>
										h("a", { href: `#/${queuePath(row.key)}` }, row.name),
								},
								{ label: "Since", class: "num", cell: (row) => dateTime(row.at) },
								{ label: "Why", cell: (row) => row.reason ?? "no reason given" },
							],
							view.quarantined,
						),
					)
				: null,
			section(
				"What is allowed, and where",
				table(
					[
						{
							label: "Repository",
							cell: (row: PanelSafety["highestAutonomy"][number]) =>
								h("a", { href: `#/repos/${row.key}` }, row.name),
						},
						{ label: "Autonomy", class: "mono", cell: (row) => row.level },
						{
							label: "Set by",
							cell: (row) => [
								row.from,
								row.setAt ? h("span", { class: "faint" }, `, ${dateTime(row.setAt)}`) : null,
							],
						},
					],
					view.highestAutonomy,
					{ empty: "No repository yet." },
				),
				h("p", { class: "faint small" }, "Merge on green is off everywhere; it cannot be turned on yet."),
			),
			section(
				"Reverted pull requests",
				view.revertsNote ? h("p", { class: "notice" }, view.revertsNote) : null,
				table(
					[
						{
							label: "Pull request",
							cell: (row: PanelSafety["reverts"][number]) =>
								h("a", { href: row.url, target: "_blank", rel: "noopener noreferrer" }, row.title),
						},
						{ label: "Repository", cell: (row) => row.queueName },
						{ label: "Reverted", class: "num", cell: (row) => dateTime(row.revertedAt) },
					],
					view.reverts,
					{ empty: "No pull request the queue opened was reverted in the last 30 days." },
				),
			),
			section(
				"Stuck or parked in the last 24 hours",
				table(
					[
						{
							label: "Task",
							cell: (row: PanelSafety["stuck"][number]) => [
								h(
									"a",
									{
										class: "title",
										href: `#/${queuePath(row.queueKey)}?task=${encodeURIComponent(row.taskId)}`,
									},
									row.title,
								),
								h("div", { class: "sub" }, `${row.queueName} · ${row.taskId}`),
							],
						},
						{ label: "What happened", cell: (row) => firstLine(row.why, 160) },
						{ label: "When", class: "num", cell: (row) => ago(row.at) },
					],
					view.stuck,
					{ empty: "Nothing got stuck or parked in the last day." },
				),
			),
			section(
				"Policy blocks",
				table(
					[
						{ label: "What", cell: (row: PanelSafety["policyBlocks"][number]) => row.what },
						{ label: "Repository", cell: (row) => row.queueName },
						{ label: "When", class: "num", cell: (row) => ago(row.at) },
					],
					view.policyBlocks,
					{ empty: "No policy refused anything in the last day." },
				),
				h(
					"p",
					{ class: "faint small" },
					flag("none", "note"),
					" Ceilings refuse budgets when a task is added, retried or edited; those refusals are in the audit log, not here.",
				),
			),
		);
	}

	return {
		element: root,
		title: "Brakes",
		load: refresh,
		onChange() {
			if (!fields.focused) void refresh();
		},
		dispose() {},
	};
}

function brakeCard(title: string, what: string, ...controls: Array<HTMLElement>): HTMLElement {
	return h(
		"article",
		{ class: "brake card stack" },
		h("h2", {}, title),
		h("p", { class: "muted small" }, what),
		...controls.map((control) => h("div", {}, control)),
	);
}
