import { join } from "node:path";
import { type Api, completeSimple, type Model } from "@relay/ai";
import { AuthStorage, findInitialModel, getAgentDir, ModelRegistry, SettingsManager } from "@relay/coding-agent";

/** Subscription sign-ins offered when no model credential is found, in display order. */
export const SIGN_IN_PROVIDERS = ["anthropic", "openai-codex", "github-copilot"] as const;

export interface ModelEnvironment {
	agentDir: string;
	authStorage: AuthStorage;
	registry: ModelRegistry;
	settings: SettingsManager;
}

export interface ModelCheck {
	spec: string;
	ok: boolean;
	latencyMs: number;
	error?: string;
}

/** The same credential and model stores the relay agent itself uses, so a login there is a login here. */
export function openModelEnvironment(cwd: string, agentDir: string = getAgentDir()): ModelEnvironment {
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
	return {
		agentDir,
		authStorage,
		registry: ModelRegistry.create(authStorage, join(agentDir, "models.json")),
		settings: SettingsManager.create(cwd, agentDir),
	};
}

export function modelSpec(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/** The model a new relay session would start with: the same resolution rule, so onboarding never disagrees with the agent. */
export async function pickDefaultModel(env: ModelEnvironment): Promise<Model<Api> | undefined> {
	const { model } = await findInitialModel({
		scopedModels: [],
		isContinuing: false,
		defaultProvider: env.settings.getDefaultProvider(),
		defaultModelId: env.settings.getDefaultModel(),
		defaultThinkingLevel: env.settings.getDefaultThinkingLevel(),
		modelRegistry: env.registry,
	});
	return model;
}

/** One tiny live request, so a bad key or an expired sign-in shows up now rather than hours into a run. */
export async function checkModel(env: ModelEnvironment, model: Model<Api>, signal?: AbortSignal): Promise<ModelCheck> {
	const spec = modelSpec(model);
	const startedAt = Date.now();
	const auth = await env.registry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		return { spec, ok: false, latencyMs: 0, error: auth.error };
	}
	try {
		const reply = await completeSimple(
			model,
			{ messages: [{ role: "user", content: "Reply with the single word: ready", timestamp: Date.now() }] },
			{ apiKey: auth.apiKey, headers: auth.headers, signal },
		);
		const latencyMs = Date.now() - startedAt;
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			return { spec, ok: false, latencyMs, error: reply.errorMessage ?? `request ${reply.stopReason}` };
		}
		return { spec, ok: true, latencyMs };
	} catch (error) {
		return {
			spec,
			ok: false,
			latencyMs: Date.now() - startedAt,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function signInProviders(env: ModelEnvironment): Array<{ id: string; name: string }> {
	const providers = env.authStorage.getOAuthProviders();
	return SIGN_IN_PROVIDERS.flatMap((id) => {
		const provider = providers.find((candidate) => candidate.id === id);
		return provider ? [{ id: provider.id, name: provider.name }] : [];
	});
}
