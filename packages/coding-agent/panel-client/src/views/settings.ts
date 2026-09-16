/**
 * Settings: the Relay account, retention and pruning, integrations, notifications, and the benchmark folder the
 * Experiments page reads.
 */

import type { PanelSettingsView } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { confirmButton, h, replace } from "../dom.js";
import { bytes, DASH, dateTime } from "../format.js";
import { act, FieldSet, flag, kv, pageHead, section, table } from "../ui.js";
import type { View, ViewContext } from "./types.js";

export function settingsView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelSettingsView | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelSettingsView>("settings");
		render();
	}

	function render(): void {
		if (!data) return;
		const settings = data;
		const bench = fields.input("bench", { class: "mono-input", placeholder: "/absolute/path/to/bench/results" });
		if (!fields.focused && bench.dataset.saved !== (settings.benchDir ?? "")) {
			bench.value = settings.benchDir ?? "";
			bench.dataset.saved = settings.benchDir ?? "";
		}
		replace(
			root,
			pageHead(
				"Settings",
				"This machine",
				h("span", { class: "mono small" }, settings.agentDir),
				h("a", { class: "button", href: "#/setup" }, "Get started"),
			),
			h(
				"div",
				{ class: "split" },
				section(
					"Relay account",
					settings.relay.signedIn
						? [
								kv([
									["account", h("span", { class: "mono" }, settings.relay.githubLogin ?? "signed in")],
									["server", h("span", { class: "mono" }, settings.relay.server)],
									["since", dateTime(settings.relay.since ? Date.parse(settings.relay.since) : undefined)],
								]),
								h(
									"p",
									{ class: "muted small" },
									"Checks can run in fresh sandboxes. Session counts and spend go to your account; code, file names and prompts never do.",
								),
								h(
									"div",
									{},
									confirmButton("Sign out of Relay", "Click again to sign out", () =>
										act(
											() => api.post("relay/sign-out"),
											"Signed out. Checks run on this machine from the next run.",
											() => {
												context.refreshShell();
												return refresh();
											},
										),
									),
								),
							]
						: [
								h(
									"p",
									{ class: "muted" },
									"Not signed in. Relay works fully without it; checks then run on this machine.",
								),
								h("div", {}, h("a", { class: "button primary", href: "#/setup" }, "Sign in from Get started")),
							],
				),
				section(
					"Learning",
					h(
						"p",
						{ class: "muted small" },
						settings.autoRefine
							? "Refine writes what sessions learn."
							: "Refine is paused: sessions read what it wrote, and it writes nothing new.",
					),
					h(
						"div",
						{},
						h(
							"a",
							{ class: "button", href: "#/learning" },
							settings.autoRefine ? "Open Learning" : "Resume on Learning",
						),
					),
				),
			),
			section(
				"Retention",
				h(
					"p",
					{ class: "muted" },
					settings.retentionDays === undefined
						? "Run history is kept forever. "
						: `Finished runs, their reports, and the sessions of finished tasks are removed after ${settings.retentionDays} days, when a queue run starts. `,
					h(
						"a",
						{ href: "#/policies" },
						settings.retentionDays === undefined ? "Set a retention period" : "Change it",
					),
					".",
				),
				settings.retentionDays === undefined
					? null
					: table(
							[
								{ label: "Repository", cell: (row: PanelSettingsView["prunable"][number]) => row.name },
								{
									label: "Older than the period",
									cell: (row) => `${row.runs} runs · ${row.reports} reports · ${row.sessions} sessions`,
								},
								{ label: "Size", class: "num", cell: (row) => bytes(row.bytes) },
								{
									label: "",
									cell: (row) =>
										confirmButton("Prune now", "Click again to delete", () =>
											act(() => api.post(`${queuePath(row.key)}/prune`), `Pruned ${row.name}.`, refresh),
										),
								},
							],
							settings.prunable,
							{ empty: "Nothing is older than the retention period." },
						),
				h(
					"p",
					{ class: "faint small" },
					"Pruning never touches a queue while a run works it, the newest run, or a task that is still waiting or parked.",
				),
			),
			section(
				"Integrations",
				table(
					[
						{ label: "Integration", cell: (row: PanelSettingsView["integrations"][number]) => row.name },
						{
							label: "",
							cell: (row) => (row.state === "connected" ? flag("on", "connected") : flag("off", "not set up")),
						},
						{ label: "", class: "small", cell: (row) => row.detail },
					],
					settings.integrations,
				),
			),
			section(
				"Notifications",
				table(
					[
						{ label: "Notification", cell: (row: PanelSettingsView["notifications"][number]) => row.name },
						{ label: "", cell: (row) => (row.available ? flag("on", "on") : flag("none", "not built")) },
						{ label: "", class: "small", cell: (row) => row.detail },
					],
					settings.notifications,
				),
			),
			section(
				"Benchmark folder",
				h(
					"p",
					{ class: "muted small" },
					"Where benchmark studies write their results.jsonl, for the Experiments page. Leave it empty to show none.",
				),
				h(
					"div",
					{ class: "row grow" },
					bench,
					h(
						"button",
						{
							type: "button",
							class: "primary",
							onclick: () =>
								act(() => api.put("settings/bench", { benchDir: fields.value("bench") }), "Saved.", refresh),
						},
						"Save",
					),
				),
				h("p", { class: "faint small" }, settings.benchDir ? `Now: ${settings.benchDir}` : `Now: ${DASH}`),
			),
		);
	}

	return {
		element: root,
		title: "Settings",
		load: refresh,
		onChange() {},
		dispose() {},
	};
}
