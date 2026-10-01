/**
 * The Models page (D-56): providers and how each is connected, the default model, the queue's tiers and the table that
 * routes tasks between them (D-46), the price sheet, and how each model has done on this machine's tasks.
 *
 * The brief said "no routing"; the engine routes each task once, before its first attempt (D-46), so this page shows
 * that routing and changes it for future tasks only.
 */

import { DEFAULT_DECIDER_SHARE, DEFAULT_SUITABILITY, type SuitabilityRow, type Task } from "@relay/supervisor";
import { catalogUnavailableReason } from "../core/model-registry.js";
import { describeCandidates, ModelHealth } from "../core/model-team.js";
import { loadRouting } from "../core/queue/router.js";
import type { PanelModelsView } from "./api-types.js";
import { listProviders, type SetupServices } from "./setup.js";

/** What this page reads and writes with. Exported since PRO-02: a `models.tiers` command sets the tiers the same way. */
export type ModelsServices = Omit<SetupServices, "state">;

export async function readModels(
	services: ModelsServices,
	tasks: readonly Task[],
	agentDir?: string,
): Promise<PanelModelsView> {
	const settings = services.settingsManager;
	const configured = settings.getModelsSettings();
	const provider = settings.getDefaultProvider();
	const modelId = settings.getDefaultModel();
	let tiers: PanelModelsView["tiers"] = { ...configured.tiers };
	let suitability: readonly SuitabilityRow[] = DEFAULT_SUITABILITY;
	let deciderShare = configured.deciderShare ?? DEFAULT_DECIDER_SHARE;
	let priceWarnings: string[] = [];
	let tiersAuto: PanelModelsView["tiersAuto"] = [];
	try {
		const routing = await loadRouting({
			settings,
			registry: services.modelRegistry,
			...(agentDir ? { health: ModelHealth.create(agentDir) } : {}),
		});
		tiers = { ...routing.policy.tiers };
		tiersAuto = [...routing.auto];
		suitability = routing.policy.suitability;
		deciderShare = routing.policy.deciderShare;
		priceWarnings = routing.oneModel
			? ["Every tier is one model, so tasks are not routed and the Decider is not consulted."]
			: [...routing.priceWarnings];
	} catch (error) {
		priceWarnings = [error instanceof Error ? error.message : String(error)];
	}
	const available = new Set(services.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`));
	const enabled = settings.getEnabledModels();
	return {
		providers: listProviders(services),
		...(provider && modelId ? { defaultModel: `${provider}/${modelId}` } : {}),
		...(enabled ? { enabledModels: enabled } : {}),
		tiers,
		tiersFrom: configured.tiers && Object.keys(configured.tiers).length > 0 ? "settings" : "default",
		tiersAuto,
		tierCandidates: {
			decider: describeCandidates("decider"),
			strong: describeCandidates("strong"),
			fast: describeCandidates("fast"),
		},
		autoPlanner: settings.getAutoPlanner(),
		deciderShare,
		suitability: suitability.map((row) => ({ row: row.id, tier: row.tier, when: describeConditions(row) })),
		priceWarnings,
		// What runs here, and what this machine's credential cannot run, listed with why so it is not taken for missing.
		models: [
			...services.modelRegistry.getAll().filter((model) => available.has(`${model.provider}/${model.id}`)),
			...services.modelRegistry.getUnavailableModels(),
		]
			.map((model) => {
				const unavailableReason = catalogUnavailableReason(model);
				return {
					provider: model.provider,
					id: model.id,
					name: model.name,
					reasoning: model.reasoning,
					contextWindow: model.contextWindow,
					costPerMillion: { input: model.cost.input, output: model.cost.output },
					cacheRead: model.cost.cacheRead,
					cacheWrite: model.cost.cacheWrite,
					available: unavailableReason === undefined,
					...(unavailableReason ? { unavailableReason } : {}),
				};
			})
			.sort((left, right) => `${left.provider}/${left.id}`.localeCompare(`${right.provider}/${right.id}`)),
		scoreboard: scoreboard(tasks),
	};
}

/** Changes the queue's tiers for tasks routed from now on. A task already routed keeps its model (D-46). */
export async function setTiers(
	services: ModelsServices,
	tiers: { decider?: string; strong?: string; fast?: string },
): Promise<void> {
	const available = new Set(services.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`));
	for (const [tier, spec] of Object.entries(tiers)) {
		if (spec && !available.has(spec)) {
			throw new Error(`${spec} is not a model this machine can use, so it cannot be the ${tier} tier.`);
		}
	}
	services.settingsManager.setModelTiers(tiers);
	await services.settingsManager.flush();
}

/** Per worker model: how its tasks ended, what they cost, and the turns a verified task took. */
export function scoreboard(tasks: readonly Task[]): PanelModelsView["scoreboard"] {
	const rows = new Map<
		string,
		{ attempts: number; tasks: number; verified: number; finished: number; costUsd: number; turns: number[] }
	>();
	for (const task of tasks) {
		if (!task.route || task.status === "removed") continue;
		const row = rows.get(task.route.model) ?? {
			attempts: 0,
			tasks: 0,
			verified: 0,
			finished: 0,
			costUsd: 0,
			turns: [],
		};
		row.tasks++;
		let turns = 0;
		for (const record of task.history) {
			if (record.outcome !== "interrupted") row.attempts++;
			row.costUsd += record.costUsd ?? 0;
			turns += record.turns ?? 0;
		}
		if (task.status === "verified") {
			row.verified++;
			row.finished++;
			row.turns.push(turns);
		} else if (task.status === "parked") {
			row.finished++;
		}
		rows.set(task.route.model, row);
	}
	return [...rows]
		.map(([model, row]) => ({
			model,
			attempts: row.attempts,
			tasks: row.tasks,
			verified: row.verified,
			...(row.finished > 0 ? { resolvedRate: row.verified / row.finished } : {}),
			costUsd: row.costUsd,
			...(row.verified > 0 ? { costPerResolvedUsd: row.costUsd / row.verified } : {}),
			...(row.turns.length > 0 ? { medianTurns: median(row.turns) } : {}),
		}))
		.sort((left, right) => right.tasks - left.tasks);
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function describeConditions(row: SuitabilityRow): string {
	const alternatives = row.when.map((condition) => {
		const parts: string[] = [];
		if (condition.size) parts.push(`size ${condition.size.join(" or ")}`);
		if (condition.risk) parts.push(`${condition.risk.join(" or ")} risk`);
		if (condition.kind) parts.push(`${condition.kind.join(" or ")} work`);
		if (condition.crossFile !== undefined) parts.push(condition.crossFile ? "across files" : "in one file");
		if (condition.singleLanguage !== undefined)
			parts.push(condition.singleLanguage ? "one language" : "several languages");
		if (condition.testsExist !== undefined) parts.push(condition.testsExist ? "tests exist" : "no tests yet");
		return parts.join(", ") || "any task";
	});
	const review = row.reviewAtDone ? "; the Decider reviews it at done" : "";
	return `${alternatives.join("; or ")}${review}`;
}
