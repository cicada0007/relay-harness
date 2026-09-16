/**
 * Learning: what refine has written for this machine, what each refinement expected, snapshots to go back to, and the
 * switch that stops refine writing. Every entry is an expectation: no run records an observed outcome yet, so nothing
 * here says a refinement helped.
 */

import type { PanelLearning, PanelLearningEntry } from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { confirmButton, h, replace } from "../dom.js";
import { ago, DASH, dateTime, firstLine, plural } from "../format.js";
import { act, FieldSet, flag, pageHead, section, table } from "../ui.js";
import type { View } from "./types.js";

export function learningView(): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelLearning | undefined;
	let kind = "";

	async function refresh(): Promise<void> {
		data = await api.get<PanelLearning>("learning");
		render();
	}

	const post = (path: string, body: unknown, done: string) =>
		act(
			() => api.post<PanelLearning>(`learning/${path}`, body),
			done,
			(next) => {
				if (next && typeof next === "object") data = next as PanelLearning;
				render();
			},
		);

	function render(): void {
		if (!data) return;
		const learning = data;
		const kinds = [...new Set(learning.entries.map((entry) => entry.kind))];
		const entries = learning.entries.filter((entry) => !kind || entry.kind === kind);
		const label = fields.input("snapshot-label", { placeholder: "A label for the snapshot (optional)" });
		const writes = learning.queueLearning.reduce((sum, row) => sum + row.writes, 0);
		replace(
			root,
			pageHead(
				"Learning",
				learning.enabled ? "Refine is writing" : "Refine is paused",
				"What the harness has written about how to work, and whether it helped. It helps only when the measurement says so, and there is no measurement yet.",
				learning.enabled
					? confirmButton(
							"Pause learning",
							"Click again to pause",
							() => post("pause", {}, "Paused. Sessions still read what refine wrote; it writes nothing new."),
							"",
						)
					: h(
							"button",
							{
								type: "button",
								class: "primary",
								onclick: () => post("resume", {}, "Refine writes again from the next session."),
							},
							"Resume learning",
						),
			),
			h(
				"div",
				{ class: "tiles" },
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Did it help"),
					h("span", { class: "unmeasured" }, "Not yet measurable"),
					h("span", { class: "note" }, learning.ablation.note),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Entries"),
					h("span", { class: "value" }, String(learning.entries.length)),
					h("span", { class: "note" }, kinds.join(", ") || "none yet"),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Written by queue runs · 30 days"),
					h("span", { class: "value" }, String(writes)),
					h("span", { class: "note" }, "refinements in task sessions; activity, not improvement"),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Snapshots"),
					h("span", { class: "value" }, String(learning.snapshots.length)),
					h(
						"span",
						{ class: "note" },
						learning.snapshots[0] ? `latest ${ago(learning.snapshots[0].createdAt)}` : "none yet",
					),
				),
			),
			section(
				"What it has learned",
				h(
					"div",
					{ class: "chips" },
					["", ...kinds].map((value) =>
						h(
							"button",
							{
								type: "button",
								class: `chip${kind === value ? " active" : ""}`,
								"aria-pressed": kind === value ? "true" : "false",
								onclick: () => {
									kind = value;
									render();
								},
							},
							value || "All",
						),
					),
				),
				table(
					[
						{
							label: "Entry",
							cell: (entry: PanelLearningEntry) =>
								h(
									"details",
									{},
									h(
										"summary",
										{},
										h("span", { class: "title" }, entry.title || entry.id),
										" ",
										h("span", { class: "pill" }, entry.kind),
									),
									h("pre", { class: "term" }, entry.content),
								),
						},
						{ label: "Scope", class: "mono small", cell: (entry) => entry.scope ?? "global" },
						{ label: "Written by", class: "small", cell: (entry) => provenance(entry) },
						{
							label: "Changed",
							class: "num",
							cell: (entry) => (entry.updatedAt ? ago(Date.parse(entry.updatedAt)) : DASH),
						},
						{
							label: "",
							cell: (entry) =>
								confirmButton("Forget", "Click again to forget", () =>
									post(
										"forget",
										{ kind: entry.kind, id: entry.id },
										`Forgot ${entry.title || entry.id}. A snapshot was taken first.`,
									),
								),
						},
					],
					entries,
					{ empty: "Refine has written nothing yet." },
				),
				h("p", { class: "faint small mono" }, learning.statePath),
			),
			section(
				"What each refinement expected",
				h(
					"p",
					{ class: "muted small" },
					"Newest first. Each says what it expected to change; none records what did.",
				),
				table(
					[
						{
							label: "Refinement",
							cell: (row: PanelLearning["history"][number]) => [
								h("div", { class: "title" }, firstLine(row.summary, 120) || row.id),
								h("div", { class: "sub" }, row.id),
							],
						},
						{
							label: "Expected",
							cell: (row) => [flag("off", "expected"), " ", firstLine(row.expectedOutcome, 160) || DASH],
						},
						{
							label: "Edits",
							class: "num",
							cell: (row) => (row.rollbackOf ? `rolled back ${row.rollbackOf}` : plural(row.edits, "edit")),
						},
						{ label: "Scope", class: "mono small", cell: (row) => row.scope ?? "global" },
					],
					learning.history,
					{ empty: "No refinement recorded yet." },
				),
			),
			section(
				"Snapshots",
				h(
					"p",
					{ class: "muted small" },
					"A snapshot keeps what refine has written so far. Restoring one takes a snapshot of the current state first, so it can be undone.",
				),
				h(
					"div",
					{ class: "row grow" },
					label,
					h(
						"button",
						{
							type: "button",
							class: "primary",
							onclick: () => {
								post("snapshot", { label: fields.value("snapshot-label") }, "Snapshot taken.");
								fields.set("snapshot-label", "");
							},
						},
						"Take a snapshot",
					),
				),
				table(
					[
						{
							label: "Snapshot",
							cell: (snapshot: PanelLearning["snapshots"][number]) => [
								h("div", { class: "title" }, snapshot.label ?? snapshot.id),
								h("div", { class: "sub" }, snapshot.id),
							],
						},
						{ label: "Taken", class: "num", cell: (snapshot) => dateTime(snapshot.createdAt) },
						{ label: "Entries", class: "num", cell: (snapshot) => String(snapshot.entries) },
						{
							label: "",
							cell: (snapshot) =>
								confirmButton(
									"Restore",
									"Click again to restore",
									() => post("restore", { id: snapshot.id }, "Restored. Sessions that start now read it."),
									"",
								),
						},
					],
					learning.snapshots,
					{ empty: "No snapshot yet." },
				),
			),
			section(
				"By repository",
				table(
					[
						{ label: "Repository", cell: (row: PanelLearning["queueLearning"][number]) => row.name },
						{ label: "Refinements in 30 days", class: "num", cell: (row) => String(row.writes) },
					],
					learning.queueLearning,
					{ empty: "No repository yet." },
				),
			),
		);
	}

	return {
		element: root,
		title: "Learning",
		load: refresh,
		onChange() {},
		dispose() {},
	};
}

function provenance(entry: PanelLearningEntry): string {
	const source = entry.source ?? "";
	if (!source) return "not recorded";
	if (/refine|auto/iu.test(source)) return `refine (${source})`;
	return source;
}
