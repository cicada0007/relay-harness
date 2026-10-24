/**
 * WHAT AN ARM'S MODEL CALLS COST (D-98), from the tokens they used and the price list Relay carries (the model
 * catalogue every spend uses). A Claude Code arm on this machine says its own cost; a Codex arm says only its tokens,
 * and an arm in E2B is metered here, call by call, as its calls pass through Relay.
 *
 * A model the price list does not name is priced at the dearest model of its provider in the list, so an arm's budget
 * still holds: it stops early rather than never.
 */

import { type Api, calculateCost, getModel, getModels, type KnownProvider, type Model, type Usage } from "@relay/ai";

/** Tokens by bucket, as the providers report them. */
export interface TokenUsage {
	/** Fresh input: not read from the prompt cache. */
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export type PricedProvider = "anthropic" | "openai";

/** The price list's entry for `modelId`, or the dearest of the provider's when it has none. */
export function pricedModel(provider: PricedProvider, modelId: string | undefined): Model<Api> | undefined {
	const id = modelId?.includes("/") ? modelId.slice(modelId.indexOf("/") + 1) : modelId;
	if (id) {
		const known = getModel(provider as KnownProvider, id as never) as Model<Api> | undefined;
		if (known) return known;
	}
	let dearest: Model<Api> | undefined;
	for (const model of getModels(provider as KnownProvider) as Model<Api>[]) {
		if (!dearest || model.cost.input + model.cost.output > dearest.cost.input + dearest.cost.output) {
			dearest = model;
		}
	}
	return dearest;
}

/** What `usage` cost on `modelId`, in US dollars. */
export function usageCostUsd(provider: PricedProvider, modelId: string | undefined, usage: TokenUsage): number {
	const model = pricedModel(provider, modelId);
	if (!model) return 0;
	const counted: Usage = {
		input: count(usage.input),
		output: count(usage.output),
		cacheRead: count(usage.cacheRead),
		cacheWrite: count(usage.cacheWrite),
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const total = calculateCost(model, counted).total;
	return Number.isFinite(total) && total > 0 ? total : 0;
}

/** Anthropic's usage object (`input_tokens`, `cache_read_input_tokens`, ...) as tokens by bucket. */
export function anthropicUsage(value: unknown): TokenUsage | undefined {
	if (!isRecord(value)) return undefined;
	return {
		input: count(value.input_tokens),
		output: count(value.output_tokens),
		cacheRead: count(value.cache_read_input_tokens),
		cacheWrite: count(value.cache_creation_input_tokens),
	};
}

/**
 * OpenAI's usage object as tokens by bucket: the Responses API's (`input_tokens`, with the cached part inside it) or
 * Chat Completions' (`prompt_tokens`). Codex's `turn.completed` reports `cached_input_tokens` beside `input_tokens`.
 */
export function openaiUsage(value: unknown): TokenUsage | undefined {
	if (!isRecord(value)) return undefined;
	const input = count(value.input_tokens ?? value.prompt_tokens);
	const details = isRecord(value.input_tokens_details)
		? value.input_tokens_details
		: isRecord(value.prompt_tokens_details)
			? value.prompt_tokens_details
			: {};
	const cached = Math.min(input, count(details.cached_tokens ?? value.cached_input_tokens));
	return {
		input: input - cached,
		output: count(value.output_tokens ?? value.completion_tokens),
		cacheRead: cached,
		cacheWrite: 0,
	};
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
