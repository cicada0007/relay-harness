/**
 * The model a session starts on, chosen the same way wherever a session starts: a fresh `relay`, a session the daemon
 * creates, `-c`/resume, and the sessions an update restart brings back.
 *
 * 1. A session that already names a model (in its messages or a model change, a draft's too) keeps it while it can run.
 * 2. A new session starts on the saved default model, the one /model last set, while it can run.
 * 3. With no saved default at all, the model team's planner chooses (D-60) when the router is in the plan (D-63).
 * 4. Otherwise the best model that can run: the same provider first (Claude Sonnet 5.5 on the Claude plan), then the
 *    models used most recently, then the Claude plan, then a provider's usual default.
 *
 * An Anthropic model with no Anthropic credential runs on the Claude plan under the same id when that is signed in. A
 * model without a credential, refused by the credential in use or set aside after a recent refusal is never chosen.
 * Whenever a session does not start on the model it names or the saved default, `fallbackMessage` says, in one line,
 * which model it uses and why.
 */
import type { Api, Model } from "@relay/ai";
import { CLAUDE_PLAN_PROVIDER } from "./claude-plan/provider.js";
import { pickClaudePlanModel, remapSessionModel } from "./claude-plan/remap.js";
import type { ModelRegistry } from "./model-registry.js";
import { buildFallbackModel, defaultModelPerProvider } from "./model-resolver.js";
import { chooseTeamModel, type ModelHealth, modelName, type TeamRole } from "./model-team.js";
import type { SettingsManager } from "./settings-manager.js";

export interface StartupModelOptions {
	registry: ModelRegistry;
	settings: SettingsManager;
	health: ModelHealth;
	/** The model the session already names (`buildSessionContext().model`), for a resumed or restored session. */
	sessionModel?: { provider: string; modelId: string } | null;
	/** Whether the model team's planner may choose for a new session: auto planner on, top level, no model scope. */
	plannerAllowed: boolean;
	/** Whether the cached plan includes the router (D-63); without it a planner-chosen session waits for the plan. */
	routerInPlan: () => boolean;
	now?: number;
}

export interface StartupModelChoice {
	model: Model<Api> | undefined;
	/** One plain line when the session does not start on the model it names or the saved default: which, and why. */
	fallbackMessage?: string;
	/** "decider" when the model team's planner chose the model. */
	teamRole?: TeamRole;
	/** The planner would have chosen, but the cached plan does not include the router yet. */
	plannerAwaitsPlan?: boolean;
}

interface ModelRef {
	provider: string;
	id: string;
}

function parseRef(value: string): ModelRef | undefined {
	const slash = value.indexOf("/");
	return slash > 0 && slash < value.length - 1
		? { provider: value.slice(0, slash), id: value.slice(slash + 1) }
		: undefined;
}

const refName = (ref: ModelRef): string => `${ref.provider}/${ref.id}`;

export async function chooseStartupModel(options: StartupModelOptions): Promise<StartupModelChoice> {
	const { registry, settings, health } = options;
	const now = options.now ?? Date.now();
	const available = registry.getAvailable();

	/** The registry's model, or for a saved default this build's catalogue lacks, one built on its provider. */
	const lookup = (ref: ModelRef, rebuild: boolean): Model<Api> | undefined =>
		registry.find(ref.provider, ref.id) ??
		(rebuild && !registry.getUnavailableReason(ref)
			? buildFallbackModel(ref.provider, ref.id, available)
			: undefined);

	/** Why the model cannot start a session here, or undefined when it can. */
	const blocker = (ref: ModelRef, rebuild = false): string | undefined => {
		const model = lookup(ref, rebuild);
		if (!model) return "is not in the model list any more";
		if (!registry.hasConfiguredAuth(model)) return `has no ${ref.provider} credential here`;
		const unavailable = registry.getUnavailableReason(model);
		if (unavailable) return unavailable;
		const refused = health.refusal(modelName(model), now);
		return refused ? `was refused recently (${refused})` : undefined;
	};

	/** The model itself, or the same Anthropic model on the Claude plan. */
	const resolve = (ref: ModelRef, rebuild = false): Model<Api> | undefined => {
		if (!blocker(ref, rebuild)) return lookup(ref, rebuild);
		const onPlan = remapSessionModel(ref);
		return onPlan && !blocker(onPlan) ? lookup(onPlan, false) : undefined;
	};

	/** The named model when it can run; else undefined and why, as the start of the one line. */
	const keep = (
		ref: ModelRef,
		subject: string,
		rebuild: boolean,
	): { choice: StartupModelChoice } | { why: string; provider: string } => {
		const model = resolve(ref, rebuild);
		if (model && model.provider === ref.provider) return { choice: { model } };
		const reason = blocker(ref, rebuild) ?? "cannot run here";
		if (model) {
			return {
				choice: { model, fallbackMessage: `${subject} ${reason}. Using ${modelName(model)}, on your Claude plan.` },
			};
		}
		return { why: `${subject} ${reason}.`, provider: ref.provider };
	};

	const fallback = (preferredProvider: string | undefined): Model<Api> | undefined => {
		const candidates = available.filter((model) => !health.refusal(modelName(model), now));
		if (candidates.length === 0) return undefined;
		const onPlan = () => pickClaudePlanModel(candidates);
		if (preferredProvider) {
			const providerModels = candidates.filter((model) => model.provider === preferredProvider);
			const usual = defaultModelPerProvider[preferredProvider as keyof typeof defaultModelPerProvider];
			const sameProvider =
				preferredProvider === CLAUDE_PLAN_PROVIDER
					? onPlan()
					: (providerModels.find((model) => model.id === usual) ?? providerModels[0]);
			// An Anthropic model's place, when Anthropic cannot run here, is the Claude plan.
			const pick = sameProvider ?? (preferredProvider === "anthropic" ? onPlan() : undefined);
			if (pick) return pick;
		}
		for (const recent of settings.getRecentModels()) {
			const ref = parseRef(recent);
			const model = ref ? resolve(ref) : undefined;
			if (model && !health.refusal(modelName(model), now)) return model;
		}
		const plan = onPlan();
		if (plan) return plan;
		for (const [provider, id] of Object.entries(defaultModelPerProvider)) {
			const match = candidates.find((model) => model.provider === provider && model.id === id);
			if (match) return match;
		}
		return candidates[0];
	};

	const fallBackWith = (why: string, provider: string): StartupModelChoice => {
		const model = fallback(provider);
		return { model, fallbackMessage: model ? `${why} Using ${modelName(model)}.` : why };
	};

	if (options.sessionModel) {
		const saved = { provider: options.sessionModel.provider, id: options.sessionModel.modelId };
		const kept = keep(saved, `This session's model ${refName(saved)}`, false);
		return "choice" in kept ? kept.choice : fallBackWith(kept.why, kept.provider);
	}

	const defaultProvider = settings.getDefaultProvider();
	const defaultId = settings.getDefaultModel();
	if (defaultProvider && defaultId) {
		const saved = { provider: defaultProvider, id: defaultId };
		const kept = keep(saved, `Your default model ${refName(saved)}`, true);
		return "choice" in kept ? kept.choice : fallBackWith(kept.why, kept.provider);
	}

	if (options.plannerAllowed) {
		if (!options.routerInPlan()) return { model: fallback(undefined), plannerAwaitsPlan: true };
		const planner = await chooseTeamModel("decider", { registry, settings, health, now }).catch(() => undefined);
		if (planner) return { model: planner.model, teamRole: "decider" };
	}
	return { model: fallback(undefined) };
}
