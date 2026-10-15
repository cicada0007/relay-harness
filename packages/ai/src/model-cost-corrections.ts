import type { Api, Model } from "./types.js";

/**
 * Prices upstream's model catalogue gets wrong or leaves out, each checked against the provider's own price page.
 *
 * They are applied twice: to the bundled list when `sync-models` writes it, and to a downloaded catalogue when it is
 * merged over the bundled one. So neither a sync nor a download can put a wrong price back. Remove an entry once
 * upstream's catalogue says the same thing.
 */
const MODEL_COST_CORRECTIONS: Readonly<Record<string, Partial<Model<Api>["cost"]>>> = {
	// A cache hit on Sonnet 5.5 is billed at 5% of input: $0.10 per million, where upstream lists $0.20.
	// https://platform.claude.com/docs/en/about-claude/pricing, checked 15 Oct 2026.
	"anthropic/claude-sonnet-5-5": { cacheRead: 0.1 },
	// Haiku 5.5 bills the whole request at higher prices once its prompt passes 100,000 tokens.
	// https://platform.claude.com/docs/en/models/haiku-5-5/overview, checked 15 Oct 2026.
	"anthropic/claude-haiku-5-5": {
		longContext: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
	},
};

/** The model with any known price correction applied; the same object when there is none. */
export function correctModelCost<TApi extends Api>(model: Model<TApi>): Model<TApi> {
	const correction = MODEL_COST_CORRECTIONS[`${model.provider}/${model.id}`];
	if (!correction) return model;
	return { ...model, cost: { ...model.cost, ...correction } };
}
