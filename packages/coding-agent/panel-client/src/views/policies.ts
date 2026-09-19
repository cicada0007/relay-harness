/**
 * Budgets and policies: the organization's ceilings (kept on this machine), each repository's under them, and each
 * task's budgets under those. A lower layer can never exceed the one above; every field shows the layers side by side.
 * Autonomy levels the engine does not enforce yet are shown and refused, never offered. Every autonomy control has its
 * counter-indicator beside it (DASHBOARD §2 principle 5): the share of tasks parked rather than verified.
 */

import type { CeilingView, PanelPolicies } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { h, replace } from "../dom.js";
import { DASH, dateTime, usd } from "../format.js";
import {
	act,
	FieldSet,
	flag,
	meter,
	numberOrUndefined,
	pageHead,
	parkedRateText,
	pricesNote,
	section,
	table,
} from "../ui.js";
import type { View } from "./types.js";

export function policiesView(): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelPolicies | undefined;
	let editingRepo: string | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelPolicies>("policies");
		render();
	}

	function autonomySelect(
		name: string,
		levels: PanelPolicies["autonomyLevels"],
		selected: string | undefined,
		inherit: string,
	): HTMLSelectElement {
		return fields.select(
			name,
			[
				{ value: "", label: inherit },
				...levels.map((level) => ({
					value: level.level,
					label: level.enforced ? level.level : `${level.level} (not enforced yet)`,
					disabled: !level.enforced,
				})),
			],
			selected ?? "",
		);
	}

	function render(): void {
		if (!data) return;
		const policies = data;
		const org = policies.org;
		const input = (name: string, value: number | undefined, attributes: Record<string, string> = {}) => {
			const element = fields.input(name, {
				type: "number",
				min: "0",
				step: "any",
				placeholder: "no ceiling",
				...attributes,
			});
			if (!fields.focused && element.dataset.saved !== String(value ?? "")) {
				element.value = value === undefined ? "" : String(value);
				element.dataset.saved = String(value ?? "");
			}
			return element;
		};
		const orgForm = h(
			"form",
			{
				class: "card stack",
				onsubmit: (event: Event) => {
					event.preventDefault();
					act(
						() =>
							api.put("policies/org", {
								maxTurnsPerTask: numberOrUndefined(fields.value("org-turns")),
								maxUsdPerTask: numberOrUndefined(fields.value("org-usd-task")),
								maxUsdPerDay: numberOrUndefined(fields.value("org-usd-day")),
								maxUsdPerMonth: numberOrUndefined(fields.value("org-usd-month")),
								retentionDays: numberOrUndefined(fields.value("org-retention")),
								autonomy: fields.value("org-autonomy") || undefined,
							}),
						"Saved. New tasks, retries and runs follow these ceilings.",
						refresh,
					);
				},
			},
			h(
				"div",
				{ class: "row between" },
				h("h2", {}, "Organization"),
				h("span", { class: "faint small" }, org.updatedAt ? `changed ${dateTime(org.updatedAt)}` : "never set"),
			),
			h(
				"p",
				{ class: "muted small" },
				"The top layer. It is kept on this machine until a hosted control plane holds it. Empty means no ceiling.",
			),
			h(
				"div",
				{ class: "grid-fields" },
				h(
					"label",
					{ class: "field" },
					"Turns per task",
					input("org-turns", org.maxTurnsPerTask, { step: "1", min: "1" }),
				),
				h("label", { class: "field" }, "Spend per task (USD)", input("org-usd-task", org.maxUsdPerTask)),
				h("label", { class: "field" }, "Spend per day (USD)", input("org-usd-day", org.maxUsdPerDay)),
				h("label", { class: "field" }, "Spend per month (USD)", input("org-usd-month", org.maxUsdPerMonth)),
				h(
					"label",
					{ class: "field" },
					"Highest autonomy",
					autonomySelect("org-autonomy", policies.autonomyLevels, org.autonomy, "deliver (the default)"),
					h("span", { class: "hint" }, `Across every repository: ${parkedRateText(policies.parkedRate)}.`),
				),
				h(
					"label",
					{ class: "field" },
					"Keep history (days)",
					input("org-retention", org.retentionDays, { step: "1", min: "1", placeholder: "forever" }),
				),
			),
			h(
				"div",
				{ class: "row" },
				h("button", { type: "submit", class: "primary" }, "Save ceilings"),
				h("span", { class: "faint small mono" }, policies.path),
			),
		);
		replace(
			root,
			pageHead(
				"Budgets & Policies",
				"Ceilings, layered",
				"The organization, then each repository, then each task. A budget above a ceiling is refused, and a run stops starting tasks once a daily or monthly ceiling is reached.",
			),
			h(
				"div",
				{ class: "tiles" },
				spendTile("Today", policies.spend.todayUsd, org.maxUsdPerDay),
				spendTile("This month", policies.spend.monthUsd, org.maxUsdPerMonth),
			),
			h("p", { class: "faint small" }, pricesNote()),
			orgForm,
			section(
				"Repositories",
				table(
					[
						{
							label: "Repository",
							cell: (repo: PanelPolicies["repos"][number]) => [
								h("a", { class: "title", href: `#/${queuePath(repo.key)}` }, repo.name),
								repo.quarantined ? h("div", { class: "sub" }, "quarantined") : null,
							],
						},
						{ label: "Turns per task", cell: (repo) => layers(repo.effective.turns, String) },
						{ label: "Spend per task", cell: (repo) => layers(repo.effective.usdPerTask, usd) },
						{ label: "Spend per day", cell: (repo) => layers(repo.effective.usdPerDay, usd) },
						{
							label: "Autonomy",
							cell: (repo) =>
								h(
									"span",
									{ class: "mono" },
									`${repo.effective.autonomy.value}`,
									h("span", { class: "faint" }, ` · ${repo.effective.autonomy.from}`),
									h("div", { class: "hint" }, parkedRateText(repo.parkedRate)),
								),
						},
						{
							label: "",
							cell: (repo) =>
								h(
									"button",
									{
										type: "button",
										class: editingRepo === repo.key ? "primary" : "",
										onclick: () => {
											editingRepo = editingRepo === repo.key ? undefined : repo.key;
											render();
										},
									},
									editingRepo === repo.key ? "Close" : "Edit",
								),
						},
					],
					policies.repos,
					{ empty: "No repository yet." },
				),
				editingRepo ? repoForm(policies, editingRepo, input) : null,
				h(
					"p",
					{ class: "faint small" },
					"Each cell shows the ceiling that applies, then the organization's and the repository's. A task's own budget is set when it is added, retried or edited, and cannot exceed these.",
				),
			),
			section(
				"Autonomy levels",
				table(
					[
						{
							label: "Level",
							class: "mono",
							cell: (level: PanelPolicies["autonomyLevels"][number]) => level.level,
						},
						{ label: "What it may do", cell: (level) => level.does },
						{
							label: "",
							cell: (level) =>
								level.enforced
									? flag("on", "enforced")
									: flag("none", level.level === "merge" ? "not built" : "not enforced yet"),
						},
					],
					policies.autonomyLevels,
				),
				h(
					"div",
					{ class: "card stack" },
					h(
						"div",
						{ class: "row between" },
						h("h3", {}, "Merge on green"),
						h(
							"label",
							{ class: "switch" },
							h("input", { type: "checkbox", disabled: true, "aria-label": "Merge on green" }),
							h("span", {}, "off everywhere"),
						),
					),
					h(
						"p",
						{ class: "muted small" },
						"Merging its own pull request when checks pass is off at every ceiling and cannot be turned on yet. When it ships it will need an owner, a named repository and a scope policy, and the revert rate will sit beside this switch.",
					),
					h(
						"p",
						{ class: "small" },
						"Revert rate: ",
						h("a", { href: "#/" }, "see the Overview"),
						" (Relay's merged pull requests reverted within 14 days).",
					),
				),
			),
			section(
				"Scope",
				h(
					"p",
					{ class: "muted small" },
					"Files a task may change, from each repository's blueprint; a change outside them fails the attempt. The queue pushes task branches without force. A session's own shell commands (force-push, dependency changes, migrations, destructive commands) are not checked yet.",
				),
				table(
					[
						{
							label: "Repository",
							cell: (row: PanelPolicies["scope"][number]) => [
								h("a", { href: `#/repos/${row.key}` }, row.name),
								// D-64: a refused blueprint stops the queue, and a passed-over field may be a scope the team meant.
								row.error ? h("div", { class: "sub" }, `Refused: ${row.error}`) : null,
								row.warning ? h("div", { class: "sub" }, row.warning) : null,
							],
						},
						{
							label: "May change",
							class: "mono small",
							cell: (row) => (row.error ? "not read" : row.allow.join("  ") || DASH),
						},
						{
							label: "Never",
							class: "mono small",
							cell: (row) => (row.error ? "not read" : row.deny.join("  ") || DASH),
						},
					],
					policies.scope,
					{ empty: "No blueprint yet." },
				),
			),
		);
	}

	function repoForm(
		policies: PanelPolicies,
		key: string,
		input: (name: string, value: number | undefined, attributes?: Record<string, string>) => HTMLInputElement,
	): HTMLElement {
		const repo = policies.repos.find((candidate) => candidate.key === key);
		if (!repo) return h("div");
		const prefix = `repo-${key}`;
		return h(
			"form",
			{
				class: "card stack",
				onsubmit: (event: Event) => {
					event.preventDefault();
					act(
						() =>
							api.put(`${queuePath(key)}/policy`, {
								maxTurnsPerTask: numberOrUndefined(fields.value(`${prefix}-turns`)),
								maxUsdPerTask: numberOrUndefined(fields.value(`${prefix}-usd-task`)),
								maxUsdPerDay: numberOrUndefined(fields.value(`${prefix}-usd-day`)),
								autonomy: fields.value(`${prefix}-autonomy`) || undefined,
							}),
						`Saved the ceilings for ${repo.name}.`,
						() => {
							editingRepo = undefined;
							return refresh();
						},
					);
				},
			},
			h("h3", {}, `Ceilings for ${repo.name}`),
			h(
				"div",
				{ class: "grid-fields" },
				h(
					"label",
					{ class: "field" },
					`Turns per task${policies.org.maxTurnsPerTask ? ` (≤ ${policies.org.maxTurnsPerTask})` : ""}`,
					input(`${prefix}-turns`, repo.policy.maxTurnsPerTask, { step: "1", min: "1" }),
				),
				h(
					"label",
					{ class: "field" },
					`Spend per task${policies.org.maxUsdPerTask ? ` (≤ ${usd(policies.org.maxUsdPerTask)})` : ""}`,
					input(`${prefix}-usd-task`, repo.policy.maxUsdPerTask),
				),
				h(
					"label",
					{ class: "field" },
					`Spend per day${policies.org.maxUsdPerDay ? ` (≤ ${usd(policies.org.maxUsdPerDay)})` : ""}`,
					input(`${prefix}-usd-day`, repo.policy.maxUsdPerDay),
				),
				h(
					"label",
					{ class: "field" },
					"Autonomy",
					autonomySelect(
						`${prefix}-autonomy`,
						policies.autonomyLevels,
						repo.policy.autonomy,
						"the organization's",
					),
					h("span", { class: "hint" }, `${repo.name}: ${parkedRateText(repo.parkedRate)}.`),
				),
			),
			h(
				"div",
				{ class: "row" },
				h("button", { type: "submit", class: "primary" }, "Save"),
				h("span", { class: "faint small" }, "A value above the organization's ceiling is refused."),
			),
		);
	}

	return {
		element: root,
		title: "Budgets & Policies",
		load: refresh,
		onChange() {
			if (!fields.focused && !editingRepo) void refresh();
		},
		dispose() {},
	};
}

function spendTile(label: string, spent: number, ceiling: number | undefined): HTMLElement {
	return h(
		"div",
		{ class: "tile" },
		h("span", { class: "eyebrow" }, `Spend ${label.toLowerCase()}`),
		h("span", { class: "value" }, usd(spent)),
		h(
			"span",
			{ class: "note" },
			ceiling === undefined ? "no ceiling" : `of ${usd(ceiling)}; the run stops starting tasks there`,
		),
		ceiling === undefined ? null : meter(spent, ceiling, `${label}: ${usd(spent)} of ${usd(ceiling)}`),
	);
}

function layers(view: CeilingView<number>, format: (value: number) => string): HTMLElement {
	return h(
		"div",
		{ class: "layers" },
		h("span", { class: "num" }, view.effective === undefined ? "none" : format(view.effective)),
		h(
			"span",
			{ class: "faint mono small" },
			`org ${view.org === undefined ? DASH : format(view.org)} · repo ${view.repo === undefined ? DASH : format(view.repo)}`,
		),
	);
}
