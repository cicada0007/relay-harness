/**
 * A DOWNLOADED CATALOGUE CAN ADD MODELS AND CORRECT PRICES. IT CAN NEVER CHANGE WHERE CREDENTIALS GO.
 *
 * Relay sends a person's API key or OAuth token to a model's `baseUrl`, with its `headers`, over its `api`. Those three
 * are the transport, and a catalogue that could set them could send somebody's key anywhere: to a lookalike host, to
 * another provider, or to a server of its own. So catalogue data can only select a transport this build already ships:
 *
 * - an entry is kept only when its (provider, api, baseUrl) is exactly one a bundled model uses;
 * - its api, baseUrl and headers are then taken from the bundled model, never from the download;
 * - a provider this build does not have (prime-inference, say) has no bundled transport, so its entries are dropped.
 *
 * This holds even if the mirror on relayevals.com is wrong or compromised, which is why it lives in the CLI and not
 * only in the mirror's checks. Ported from prime-agent #2507: "Catalog data can select installed transports, but cannot
 * change where credentials are sent."
 */

import { type Api, correctModelCost, type Model, parseModelCatalog } from "@relay/ai";

function transportKey(model: Pick<Model<Api>, "provider" | "api" | "baseUrl">): string {
	return JSON.stringify([model.provider, model.api, model.baseUrl]);
}

export function modelKey(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

/**
 * The entries of a `catalog.v1.json` that run on a transport `bundled` already uses, with that transport's api, baseUrl
 * and headers. Throws when the catalogue itself is invalid (see `parseModelCatalog`); an entry that is merely invalid,
 * or on a transport this build does not have, is left out.
 */
export function parseProviderModelCatalog(value: unknown, bundled: readonly Model<Api>[]): Model<Api>[] {
	const catalog = parseModelCatalog(value, { skipInvalidModels: true });
	const transports = new Map<string, Model<Api>>();
	for (const model of bundled) {
		const key = transportKey(model);
		if (!transports.has(key)) transports.set(key, model);
	}
	return catalog.models.flatMap((model) => {
		const transport = transports.get(transportKey(model));
		if (!transport) return [];
		return [
			{
				...model,
				api: transport.api,
				baseUrl: transport.baseUrl,
				...(transport.headers ? { headers: { ...transport.headers } } : {}),
			},
		];
	});
}

export interface MergedModelCatalog {
	models: Model<Api>[];
	/** `provider/id` of every model whose metadata came from the download: corrected or added. */
	fromCatalog: Set<string>;
}

/**
 * Bundled ∪ downloaded, provider by provider in the bundled order.
 *
 * A downloaded entry corrects what a catalogue is trusted with (name, reasoning, thinking levels, input, prices and
 * windows) on the bundled model with the same provider and id; that model keeps its own api, baseUrl, headers and
 * compat. An id the build does not have is added after its provider's bundled models. Nothing is ever removed: a
 * bundled model the download leaves out stays as it is, so a pinned `--model` never breaks overnight.
 */
export function mergeModelCatalog(
	bundled: readonly Model<Api>[],
	downloaded: readonly Model<Api>[],
): MergedModelCatalog {
	const byKey = new Map(downloaded.map((model) => [modelKey(model), model]));
	const bundledKeys = new Set(bundled.map(modelKey));
	const added = new Map<string, Model<Api>[]>();
	for (const model of downloaded) {
		if (bundledKeys.has(modelKey(model))) continue;
		const list = added.get(model.provider) ?? [];
		list.push(model);
		added.set(model.provider, list);
	}

	const models: Model<Api>[] = [];
	const fromCatalog = new Set<string>();
	const addAfter = (provider: string) => {
		for (const model of added.get(provider) ?? []) {
			models.push(correctModelCost(model));
			fromCatalog.add(modelKey(model));
		}
		added.delete(provider);
	};
	for (const [index, model] of bundled.entries()) {
		const update = byKey.get(modelKey(model));
		if (update) {
			const thinkingLevelMap = update.thinkingLevelMap ?? model.thinkingLevelMap;
			// A download carries upstream's prices, so the known corrections go back on (@relay/ai model-cost-corrections).
			models.push(
				correctModelCost({
					...model,
					name: update.name,
					reasoning: update.reasoning,
					...(thinkingLevelMap ? { thinkingLevelMap } : {}),
					input: [...update.input],
					cost: { ...update.cost },
					contextWindow: update.contextWindow,
					maxTokens: update.maxTokens,
				}),
			);
			fromCatalog.add(modelKey(model));
		} else {
			models.push(model);
		}
		if (bundled[index + 1]?.provider !== model.provider) addAfter(model.provider);
	}
	// A provider with no bundled model has no transport to pin to, so whatever is left in `added` stays out.
	return { models, fromCatalog };
}
