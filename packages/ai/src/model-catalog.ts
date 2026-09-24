/**
 * The model catalogue's wire format, `catalog.v1.json`: `{ schemaVersion: 1, models: Model[] }`.
 *
 * Upstream publishes it (PrimeIntellect-ai/prime-agent-catalog), relayevals.com mirrors it, and two readers take it in:
 * the CLI, which downloads it at runtime, and `scripts/sync-models.ts`, which rebuilds `models.generated.ts` from it.
 * Both read it through `parseModelCatalog`, so a model the runtime would refuse can never be compiled in either.
 *
 * The per-model schema is strict: an unknown field, a control character in an id or a name, a price or a window out
 * of range, or a `compat` this build has no type for, and the entry is invalid. The envelope is not strict, because
 * the mirror adds `asOf` and `source` beside `models`, and upstream's own parser ignores them too.
 *
 * It is written out by hand rather than compiled from a TypeBox schema. Compiling costs about 300 ms at import (see
 * `model-registry.ts`), and the CLI parses the saved catalogue synchronously at startup.
 */

import type {
	AnthropicMessagesCompat,
	Api,
	Model,
	ModelThinkingLevel,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
} from "./types.js";

export const MODEL_CATALOG_SCHEMA_VERSION = 1 as const;
/** More models than any provider list has, and few enough that a hostile file cannot make parsing slow. */
export const MAX_MODEL_CATALOG_MODELS = 20_000;

export interface ModelCatalogV1 {
	schemaVersion: typeof MODEL_CATALOG_SCHEMA_VERSION;
	models: Model<Api>[];
}

export interface ParseModelCatalogOptions {
	/** Leave out entries that fail the schema instead of refusing the whole catalogue. Duplicates still refuse it. */
	skipInvalidModels?: boolean;
}

const MODEL_KEYS = new Set([
	"id",
	"name",
	"api",
	"provider",
	"baseUrl",
	"reasoning",
	"thinkingLevelMap",
	"input",
	"cost",
	"contextWindow",
	"maxTokens",
	"featured",
	"compat",
]);
const THINKING_LEVELS = new Set<string>([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] satisfies ModelThinkingLevel[]);
const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const MAX_COST = 1_000_000;
const MAX_TOKENS = 100_000_000;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

/*
 * `compat` changes the shape of a request, never its destination, so a catalogue may set the flags this build types
 * (types.ts). Two typed fields are left out on purpose: `openRouterRouting` and `vercelGatewayRouting` choose which
 * upstream providers see a person's prompts (data collection, zero retention), and that is the person's choice to make
 * in models.json, not a download's.
 */
const OPENAI_COMPLETIONS_FLAGS = [
	"supportsStore",
	"supportsDeveloperRole",
	"supportsReasoningEffort",
	"supportsUsageInStreaming",
	"requiresToolResultName",
	"requiresAssistantAfterToolResult",
	"requiresThinkingAsText",
	"requiresReasoningContentOnAssistantMessages",
	"zaiToolStream",
	"supportsStrictMode",
	"sendSessionAffinityHeaders",
	"supportsLongCacheRetention",
] as const satisfies readonly (keyof OpenAICompletionsCompat)[];
const OPENAI_COMPLETIONS_CHOICES: Partial<Record<keyof OpenAICompletionsCompat, readonly string[]>> = {
	maxTokensField: ["max_completion_tokens", "max_tokens"],
	thinkingFormat: ["openai", "openrouter", "deepseek", "zai", "qwen", "qwen-chat-template"],
	cacheControlFormat: ["anthropic"],
};
const OPENAI_RESPONSES_FLAGS = [
	"sendSessionIdHeader",
	"supportsLongCacheRetention",
] as const satisfies readonly (keyof OpenAIResponsesCompat)[];
const ANTHROPIC_MESSAGES_FLAGS = [
	"supportsEagerToolInputStreaming",
	"supportsLongCacheRetention",
] as const satisfies readonly (keyof AnthropicMessagesCompat)[];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown, maxLength: number, minLength = 1): value is string {
	return (
		typeof value === "string" &&
		value.length >= minLength &&
		value.length <= maxLength &&
		!CONTROL_CHARACTERS.test(value)
	);
}

function isBoundedInteger(value: unknown, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
}

function isCost(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_COST;
}

function hasOnlyFlags(value: Record<string, unknown>, flags: readonly string[]): boolean {
	return Object.entries(value).every(([key, flag]) => flags.includes(key) && typeof flag === "boolean");
}

/** Whether `value` is a `compat` this build has a type for, for a model on `api`. Absent is always fine. */
export function isModelCompat(api: string, value: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value)) return false;
	switch (api) {
		case "openai-completions":
			return Object.entries(value).every(([key, field]) => {
				const choices = OPENAI_COMPLETIONS_CHOICES[key as keyof OpenAICompletionsCompat];
				if (choices) return typeof field === "string" && choices.includes(field);
				return (OPENAI_COMPLETIONS_FLAGS as readonly string[]).includes(key) && typeof field === "boolean";
			});
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses":
			return hasOnlyFlags(value, OPENAI_RESPONSES_FLAGS);
		case "anthropic-messages":
			return hasOnlyFlags(value, ANTHROPIC_MESSAGES_FLAGS);
		default:
			return false;
	}
}

function parseThinkingLevelMap(value: unknown): Model<Api>["thinkingLevelMap"] | false {
	if (!isRecord(value)) return false;
	const map: NonNullable<Model<Api>["thinkingLevelMap"]> = {};
	for (const [level, mapped] of Object.entries(value)) {
		if (!THINKING_LEVELS.has(level)) return false;
		if (mapped !== null && !isText(mapped, 128)) return false;
		map[level as ModelThinkingLevel] = mapped;
	}
	return map;
}

function parseInput(value: unknown): Model<Api>["input"] | undefined {
	if (!Array.isArray(value) || value.length < 1 || value.length > 2) return undefined;
	if (!value.every((kind) => kind === "text" || kind === "image")) return undefined;
	if (new Set(value).size !== value.length) return undefined;
	return [...value] as Model<Api>["input"];
}

function parseCost(value: unknown): Model<Api>["cost"] | undefined {
	// Extra price fields are ignored rather than refused: upstream's schema lets the cost object grow.
	if (!isRecord(value) || !COST_KEYS.every((key) => isCost(value[key]))) return undefined;
	return {
		input: value.input as number,
		output: value.output as number,
		cacheRead: value.cacheRead as number,
		cacheWrite: value.cacheWrite as number,
	};
}

/** One catalogue entry as a fresh `Model`, or undefined when it breaks the schema. */
function parseCatalogModel(value: unknown): Model<Api> | undefined {
	if (!isRecord(value) || !Object.keys(value).every((key) => MODEL_KEYS.has(key))) return undefined;
	const { id, name, api, provider, baseUrl, reasoning, contextWindow, maxTokens, featured, compat } = value;
	if (!isText(id, 1_024) || !isText(name, 1_024) || !isText(api, 128) || !isText(provider, 128)) return undefined;
	// Azure's deployment URL is per-resource, so its transport is the empty string.
	if (!isText(baseUrl, 2_048, 0)) return undefined;
	if (typeof reasoning !== "boolean") return undefined;
	if (!isBoundedInteger(contextWindow, MAX_TOKENS) || !isBoundedInteger(maxTokens, MAX_TOKENS)) return undefined;
	if (featured !== undefined && typeof featured !== "boolean") return undefined;
	const thinkingLevelMap =
		value.thinkingLevelMap === undefined ? undefined : parseThinkingLevelMap(value.thinkingLevelMap);
	if (thinkingLevelMap === false) return undefined;
	const input = parseInput(value.input);
	const cost = parseCost(value.cost);
	if (!input || !cost || !isModelCompat(api, compat)) return undefined;
	return {
		id,
		name,
		api,
		provider,
		baseUrl,
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		input,
		cost,
		contextWindow,
		maxTokens,
		...(featured === undefined ? {} : { featured }),
		...(compat === undefined ? {} : { compat: structuredClone(compat) as Model<Api>["compat"] }),
	};
}

/**
 * Validate a downloaded or local `catalog.v1.json`. Throws when the envelope is wrong, when two entries share a
 * provider and id, or when no entry survives; returns fresh `Model` objects carrying only the fields the schema names.
 */
export function parseModelCatalog(value: unknown, options: ParseModelCatalogOptions = {}): ModelCatalogV1 {
	if (!isRecord(value) || value.schemaVersion !== MODEL_CATALOG_SCHEMA_VERSION) {
		throw new Error("Unsupported model catalog schema version");
	}
	if (!Array.isArray(value.models) || value.models.length === 0 || value.models.length > MAX_MODEL_CATALOG_MODELS) {
		throw new Error("Invalid model catalog model count");
	}
	const models: Model<Api>[] = [];
	const seen = new Set<string>();
	for (const candidate of value.models) {
		const model = parseCatalogModel(candidate);
		if (!model) {
			if (options.skipInvalidModels) continue;
			throw new Error("Invalid model catalog entry");
		}
		const key = JSON.stringify([model.provider, model.id]);
		if (seen.has(key)) throw new Error(`Duplicate model catalog entry ${key}`);
		seen.add(key);
		models.push(model);
	}
	if (models.length === 0) throw new Error("Model catalog has no compatible entries");
	return { schemaVersion: MODEL_CATALOG_SCHEMA_VERSION, models };
}
