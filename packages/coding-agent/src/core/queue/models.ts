/** Model lookups for `relay queue`: a `provider/id` from settings or the command line, and the default model. */

import type { Api, Model } from "@relay/ai";
import { APP_NAME } from "../../config.js";
import type { ModelRegistry } from "../model-registry.js";
import { findInitialModel } from "../model-resolver.js";
import type { SettingsManager } from "../settings-manager.js";

export function resolveModel(registry: ModelRegistry, spec: string): Model<Api> {
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) {
		throw new Error(`Model must be written as provider/model-id, got "${spec}".`);
	}
	const model = registry.find(spec.slice(0, slash), spec.slice(slash + 1));
	if (!model) {
		throw new Error(`Unknown model ${spec}.`);
	}
	return model;
}

/** The model a new session would use, or the one `spec` names. Throws when it has no credentials. */
export async function resolveDefaultModel(
	settings: SettingsManager,
	registry: ModelRegistry,
	spec?: string,
): Promise<Model<Api>> {
	const initial = spec
		? { model: resolveModel(registry, spec), fallbackMessage: undefined }
		: await findInitialModel({
				scopedModels: [],
				isContinuing: false,
				defaultProvider: settings.getDefaultProvider(),
				defaultModelId: settings.getDefaultModel(),
				defaultThinkingLevel: settings.getDefaultThinkingLevel(),
				modelRegistry: registry,
			});
	const model = initial.model;
	// The default model could not run and nothing else can: say why (the removed Claude sign-in names its fix).
	if (!model && initial.fallbackMessage) {
		throw new Error(initial.fallbackMessage);
	}
	// Asked first, so a model that needs the removed Claude sign-in gets the one-line fix, not "no credentials".
	const unavailable = model ? registry.getUnavailableReason(model) : undefined;
	if (model && unavailable) {
		throw new Error(`${model.provider}/${model.id} ${unavailable}.`);
	}
	if (!model || !registry.hasConfiguredAuth(model)) {
		throw new Error(
			`No model with credentials${spec ? ` for ${spec}` : ""}. Start ${APP_NAME} and connect one with /connect.`,
		);
	}
	return model;
}
