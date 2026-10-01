/**
 * Models: providers and how each is connected (never the value), the default model, the queue's tiers and the table
 * that routes tasks between them, the price sheet, and how each model did on this machine's tasks. Changes apply to
 * sessions and tasks that start afterwards; a task already routed keeps its model.
 */

import type {
	PanelModelsView,
	PanelProvider,
	PanelRouterRun,
	PanelRouterTier,
	PanelRouterView,
} from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { h, replace } from "../dom.js";
import { DASH, dateTime, share, shortModel, usd, usdFor } from "../format.js";
import { act, FieldSet, flag, pageHead, pricesNote, section, table, tile } from "../ui.js";
import type { View, ViewContext } from "./types.js";

export function modelsView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelModelsView | undefined;
	let router: PanelRouterView | undefined;
	let routerError: string | undefined;

	async function refresh(): Promise<void> {
		const [models, routed] = await Promise.all([
			api.get<PanelModelsView>("models"),
			api.get<PanelRouterView>("router").then(
				(view) => ({ view }),
				(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
			),
		]);
		data = models;
		router = "view" in routed ? routed.view : undefined;
		routerError = "error" in routed ? routed.error : undefined;
		render();
	}

	function render(): void {
		if (!data) return;
		const models = data;
		// A model this machine's credential cannot run is listed below with why, never offered as a tier or the default.
		const choices = models.models
			.filter((model) => model.available)
			.map((model) => ({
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
			routerSections(router, routerError),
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
						{ label: "Spend", class: "num", cell: (row) => usdFor(row.model, row.costUsd) },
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
								h("div", { class: model.available ? "title" : "title faint" }, model.name),
								h("div", { class: "sub" }, `${model.provider}/${model.id}`),
								...(model.unavailableReason
									? [h("div", { class: "sub faint" }, `Unavailable: ${model.unavailableReason}`)]
									: []),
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

/* ────────────────────────────────────────────────────────────────────────────
   THE ROUTER (PRO-04): tiers best first, and spend by role
   ──────────────────────────────────────────────────────────────────────────── */

const TIER_WORDS: Record<PanelRouterTier["tier"], string> = { decider: "Decider", strong: "Strong", fast: "Fast" };

const SOURCE_WORDS: Record<PanelRouterTier["source"], string> = {
	set: "set by you",
	chosen: "chosen by Relay",
	default: "the default model",
};

function routerSections(router: PanelRouterView | undefined, error: string | undefined): HTMLElement {
	if (!router) {
		return section(
			"Tiers, best first",
			h("p", { class: "notice" }, `The router could not be read: ${error ?? DASH}`),
		);
	}
	return h("div", { class: "stack" }, tiersSection(router), roleSpendSection(router));
}

/** The suitability table as this machine has it: each tier's model, where it came from, and its list best first. */
function tiersSection(router: PanelRouterView): HTMLElement {
	return section(
		"Tiers, best first",
		h(
			"p",
			{ class: "muted small" },
			"Each tier takes the first model on its list that this machine can run and no provider has refused lately. A tier you set keeps your model.",
		),
		router.included
			? null
			: h(
					"p",
					{ class: "notice" },
					"This machine's plan does not include the router, so every tier is the default model and the Decider is not consulted. Routing is part of Pro and Team: relay upgrade.",
				),
		router.problem ? h("p", { class: "notice" }, router.problem) : null,
		table(
			[
				{ label: "Tier", cell: (tier: PanelRouterTier) => TIER_WORDS[tier.tier] },
				{ label: "Uses", class: "mono", cell: (tier) => tier.model ?? DASH },
				{ label: "How", cell: (tier) => SOURCE_WORDS[tier.source] },
				{
					label: "Best first",
					class: "mono",
					cell: (tier) =>
						tier.candidates.length === 0
							? DASH
							: h(
									"span",
									{},
									tier.candidates.map((candidate, index) => [
										index > 0 ? ", then " : "",
										candidate === tier.model ? h("strong", {}, `${candidate} (in use)`) : candidate,
									]),
								),
				},
			],
			router.tiers,
		),
	);
}

/** Spend by role over 30 days and per run, from the reports' own events, and the same tokens at frontier list prices. */
function roleSpendSection(router: PanelRouterView): HTMLElement {
	const { spend, frontier } = router;
	const frontierName = frontier ? frontier.name : "the frontier model";
	const frontierHead = frontier ? `At ${frontier.name} list prices` : "At frontier list prices";
	return section(
		"Spend by role",
		h(
			"p",
			{ class: "muted small" },
			"The last 30 days (UTC), split from the same records the run reports add up, so the parts add up to the Overview's spend.",
		),
		h(
			"div",
			{ class: "tiles" },
			tile(
				"Decider",
				usd(spend.deciderUsd),
				spend.planningUsd > 0
					? `routing, consults and reviews, and ${usd(spend.planningUsd)} of planning before runs`
					: "routing, consults and reviews",
			),
			tile("Workers", usd(spend.workerUsd), "the strong and fast tiers' attempts"),
			spend.unattributedUsd > 0
				? tile(
						"Not attributed",
						usd(spend.unattributedUsd),
						"runs logged only as a total, before attempts carried their own cost",
					)
				: null,
			tile("Total", usd(spend.totalUsd), "the Overview's 30-day spend"),
		),
		h("p", { class: "small" }, comparisonText(spend.totalUsd, spend.comparedUsd, spend.frontierUsd, router)),
		table(
			[
				{
					label: "Run",
					cell: (run: PanelRouterRun) =>
						h(
							"a",
							{ class: "title", href: `#/${queuePath(run.queueKey)}/runs/${encodeURIComponent(run.runId)}` },
							dateTime(run.startedAt),
						),
				},
				{ label: "Repository", cell: (run) => run.queueName },
				{ label: "Decider", class: "num", cell: (run) => (run.unattributedUsd > 0 ? DASH : usd(run.deciderUsd)) },
				{ label: "Workers", class: "num", cell: (run) => (run.unattributedUsd > 0 ? DASH : usd(run.workerUsd)) },
				{ label: "Spend", class: "num", cell: (run) => usd(run.totalUsd) },
				{ label: frontierHead, class: "num", cell: (run) => runComparison(run) },
			],
			router.runs,
			{ empty: "No run has spent anything on this machine yet." },
		),
		h(
			"p",
			{ class: "faint small" },
			`A dash is a number the run's log does not hold: a run logged only as a total has no split, and calls from before token counts were recorded are not compared. ${frontier ? `${frontierName} is ${frontier.model}, the first model on the Decider's list that the catalogue prices: $${frontier.perMillion.input} in, $${frontier.perMillion.output} out, $${frontier.perMillion.cacheRead} cache read and $${frontier.perMillion.cacheWrite} cache write per million tokens, as of ${frontier.pricesAsOf}.` : ""}`,
		),
	);
}

/** What the range's comparison says, or why there is none. Never a saving: list prices, same token counts. */
function comparisonText(totalUsd: number, comparedUsd: number, frontierUsd: number, router: PanelRouterView): string {
	if (!router.frontier)
		return "No model on the Decider's list has a price in this build's catalogue, so there is no comparison.";
	if (totalUsd <= 0) return "Nothing was spent in the last 30 days.";
	if (comparedUsd <= 0) {
		return `${DASH} None of this spend recorded its tokens, so it cannot be priced at ${router.frontier.name}'s list prices. Calls record them from this version on.`;
	}
	const part = comparedUsd < totalUsd ? `Of this spend, ${usd(comparedUsd)} recorded its tokens. ` : "";
	const difference = frontierUsd - comparedUsd;
	const direction = difference >= 0 ? `${usd(difference)} more` : `${usd(-difference)} less`;
	return `${part}The same tokens at ${router.frontier.name}'s list prices would cost ${usd(frontierUsd)}, ${direction} than ${usd(comparedUsd)}. A comparison at list prices, not a measured saving: a frontier model would have taken other turns.`;
}

function runComparison(run: PanelRouterRun): string {
	if (run.comparedUsd <= 0) return DASH;
	if (run.comparedUsd < run.totalUsd) return `${usd(run.frontierUsd)} for ${usd(run.comparedUsd)} of it`;
	return usd(run.frontierUsd);
}

function perMillion(value: number): string {
	return Number.isFinite(value) && value > 0 ? `$${value.toFixed(value < 1 ? 3 : 2)}` : DASH;
}
