/**
 * RELAY MODELS (pricing v5, D-117): models a person runs with no key of their own, through Relay's gateway to Amazon
 * Bedrock, paid from Relay credits.
 *
 * This file holds the built-in roster, the one place its slugs, labels, tiers, families and prices are written. The
 * live roster (`GET {base}`, read by the coding agent with the account's token) wins over it whenever it can be read;
 * this list is what Relay knows when it cannot.
 *
 * Chosen on 18 Nov 2026 (D-119) from an agentic exam on the founder's AWS account: 21 callable models, 8 small projects
 * (fix a cart bug, fix a crash from a stack trace, add API paging and filters, build a todo app, rename across files, a
 * Python CSV report, a markdown converter, signup validation), 3 passes each, a tool loop with list, read, write and
 * run_tests, graded by hidden tests (`relay_harness/model-exam`). The ten with the most hidden tests passed are the
 * roster; Qwen3 Coder Next (88%), Devstral 2 (86%), Qwen3 Coder 30B (83%) and gpt-oss-120b (82%), on the first roster
 * (D-117), fell out. Claude and GPT models are refused on that account today, so they are kept here switched off.
 *
 * The model id sent to the gateway is always the roster slug, never a Bedrock id: the gateway maps it.
 */

/** The provider name Relay models are listed under: `relay/glm-4.7`. */
export const RELAY_MODELS_PROVIDER = "relay";

/** The api the provider streams with: Bedrock's Converse stream, through Relay's gateway. */
export const RELAY_MODELS_API = "relay-models";

/** Where the gateway is. `RELAY_MODELS_URL` overrides it (a staging gateway, a test's fake one). */
export const RELAY_MODELS_DEFAULT_URL = "https://relayevals.com/api/models";
export const RELAY_MODELS_URL_ENV = "RELAY_MODELS_URL";

/** The model a session starts on when Relay models are all a person has: the standard coder of auto's table. */
export const RELAY_MODELS_DEFAULT_SLUG = "glm-4.7";

/** What a customer pays for a Relay model: Bedrock's list price plus 25% (pricing v5, section 1). */
export const RELAY_MODELS_MARKUP = 1.25;

/**
 * Size classes. Every plan may use every tier (23 Nov 2026; Free used small and standard only before). A model that cannot
 * be called falls back to the next model of the same tier, never to a dearer tier.
 */
export type RelayModelTier = "frontier" | "standard" | "small";

export const RELAY_MODEL_TIERS: readonly RelayModelTier[] = ["frontier", "standard", "small"];

/**
 * Model families. A reviewer and the final check are never of the family of the code they judge, since a model is
 * more likely to accept its own family's mistakes.
 */
export type RelayModelFamily =
	| "Kimi"
	| "GLM"
	| "Qwen"
	| "Mistral"
	| "DeepSeek"
	| "OpenAI"
	| "NVIDIA"
	| "MiniMax"
	| "Anthropic"
	| (string & {});

export interface RelayCaching {
	/**
	 * `implicit`: Bedrock caches repeated prefixes by itself. `explicit`: it caches at the request's cache points.
	 * `none`: measured not to cache. `unknown`: no card or run says either way, so Relay counts no cache.
	 */
	mode: "implicit" | "explicit" | "none" | "unknown";
	/** Whether Relay sends Converse `cachePoint` blocks: only where AWS says Converse takes them for this model. */
	cachePoint: boolean;
	/** AWS list price of a cached input token, per million, when it is published. */
	cacheRead?: number;
	/** Where this comes from. */
	source: string;
}

export interface RelayExam {
	/** The share of hidden tests passed, 0 to 1. */
	tests: number;
	/** Projects solved (every hidden test passed), of 8, the mean of 3 passes. */
	solved: number;
	/** US dollars per project at AWS list prices. */
	usdPerProject: number;
}

export interface RelayRosterEntry {
	slug: string;
	label: string;
	tier: RelayModelTier;
	family: RelayModelFamily;
	/** AWS list price, US dollars per million tokens. The customer pays this times `RELAY_MODELS_MARKUP`. */
	listPrice: { input: number; output: number };
	/** What the customer pays per million tokens, when the live roster said it; list times 1.25 otherwise. */
	price?: { input: number; output: number };
	contextWindow: number;
	maxTokens: number;
	/**
	 * Prompt caching on Bedrock, from AWS's model cards and Relay's own runs (17 Nov 2026). An agent resends 60k to 70k
	 * tokens of context on every call, so this decides what a long task costs more than the list price does.
	 */
	caching: RelayCaching;
	/** Relay's agentic exam of 18 Nov 2026 (D-119): 8 small projects, 3 passes each, graded by hidden tests. */
	exam?: RelayExam;
	/**
	 * Whether auto lets it write code. DeepSeek V3.2 and Nemotron 3 Super edited the exam's test files in 10 of 24
	 * projects each, so they only review and do read-only helper work (D-119).
	 */
	writesCode: boolean;
	/** Whether the gateway can call it today. Off entries are kept so turning one on is a one-line change. */
	on: boolean;
	/**
	 * How hard it thinks, where a caller can set it (24 Nov 2026): the `reasoning_effort` value Relay sends for each level
	 * /effort offers. Absent: Bedrock offers no setting that changes its reasoning, so it thinks at its own fixed level.
	 */
	reasoning?: RelayReasoning;
}

/**
 * A Relay model's reasoning setting, measured on Bedrock's Converse API on 24 Nov 2026 (`relay_harness` PR "effort on
 * Relay models"). Bedrock takes `additionalModelRequestFields.reasoning_effort` for every model of the roster and checks
 * its value (`none|minimal|low|medium|high|xhigh|max`, anything else is a 400), but ignores fields it does not know
 * (`thinking`, made-up names) without a word, so only a measured change in reasoning counts as a setting that works.
 */
export interface RelayReasoning {
	/** The value sent for each level offered. A level left out is not offered: it changed nothing measurable. */
	levels: Partial<Record<RelayThinkingLevel, string>>;
	/** What was measured. */
	source: string;
}

/** The levels /effort offers, as the coding agent names them. */
export type RelayThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const RELAY_THINKING_ORDER: readonly RelayThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The request field that sets a Relay model's reasoning. */
export const RELAY_REASONING_FIELD = "reasoning_effort";

/**
 * The Converse `additionalModelRequestFields` for a level on a roster entry: `{ reasoning_effort }`, or undefined when the
 * model takes no setting or no level was asked (then the model thinks as it does by default). A level the model does not
 * offer goes to the nearest one it does, upward first, as the coding agent clamps levels (a fallback to another model of
 * the tier may offer fewer).
 */
export function relayReasoningFields(
	entry: Pick<RelayRosterEntry, "reasoning"> | undefined,
	level: RelayThinkingLevel | undefined,
): Record<string, string> | undefined {
	const levels = entry?.reasoning?.levels;
	if (!levels || level === undefined) return undefined;
	const at = RELAY_THINKING_ORDER.indexOf(level);
	if (at < 0) return undefined;
	const order = [...RELAY_THINKING_ORDER.slice(at), ...RELAY_THINKING_ORDER.slice(0, at).reverse()];
	const chosen = order.find((each) => levels[each] !== undefined);
	return chosen === undefined ? undefined : { [RELAY_REASONING_FIELD]: levels[chosen]! };
}

/**
 * The coding agent's `thinkingLevelMap` for a roster entry: each level offered, every other one `null` so /effort does
 * not offer it. Undefined for a model that takes no setting.
 */
export function relayThinkingLevelMap(
	entry: Pick<RelayRosterEntry, "reasoning">,
): Record<RelayThinkingLevel, string | null> | undefined {
	const levels = entry.reasoning?.levels;
	if (!levels) return undefined;
	return Object.fromEntries(RELAY_THINKING_ORDER.map((level) => [level, levels[level] ?? null])) as Record<
		RelayThinkingLevel,
		string | null
	>;
}

/*
 * Caching, read 17 Nov 2026. Bedrock's prompt caching page lists none of the roster for explicit (cachePoint) caching
 * on Converse. Kimi K3's model card: implicit caching by default; explicit caching on Responses, Chat Completions and
 * InvokeModel, and "Converse doesn't support explicit caching for this model". Kimi K3.1 lists a cache-read price of
 * $0.22 per million; the exam of 18 Nov 2026 saw both Kimi K3s cache. Nothing else was found, so the rest are "unknown"
 * and counted with no cache.
 */
const IMPLICIT_KIMI_K31: RelayCaching = {
	mode: "implicit",
	cachePoint: false,
	cacheRead: 0.22,
	source: "Bedrock lists a cache-read price of $0.22/M; Converse takes no cache points for Kimi (Kimi K3's card)",
};
const IMPLICIT_KIMI_K3: RelayCaching = {
	mode: "implicit",
	cachePoint: false,
	source:
		"Kimi K3's model card: implicit caching by default, no explicit caching on Converse; no cache-read price found",
};
const UNKNOWN: RelayCaching = {
	mode: "unknown",
	cachePoint: false,
	source: "not on Bedrock's prompt caching list, and no model card or run says either way",
};
const EXPLICIT_LISTED: RelayCaching = {
	mode: "explicit",
	cachePoint: true,
	source: "on Bedrock's prompt caching list for explicit cache points",
};

/*
 * Reasoning, measured on Bedrock's Converse API on 24 Nov 2026 (a short counting question, one or two calls per model and
 * value, up to 2,000 output tokens, reasoning read from the reply's `reasoningContent`):
 * - GLM-4.7, GLM-5, Kimi K2.5, DeepSeek V3.2 and Nemotron 3 Super take `none|low|medium|high` (`minimal`, `xhigh` and
 *   `max` are a 400). With no value, or none, low or medium, they answer with no reasoning; only `high` reasons.
 * - Kimi K3.1 takes `none|low|medium|high|xhigh|max` (`minimal` is a 400). With no value it reasons (its card: `max` by
 *   default); `none` turns reasoning off; low to max reasoned alike, within the noise of two calls each.
 * - Kimi K3 reasons whatever is sent, `none` too: AWS's card says Converse does not apply the setting for it.
 * - MiniMax M2, M2.1 and M2.5 reason whatever is sent: `none` does not stop it, and low and high varied no more than two
 *   calls of the same value did (MiniMax says M2's thinking cannot be turned off).
 * So each model that takes a setting offers two levels that differ: off and high.
 */
const OFF_OR_HIGH_GLM: RelayReasoning = {
	levels: { off: "none", high: "high" },
	source:
		"measured 24 Nov 2026: takes none|low|medium|high; no reasoning unless high (none, low, medium and no value alike)",
};
const OFF_OR_HIGH_KIMI_K31: RelayReasoning = {
	levels: { off: "none", high: "high" },
	source:
		"measured 24 Nov 2026: reasons by default (max); none turns it off; low to max reasoned alike; minimal is a 400",
};
const REASONING: Readonly<Record<string, RelayReasoning>> = {
	"kimi-k3.1": OFF_OR_HIGH_KIMI_K31,
	"glm-4.7": OFF_OR_HIGH_GLM,
	"deepseek-v3.2": OFF_OR_HIGH_GLM,
	"kimi-k2.5": OFF_OR_HIGH_GLM,
	"glm-5": OFF_OR_HIGH_GLM,
	"nemotron-super-3": OFF_OR_HIGH_GLM,
};

/**
 * THE BUILT-IN ROSTER, best first within each tier (the order a same-tier fallback walks). Context windows and output
 * limits are the providers' published figures as of 17 Nov 2026; the live roster may correct them.
 */
export const RELAY_ROSTER: readonly RelayRosterEntry[] = [
	entry("kimi-k3.1", "Kimi K3.1", "frontier", "Kimi", 4.4, 22, 256_000, 32_768, IMPLICIT_KIMI_K31, exam(1, 8, 0.083)),
	entry(
		"kimi-k3",
		"Kimi K3",
		"frontier",
		"Kimi",
		3.3,
		16.5,
		256_000,
		32_768,
		IMPLICIT_KIMI_K3,
		exam(0.99, 7.3, 0.049),
	),
	entry("glm-4.7", "GLM-4.7", "standard", "GLM", 0.6, 2.2, 200_000, 32_768, UNKNOWN, exam(0.98, 6.3, 0.006)),
	entry(
		"minimax-m2.5",
		"MiniMax M2.5",
		"standard",
		"MiniMax",
		0.3,
		1.2,
		196_608,
		32_768,
		UNKNOWN,
		exam(0.96, 5.3, 0.0045),
	),
	entry(
		"deepseek-v3.2",
		"DeepSeek V3.2",
		"standard",
		"DeepSeek",
		0.62,
		1.85,
		163_840,
		32_768,
		UNKNOWN,
		exam(0.95, 5, 0.07),
		true,
		false,
	),
	entry("minimax-m2", "MiniMax M2", "standard", "MiniMax", 0.3, 1.2, 196_608, 32_768, UNKNOWN, exam(0.94, 5, 0.014)),
	entry("kimi-k2.5", "Kimi K2.5", "standard", "Kimi", 0.6, 3, 256_000, 32_768, UNKNOWN, exam(0.94, 5.7, 0.006)),
	entry("glm-5", "GLM-5", "standard", "GLM", 1, 3.2, 200_000, 32_768, UNKNOWN, exam(0.93, 4, 0.011)),
	entry(
		"minimax-m2.1",
		"MiniMax M2.1",
		"standard",
		"MiniMax",
		0.3,
		1.2,
		196_608,
		32_768,
		UNKNOWN,
		exam(0.9, 5, 0.007),
	),
	entry(
		"nemotron-super-3",
		"Nemotron 3 Super",
		"standard",
		"NVIDIA",
		0.15,
		0.65,
		128_000,
		32_768,
		UNKNOWN,
		exam(0.89, 4.7, 0.015),
		true,
		false,
	),
	// Kept off until AWS allows them on Relay's account. Bedrock's caching page lists all three for Converse cache points.
	entry(
		"claude-opus-5-5",
		"Claude Opus 5.5",
		"frontier",
		"Anthropic",
		5,
		25,
		200_000,
		64_000,
		EXPLICIT_LISTED,
		undefined,
		false,
	),
	entry(
		"claude-sonnet-5-5",
		"Claude Sonnet 5.5",
		"frontier",
		"Anthropic",
		3,
		15,
		200_000,
		64_000,
		EXPLICIT_LISTED,
		undefined,
		false,
	),
	entry("gpt-6.1-sol", "GPT-6.1 Sol", "frontier", "OpenAI", 2, 10, 272_000, 64_000, EXPLICIT_LISTED, undefined, false),
];

function exam(tests: number, solved: number, usdPerProject: number): RelayExam {
	return { tests, solved, usdPerProject };
}

function entry(
	slug: string,
	label: string,
	tier: RelayModelTier,
	family: RelayModelFamily,
	input: number,
	output: number,
	contextWindow: number,
	maxTokens: number,
	caching: RelayCaching,
	exam?: RelayExam,
	on = true,
	writesCode = true,
): RelayRosterEntry {
	return {
		slug,
		label,
		tier,
		family,
		listPrice: { input, output },
		contextWindow,
		maxTokens,
		caching,
		...(exam !== undefined ? { exam } : {}),
		writesCode,
		on,
		...(REASONING[slug] ? { reasoning: REASONING[slug] } : {}),
	};
}

/** The gateway's base URL: `RELAY_MODELS_URL` when set, else relayevals.com's. Never ends in a slash. */
export function relayModelsBaseUrl(
	env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env,
): string {
	const configured = env[RELAY_MODELS_URL_ENV]?.trim();
	return (configured && configured.length > 0 ? configured : RELAY_MODELS_DEFAULT_URL).replace(/\/+$/u, "");
}

/** What a customer pays per million tokens: list price plus 25%, to the tenth of a cent. */
export function relayCustomerPrice(listPrice: { input: number; output: number }): { input: number; output: number } {
	const round = (value: number) => Math.round(value * RELAY_MODELS_MARKUP * 1000) / 1000;
	return { input: round(listPrice.input), output: round(listPrice.output) };
}

/** What a customer pays per million tokens for a roster entry: the live roster's price, else list plus 25%. */
export function relayEntryPrice(entry: RelayRosterEntry): { input: number; output: number } {
	return entry.price ?? relayCustomerPrice(entry.listPrice);
}

/** What a customer pays per million cached input tokens, when the model caches and the price is known. */
export function relayEntryCacheReadPrice(entry: RelayRosterEntry): number | undefined {
	const { caching } = entry;
	if ((caching.mode !== "implicit" && caching.mode !== "explicit") || caching.cacheRead === undefined)
		return undefined;
	return Math.round(caching.cacheRead * RELAY_MODELS_MARKUP * 1000) / 1000;
}

/**
 * The shape of an agent's task, by difficulty: model calls, the context each resends, and what each writes. Starting
 * estimates from 17 Nov 2026 (a long task resent 60k to 70k tokens a call, 11.9M in all); measured costs replace them
 * once auto has results here (D-117).
 */
export const RELAY_TASK_SHAPES: Readonly<
	Record<"easy" | "medium" | "hard", { calls: number; contextTokens: number; outputTokens: number }>
> = {
	easy: { calls: 10, contextTokens: 40_000, outputTokens: 800 },
	medium: { calls: 30, contextTokens: 60_000, outputTokens: 1_000 },
	hard: { calls: 120, contextTokens: 65_000, outputTokens: 1_200 },
};

/** The share of a call's context a caching model reads from its cache: all but what the last turn added. */
export const RELAY_CACHED_SHARE = 0.9;

/**
 * What a task this hard is likely to cost a customer on a model, counting the cache only where the model caches and its
 * cache price is known; every other model pays the full input price for every resent token.
 */
export function relayTaskEstimateUsd(entry: RelayRosterEntry, difficulty: "easy" | "medium" | "hard"): number {
	const shape = RELAY_TASK_SHAPES[difficulty];
	const price = relayEntryPrice(entry);
	const cacheRead = relayEntryCacheReadPrice(entry);
	const inputPerToken =
		cacheRead === undefined ? price.input : RELAY_CACHED_SHARE * cacheRead + (1 - RELAY_CACHED_SHARE) * price.input;
	const perCall = (shape.contextTokens * inputPerToken + shape.outputTokens * price.output) / 1_000_000;
	return Math.round(shape.calls * perCall * 100) / 100;
}

/** A model's family from its slug, for a model the built-in roster does not know. */
export function relayFamilyOf(slug: string): RelayModelFamily {
	const bare = relaySlugOf(slug).toLowerCase();
	if (bare.startsWith("kimi")) return "Kimi";
	if (bare.startsWith("glm")) return "GLM";
	if (bare.startsWith("qwen")) return "Qwen";
	if (bare.startsWith("devstral") || bare.startsWith("mistral") || bare.startsWith("codestral")) return "Mistral";
	if (bare.startsWith("deepseek")) return "DeepSeek";
	if (bare.startsWith("gpt") || bare.startsWith("o3") || bare.startsWith("o4")) return "OpenAI";
	if (bare.startsWith("nemotron")) return "NVIDIA";
	if (bare.startsWith("minimax")) return "MiniMax";
	if (bare.startsWith("claude")) return "Anthropic";
	return bare.split(/[-.]/u)[0] ?? bare;
}

/** The built-in entry for a slug (a `relay/` prefix is allowed), on or off. */
export function relayRosterEntry(
	slug: string,
	roster: readonly RelayRosterEntry[] = RELAY_ROSTER,
): RelayRosterEntry | undefined {
	const bare = relaySlugOf(slug);
	return roster.find((each) => each.slug === bare);
}

/** `relay/glm-5` or `glm-5` → `glm-5`. */
export function relaySlugOf(name: string): string {
	return name.startsWith(`${RELAY_MODELS_PROVIDER}/`) ? name.slice(RELAY_MODELS_PROVIDER.length + 1) : name;
}

/** Whether `provider/id` names a Relay model. */
export function isRelayModelName(name: string | undefined): boolean {
	return typeof name === "string" && name.startsWith(`${RELAY_MODELS_PROVIDER}/`);
}

/** "GLM-4.7" for `relay/glm-4.7`; the slug itself for one the roster does not know. */
export function relayModelLabel(name: string, roster: readonly RelayRosterEntry[] = RELAY_ROSTER): string {
	return relayRosterEntry(name, roster)?.label ?? relaySlugOf(name);
}

/**
 * Where a model that cannot be called now goes next (D-119): the other models of its tier that are on, of another
 * family, in roster order after it (then the ones before it); when its tier has none, the best of a cheaper tier. Never a
 * dearer tier. A model that writes code only goes to another that may (`writesCode`). `allowed` leaves out what this
 * account may not use.
 */
export function relaySameTierFallbacks(
	slug: string,
	roster: readonly RelayRosterEntry[] = RELAY_ROSTER,
	allowed: (entry: RelayRosterEntry) => boolean = () => true,
): string[] {
	const bare = relaySlugOf(slug);
	const own = roster.find((each) => each.slug === bare);
	if (!own) return [];
	const fits = (each: RelayRosterEntry) =>
		each.on && each.family !== own.family && allowed(each) && (!own.writesCode || each.writesCode);
	const tier = roster.filter((each) => each.tier === own.tier);
	const at = tier.findIndex((each) => each.slug === bare);
	const same = [...tier.slice(at + 1), ...tier.slice(0, at)].filter(fits);
	if (same.length > 0) return same.map((each) => each.slug);
	const cheaper = RELAY_MODEL_TIERS.slice(RELAY_MODEL_TIERS.indexOf(own.tier) + 1);
	for (const next of cheaper) {
		const found = roster.filter((each) => each.tier === next && fits(each));
		if (found.length > 0) return found.map((each) => each.slug);
	}
	return [];
}

/* ── the gateway's errors ─────────────────────────────────────────────────── */

/**
 * The gateway's answers that are not a model's reply, one code each. Screens catch these by code: a running-low or
 * at-zero screen for `out_of_credits`, the plans screen for `tier`, the task's spend limit for `task_limit`.
 */
export type RelayModelsErrorCode =
	| "models_off"
	/** Added 20 Nov 2026: the day's spend is over twice its plan, so a new task waits until tomorrow (503). */
	| "models_busy"
	| "signed_out"
	| "out_of_credits"
	| "tier"
	| "task_limit"
	| "rate_limited"
	| "model_unavailable"
	/**
	 * Added 25 Nov 2026: the service itself failed (a 5xx that is not one of the gateway's JSON answers, e.g. Cloudflare's
	 * "Worker threw exception" page). Seen live: the SDK read the HTML as a stream and every queued call failed with
	 * "JSON Parse error: Unexpected identifier". A short wait may lift it; it is retried.
	 */
	| "service_error"
	| "unknown";

export interface RelayModelsErrorDetails {
	code: RelayModelsErrorCode;
	status?: number;
	/** `out_of_credits`: what is left, in dollars of credit, and when monthly credits refill (ISO date), when said. */
	balance?: number;
	refillsOn?: string;
	/** `tier`: the tier the model needs ("frontier"). */
	tier?: string;
	/** `task_limit`: what the task has spent and its limit, in dollars. */
	spent?: number;
	limit?: number;
	/** The model the request was for (a slug). */
	model?: string;
	/**
	 * Added 20 Nov 2026. `models_off` at the day's cap and `models_busy`: when Relay's models are back (ISO time, the next
	 * UTC midnight), when the gateway says. Absent when they were switched off with no end, or the gateway is older.
	 */
	resumesAt?: string;
	/** The person picked this model by hand (/model): it is never swapped for another, so the task stops instead. */
	handPicked?: boolean;
}

/**
 * The request header that says a model was picked by hand: the provider then never moves it to another model of its
 * tier. Sent by the coding agent's model registry.
 */
export const RELAY_HAND_PICKED_HEADER = "x-relay-fallback";
export const RELAY_HAND_PICKED_VALUE = "none";

/** The prefix every Relay models error's provider type carries in a session's diagnostics: `relay:out_of_credits`. */
export const RELAY_MODELS_ERROR_PREFIX = "relay:";

/** A typed gateway error. Its message is one plain line a person can act on. */
export class RelayModelsError extends Error {
	readonly details: RelayModelsErrorDetails;

	constructor(details: RelayModelsErrorDetails, message: string = relayModelsErrorLine(details)) {
		super(message);
		this.name = "RelayModelsError";
		this.details = details;
	}

	get code(): RelayModelsErrorCode {
		return this.details.code;
	}

	/**
	 * Whether the next model of the same tier may answer instead: the model, not the account, is the problem. Never for
	 * `models_off` or `models_busy`: every Relay model is paused then, so asking the next one only repeats the refusal.
	 */
	get fallsBack(): boolean {
		return this.details.code === "model_unavailable" || this.details.code === "rate_limited";
	}
}

/** The gateway's JSON error body and HTTP status, as a typed error. Reads the body defensively. */
export function relayModelsErrorFrom(status: number | undefined, body: unknown, model?: string): RelayModelsError {
	const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
	const nested =
		typeof record.error === "object" && record.error !== null ? (record.error as Record<string, unknown>) : undefined;
	const source = nested ?? record;
	const said = [source.code, source.error, record.error, source.type].find(
		(value): value is string => typeof value === "string",
	);
	const code = codeOf(status, said);
	const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
	const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
	const details: RelayModelsErrorDetails = { code };
	if (status !== undefined) details.status = status;
	const balance = num(source.balance);
	if (balance !== undefined) details.balance = balance;
	const refillsOn = str(source.refillsOn) ?? str(source.refills_on);
	if (refillsOn) details.refillsOn = refillsOn;
	const tier = str(source.tier);
	if (tier) details.tier = tier;
	const spent = num(source.spent);
	if (spent !== undefined) details.spent = spent;
	const limit = num(source.limit);
	if (limit !== undefined) details.limit = limit;
	const resumesAt = str(source.resumes_at) ?? str(source.resumesAt);
	if (resumesAt && Number.isFinite(Date.parse(resumesAt))) details.resumesAt = resumesAt;
	if (model) details.model = relaySlugOf(model);
	return new RelayModelsError(details);
}

function codeOf(status: number | undefined, said: string | undefined): RelayModelsErrorCode {
	const word = said?.toLowerCase();
	if (word === "models_off") return "models_off";
	if (word === "models_busy") return "models_busy";
	if (word === "out_of_credits") return "out_of_credits";
	if (word === "tier") return "tier";
	if (word === "task_limit") return "task_limit";
	if (word === "model_unavailable") return "model_unavailable";
	if (word === "rate_limited" || word === "too_many_requests") return "rate_limited";
	if (status === 401) return "signed_out";
	if (status === 402) return "out_of_credits";
	if (status === 429) return "rate_limited";
	if (status === 503) return "model_unavailable";
	if (status !== undefined && status >= 500) return "service_error";
	return "unknown";
}

const usd = (value: number) => `$${value.toFixed(2)}`;

/** One plain line for a gateway error, naming what to do. */
export function relayModelsErrorLine(details: RelayModelsErrorDetails): string {
	const model = details.model ? (relayRosterEntry(details.model)?.label ?? details.model) : "This Relay model";
	switch (details.code) {
		case "models_off":
			return details.resumesAt
				? "Relay's models are paused for today. Your own plans and keys still work."
				: "Relay models are switched off right now. Your own plans and keys still work.";
		case "models_busy":
			return "Relay's models are busy today, so new tasks wait until tomorrow. Your own plans and keys still work.";
		case "signed_out":
			return "Relay models need you signed in. Run relay login, then try again.";
		case "out_of_credits": {
			const left = details.balance !== undefined ? ` (${usd(details.balance)} left)` : "";
			const refill = details.refillsOn ? ` Monthly credits refill on ${details.refillsOn}.` : "";
			return `You are out of Relay credits${left}. Add credits with relay topup.${refill} Your own plans and keys still work.`;
		}
		case "tier":
			// Every plan has every model since 23 Nov 2026: only a site not yet updated still refuses a tier.
			return `Relay's site does not open ${model} to this account yet${details.tier ? ` (${details.tier} models)` : ""}. See relay plans, or pick another model with /model.`;
		case "task_limit":
			return details.spent !== undefined && details.limit !== undefined
				? `This task reached its spend limit: ${usd(details.spent)} of ${usd(details.limit)}. Raise the limit to go on.`
				: "This task reached its spend limit. Raise the limit to go on.";
		case "rate_limited":
			return details.handPicked
				? `${model}, the model you picked, is busy right now (too many requests). Pick another with /model, or try again shortly.`
				: `${model} is busy right now (too many requests). Relay tries again shortly.`;
		case "model_unavailable":
			return details.handPicked
				? `${model}, the model you picked, cannot be reached right now. Pick another with /model.`
				: `${model} cannot be reached right now.`;
		case "service_error":
			return `Relay's model service had an error${details.status ? ` (HTTP ${details.status})` : ""}. Relay tries again in a moment.`;
		default:
			return `Relay's model service answered with an error${details.status ? ` (HTTP ${details.status})` : ""}.`;
	}
}

/**
 * The typed error behind a failed reply, from what a session keeps: an assistant message's `provider_stream_failure`
 * diagnostic, or the diagnostic's details themselves. Undefined when the failure was not a Relay models error.
 */
export function relayModelsErrorOf(value: unknown): RelayModelsError | undefined {
	const details = detailsFrom(value);
	if (!details) return undefined;
	const type = details.providerErrorType;
	if (typeof type !== "string" || !type.startsWith(RELAY_MODELS_ERROR_PREFIX)) return undefined;
	const relay = typeof details.relay === "object" && details.relay !== null ? details.relay : {};
	const code = type.slice(RELAY_MODELS_ERROR_PREFIX.length) as RelayModelsErrorCode;
	return new RelayModelsError({ ...(relay as Partial<RelayModelsErrorDetails>), code });
}

function detailsFrom(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (Array.isArray(record.diagnostics)) {
		const failure = (record.diagnostics as Array<Record<string, unknown>>).find(
			(each) => each?.type === "provider_stream_failure",
		);
		return typeof failure?.details === "object" && failure.details !== null
			? (failure.details as Record<string, unknown>)
			: undefined;
	}
	return record;
}
