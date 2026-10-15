import { MODELS } from "./models.generated.js";
import { isAlwaysOnThinkingClaude } from "./providers/claude-thinking.js";
import type { Api, KnownProvider, Model, ModelThinkingLevel, Usage } from "./types.js";

/** The day the bundled catalogue's prices were read (UTC, `YYYY-MM-DD`): the date of the price sheet every spend uses. */
export { MODEL_PRICES_AS_OF } from "./models.generated.js";

const modelRegistry: Map<string, Map<string, Model<Api>>> = new Map();

for (const [provider, models] of Object.entries(MODELS)) {
	const providerModels = new Map<string, Model<Api>>();
	for (const [id, model] of Object.entries(models)) {
		providerModels.set(id, model as Model<Api>);
	}
	modelRegistry.set(provider, providerModels);
}

type ModelApi<
	TProvider extends KnownProvider,
	TModelId extends keyof (typeof MODELS)[TProvider],
> = (typeof MODELS)[TProvider][TModelId] extends { api: infer TApi } ? (TApi extends Api ? TApi : never) : never;

export function getModel<TProvider extends KnownProvider, TModelId extends keyof (typeof MODELS)[TProvider]>(
	provider: TProvider,
	modelId: TModelId,
): Model<ModelApi<TProvider, TModelId>> {
	const providerModels = modelRegistry.get(provider);
	return providerModels?.get(modelId as string) as Model<ModelApi<TProvider, TModelId>>;
}

export function getProviders(): KnownProvider[] {
	return Array.from(modelRegistry.keys()) as KnownProvider[];
}

export function getModels<TProvider extends KnownProvider>(
	provider: TProvider,
): Model<ModelApi<TProvider, keyof (typeof MODELS)[TProvider]>>[] {
	const models = modelRegistry.get(provider);
	return models ? (Array.from(models.values()) as Model<ModelApi<TProvider, keyof (typeof MODELS)[TProvider]>>[]) : [];
}

export function supportsFastMode<TApi extends Api>(model: Model<TApi>): boolean {
	const eligibleId =
		model.id === "gpt-5.4" || model.id === "gpt-5.5" || model.id === "gpt-5.6" || model.id.startsWith("gpt-5.6-");
	return (
		eligibleId &&
		((model.provider === "openai-codex" && model.api === "openai-codex-responses") ||
			(model.provider === "openai" && model.api === "openai-responses"))
	);
}

export interface CostOverrides {
	cacheWrite?: number;
}

export function calculateCost<TApi extends Api>(
	model: Model<TApi>,
	usage: Usage,
	overrides?: CostOverrides,
): Usage["cost"] {
	// A prompt past the long-context threshold is billed at the long-context prices for the whole request.
	const longContext = model.cost.longContext;
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	const price = longContext && prompt > longContext.above ? longContext : model.cost;
	// A cache-write override comes from the base input price (Anthropic's per-TTL multipliers), so it scales with the tier.
	let cacheWrite = overrides?.cacheWrite ?? price.cacheWrite;
	if (overrides?.cacheWrite !== undefined && price !== model.cost) {
		cacheWrite = model.cost.input > 0 ? overrides.cacheWrite * (price.input / model.cost.input) : price.cacheWrite;
	}
	usage.cost.input = (price.input / 1000000) * usage.input;
	usage.cost.output = (price.output / 1000000) * usage.output;
	usage.cost.cacheRead = (price.cacheRead / 1000000) * usage.cacheRead;
	usage.cost.cacheWrite = (cacheWrite / 1000000) * usage.cacheWrite;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	return usage.cost;
}

const EXTENDED_THINKING_LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * A Claude that thinks every turn has no "off", whatever its catalogue entry says: upstream's entry for
 * anthropic/claude-sonnet-5-5 leaves `off` out of its map, and a downloaded catalogue replaces the bundled one. So
 * "off" clamps to the model's lowest level instead of being sent as `thinking: {type: "disabled"}`, which is a 400.
 */
export function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];
	const alwaysThinks = typeof model.id === "string" && isAlwaysOnThinkingClaude(model.id);

	return EXTENDED_THINKING_LEVELS.filter((level) => {
		if (level === "off" && alwaysThinks) return false;
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function clampThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	const availableLevels = getSupportedThinkingLevels(model);
	if (availableLevels.includes(level)) return level;

	const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return availableLevels[0] ?? "off";

	for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	return availableLevels[0] ?? "off";
}

export function modelsAreEqual<TApi extends Api>(
	a: Model<TApi> | null | undefined,
	b: Model<TApi> | null | undefined,
): boolean {
	if (!a || !b) return false;
	return a.id === b.id && a.provider === b.provider;
}
