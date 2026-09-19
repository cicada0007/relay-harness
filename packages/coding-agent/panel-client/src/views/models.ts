/**
 * Models: providers and how each is connected (never the value), the default model, the queue's tiers and the table
 * that routes tasks between them, the price sheet, and how each model did on this machine's tasks. Changes apply to
 * sessions and tasks that start afterwards; a task already routed keeps its model.
 */

import type { PanelModelsView, PanelProvider } from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { h, replace } from "../dom.js";
import { DASH, share, shortModel, usd } from "../format.js";
import { act, FieldSet, flag, pageHead, pricesNote, section, table } from "../ui.js";
import type { View, ViewContext } from "./types.js";

export function modelsView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelModelsView | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelModelsView>("models");
		render();
	}

	function render(): void {
		if (!data) return;
		const models = data;
		const choices = models.models.map((model) => ({
			value: `${model.provider}/${model.id}`,
			label: `${model.name} · ${model.provider}/${model.id}`,
		}));
		const tierSelect = (tier: "decider" | "strong" | "fast") =>
			fields.select(
				`tier-${tier}`,
				[{ value: "", label: `automatic: ${models.tierCandidates[tier]}` }, ...choices],
				models.tiersFrom === "settings" ? (models.tiers[tier] ?? "") : "",
			);
		const defaultSelect = fields.select(
			"default",
			[{ value: "", label: "not set" }, ...choices],
			models.defaultModel ?? "",
		);
		defaultSelect.onchange = () => {
			const model = defaultSelect.value;
			if (!model) return;
			act(
				() => api.post("setup/model", { model }),
				`New sessions start on ${model}.`,
				() => {
					context.refreshShell();
					return refresh();
				},
			);
		};
		replace(
			root,
			pageHead(
				"Models",
				"Providers, tiers and prices",
				"Relay never meters model use. Spend is what each provider's price sheet says a run used.",
			),
			section(
				"Providers",
				table(
					[
						{
							label: "Provider",
							cell: (provider: PanelProvider) => [
								h("div", { class: "title" }, provider.name),
								provider.notice ? h("div", { class: "sub" }, provider.notice) : null,
							],
						},
						{
							label: "State",
							cell: (provider) => (provider.connected ? flag("on", "connected") : flag("off", "not connected")),
						},
						{ label: "How", class: "mono", cell: (provider) => provider.via ?? DASH },
						{
							label: "",
							cell: (provider) =>
								provider.connected
									? h("a", { class: "button quiet", href: "#/brakes" }, "Sign out…")
									: h("a", { class: "button", href: "#/setup" }, "Connect"),
						},
					],
					[
						...models.providers.filter((provider) => provider.connected),
						...models.providers.filter((provider) => provider.recommended && !provider.connected),
					],
				),
				h(
					"p",
					{ class: "faint small" },
					"Keys and sign-ins stay in their files. This page only says they are there.",
				),
			),
			h(
				"div",
				{ class: "split" },
				section(
					"Default model",
					h(
						"p",
						{ class: "muted small" },
						models.autoPlanner
							? "New sessions plan on the Decider tier. This model is used when no Decider can run, and by the queue when a tier has no model this machine can run."
							: "What a new session uses, and what an unset tier falls back to.",
					),
					h("label", { class: "field" }, "Default", defaultSelect),
					models.enabledModels
						? h("p", { class: "faint small" }, `Model cycling is limited to: ${models.enabledModels.join(", ")}`)
						: null,
				),
				section(
					"Model team",
					h(
						"p",
						{ class: "muted small" },
						"Top models plan and decide; lighter models do the work. The Decider plans your sessions and the queue's runs. Child agents and queue tasks run on the strong tier, or the fast tier for small, mechanical work. A model a provider refuses is set aside and the next one takes over.",
					),
					h("label", { class: "field" }, "Decider", tierSelect("decider")),
					h("label", { class: "field" }, "Strong", tierSelect("strong")),
					h("label", { class: "field" }, "Fast", tierSelect("fast")),
					h(
						"div",
						{ class: "row" },
						h(
							"button",
							{
								type: "button",
								class: "primary",
								onclick: () =>
									act(
										() =>
											api.post("models/tiers", {
												decider: fields.value("tier-decider"),
												strong: fields.value("tier-strong"),
												fast: fields.value("tier-fast"),
											}),
										"Saved. Tasks routed from now on use these tiers.",
										refresh,
									),
							},
							"Save tiers",
						),
						h(
							"span",
							{ class: "faint small" },
							`The Decider may spend ${share(models.deciderShare)} of a run's spend cap.`,
						),
					),
				),
			),
			models.priceWarnings.length > 0
				? h(
						"div",
						{ class: "stack tight" },
						models.priceWarnings.map((warning) => h("p", { class: "notice" }, warning)),
					)
				: null,
			h(
				"div",
				{ class: "tiles" },
				(["decider", "strong", "fast"] as const).map((tier) =>
					h(
						"div",
						{ class: "tile" },
						h("span", { class: "eyebrow" }, tier),
						h("span", { class: "value small-value" }, shortModel(models.tiers[tier])),
						h("span", { class: "note mono" }, models.tiers[tier] ?? DASH),
						h(
							"span",
							{ class: "note" },
							models.tiersAuto.includes(tier)
								? "chosen automatically"
								: models.tiersFrom === "settings"
									? "set"
									: "default model",
						),
					),
				),
			),
			section(
				"How tasks are routed",
				h(
					"p",
					{ class: "muted small" },
					"The first row that matches a task's profile picks its tier. The panel never routes on its own.",
				),
				table(
					[
						{ label: "Row", class: "mono", cell: (row: PanelModelsView["suitability"][number]) => row.row },
						{ label: "Tier", class: "mono", cell: (row) => row.tier },
						{ label: "When", cell: (row) => row.when },
					],
					models.suitability,
				),
			),
			section(
				"How each model did here",
				table(
					[
						{ label: "Model", class: "mono", cell: (row: PanelModelsView["scoreboard"][number]) => row.model },
						{ label: "Tasks", class: "num", cell: (row) => String(row.tasks) },
						{ label: "Verified", class: "num", cell: (row) => String(row.verified) },
						{ label: "Resolved rate", class: "num", cell: (row) => share(row.resolvedRate) },
						{ label: "Cost per resolved", class: "num", cell: (row) => usd(row.costPerResolvedUsd) },
						{
							label: "Median turns",
							class: "num",
							cell: (row) => (row.medianTurns === undefined ? DASH : String(row.medianTurns)),
						},
						{ label: "Spend", class: "num", cell: (row) => usd(row.costUsd) },
					],
					models.scoreboard,
					{ empty: "No routed task has finished on this machine yet." },
				),
				h(
					"p",
					{ class: "faint small" },
					"Resolved rate is verified over verified and parked. Each task counts under the model it was routed to.",
				),
			),
			section(
				"Price sheet",
				table(
					[
						{
							label: "Model",
							cell: (model: PanelModelsView["models"][number]) => [
								h("div", { class: "title" }, model.name),
								h("div", { class: "sub" }, `${model.provider}/${model.id}`),
							],
						},
						{ label: "Input", class: "num", cell: (model) => perMillion(model.costPerMillion.input) },
						{ label: "Output", class: "num", cell: (model) => perMillion(model.costPerMillion.output) },
						{ label: "Cache read", class: "num", cell: (model) => perMillion(model.cacheRead) },
						{ label: "Cache write", class: "num", cell: (model) => perMillion(model.cacheWrite) },
						{ label: "Context", class: "num", cell: (model) => `${Math.round(model.contextWindow / 1000)}k` },
					],
					models.models,
					{ empty: "No model can run on this machine yet. Sign in to a model provider." },
				),
				h(
					"p",
					{ class: "faint small" },
					`US dollars per million tokens, from the model registry this build of Relay ships. ${pricesNote()}`,
				),
			),
		);
	}

	return {
		element: root,
		title: "Models",
		load: refresh,
		onChange() {},
		dispose() {},
	};
}

function perMillion(value: number): string {
	return Number.isFinite(value) && value > 0 ? `$${value.toFixed(value < 1 ? 3 : 2)}` : DASH;
}
