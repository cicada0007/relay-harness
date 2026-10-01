import { appendFileSync } from "node:fs";
import {
	type Api,
	type Context,
	fauxAssistantMessage,
	getApiProvider,
	type Model,
	registerFauxProvider,
	type SimpleStreamOptions,
} from "../../../ai/src/index.js";
import type { ExtensionAPI } from "../../src/index.js";

/** A keyed faux provider, `faux-default`, that appends each request it receives to RELAY_TEST_PROVIDER_REQUEST_LOG. */
export default function registerLoggedFauxProvider(pi: ExtensionAPI): void {
	const faux = registerFauxProvider({ provider: "faux-default", models: [{ id: "model", reasoning: false }] });
	faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("faux-default answered")));
	const apiProvider = getApiProvider(faux.api);
	if (!apiProvider) {
		throw new Error("Faux API provider was not registered");
	}
	pi.registerProvider("faux-default", {
		api: faux.api,
		apiKey: "faux-key",
		baseUrl: faux.getModel().baseUrl,
		streamSimple: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
			const log = process.env.RELAY_TEST_PROVIDER_REQUEST_LOG;
			if (log) {
				appendFileSync(log, `${model.provider}/${model.id}\n`);
			}
			return apiProvider.streamSimple(model, context, options);
		},
		models: faux.models.map((model) => ({
			api: model.api,
			baseUrl: model.baseUrl,
			contextWindow: model.contextWindow,
			cost: model.cost,
			id: model.id,
			input: model.input,
			maxTokens: model.maxTokens,
			name: model.name,
			reasoning: model.reasoning,
		})),
	});
}
