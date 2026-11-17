/**
 * RELAY'S MODELS AND WHAT THEY COST (pricing v5 §3, 17 Nov 2026; D-118).
 *
 * `GET /api/models` on relayevals.com lists the models the gateway serves, each with its customer price per million
 * tokens (the list price + 25%), its tier (small, standard, large) and whether this account's plan allows it. The
 * estimate before a task reads the price from here; until the site answers, v5's own table stands in
 * (`FALLBACK_PRICES`), so an estimate is never missing for want of a request.
 *
 * Read and kept the way credits are: a GET with the account's token, kept for an hour in models.json, never waited on
 * for longer than five seconds.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, VERSION } from "../../config.js";
import { loadRelayAccount, relayAccountPath } from "../relay-account/store.js";

export const MODELS_PATH = "/api/models";
const MODELS_TTL_MS = 60 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 5_000;

export type RelayModelTier = "small" | "standard" | "large";

export interface RelayModel {
	/** The id the gateway takes: "relay-small", "claude-haiku-5". */
	readonly id: string;
	/** "Relay small", as the screens say it. */
	readonly name: string;
	readonly tier: RelayModelTier;
	/** Dollars per million tokens read and written, what the customer pays. */
	readonly inputPerM: number;
	readonly outputPerM: number;
	/** Whether this account's plan may use it (Free: small and standard). */
	readonly allowed: boolean;
}

/** v5 §3's prices (Anthropic's list price + 25%), what an estimate uses until the site's roster is read. */
export const FALLBACK_PRICES: Readonly<Record<RelayModelTier, { inputPerM: number; outputPerM: number }>> = {
	small: { inputPerM: 1.25, outputPerM: 6.25 },
	standard: { inputPerM: 3.75, outputPerM: 18.75 },
	large: { inputPerM: 6.25, outputPerM: 31.25 },
};

export const TIER_NAMES: Readonly<Record<RelayModelTier, string>> = {
	small: "Relay small",
	standard: "Relay standard",
	large: "Relay large",
};

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function tierOf(value: unknown): RelayModelTier | undefined {
	if (value === "small" || value === "standard" || value === "large") return value;
	if (value === "std") return "standard";
	return undefined;
}

/** One model of the roster, read defensively: undefined when it has no id or no tier. */
function modelOf(value: unknown): RelayModel | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const body = value as Record<string, unknown>;
	const id = typeof body.id === "string" && body.id ? body.id : undefined;
	const tier = tierOf(body.tier);
	if (!id || !tier) return undefined;
	const price = (typeof body.price === "object" && body.price !== null ? body.price : {}) as Record<string, unknown>;
	const input =
		num(body.input_per_m) ??
		num(body.inputPerM) ??
		num(body.input_usd_per_million) ??
		num(price.input) ??
		FALLBACK_PRICES[tier].inputPerM;
	const output =
		num(body.output_per_m) ??
		num(body.outputPerM) ??
		num(body.output_usd_per_million) ??
		num(price.output) ??
		FALLBACK_PRICES[tier].outputPerM;
	return {
		id,
		name: typeof body.name === "string" && body.name ? body.name : TIER_NAMES[tier],
		tier,
		inputPerM: input,
		outputPerM: output,
		allowed: body.allowed !== false,
	};
}

/** The roster in `GET /api/models`'s answer: `{ models: [...] }` or the list itself. */
export function parseModels(value: unknown): RelayModel[] | undefined {
	const list = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null && Array.isArray((value as Record<string, unknown>).models)
			? ((value as Record<string, unknown>).models as unknown[])
			: undefined;
	if (!list) return undefined;
	return list.map(modelOf).filter((model): model is RelayModel => model !== undefined);
}

export function modelsCachePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "relay-models.json");
}

/** The roster as last read, or undefined. Files only. */
export function cachedModels(agentDir: string = getAgentDir()): RelayModel[] | undefined {
	const path = modelsCachePath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { models?: unknown };
		return parseModels(parsed);
	} catch {
		return undefined;
	}
}

/** Asks the site for the roster when the copy is over an hour old, and keeps it. Resolves; never rejects. */
export async function refreshModels(
	options: { agentDir?: string; fetch?: typeof globalThis.fetch; now?: () => number } = {},
): Promise<RelayModel[] | undefined> {
	const agentDir = options.agentDir ?? getAgentDir();
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) return undefined;
	const now = options.now?.() ?? Date.now();
	const path = modelsCachePath(agentDir);
	try {
		if (existsSync(path)) {
			const kept = JSON.parse(readFileSync(path, "utf8")) as { fetchedAt?: string };
			if (kept.fetchedAt && now - Date.parse(kept.fetchedAt) < MODELS_TTL_MS) return cachedModels(agentDir);
		}
	} catch {
		/* asked again below */
	}
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	try {
		const response = await (options.fetch ?? globalThis.fetch)(
			`${account.server.replace(/\/+$/u, "")}${MODELS_PATH}`,
			{
				headers: { authorization: `Bearer ${account.token}`, "x-relay-version": VERSION },
				signal: timeout,
			},
		);
		if (!response.ok) return cachedModels(agentDir);
		const models = parseModels(await response.json().catch(() => undefined));
		if (!models) return cachedModels(agentDir);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ fetchedAt: new Date(now).toISOString(), models }, null, 2)}\n`, {
			mode: 0o600,
		});
		return models;
	} catch {
		return cachedModels(agentDir);
	}
}

/**
 * The model a task will use from a model id the chat holds: the roster's entry for it, else a tier read from the id
 * ("…haiku…", "…small…" → small; "…opus…", "…large…" → large; anything else standard), at v5's prices.
 */
export function relayModelFor(id: string | undefined, roster: readonly RelayModel[] | undefined): RelayModel {
	const known = id ? roster?.find((model) => model.id === id) : undefined;
	if (known) return known;
	const word = (id ?? "").toLowerCase();
	const tier: RelayModelTier = /haiku|small|mini|fast/u.test(word)
		? "small"
		: /opus|large|max/u.test(word)
			? "large"
			: "standard";
	const fromRoster = roster?.find((model) => model.tier === tier && model.allowed);
	if (fromRoster && (!id || id === "auto")) return fromRoster;
	return { id: id ?? tier, name: TIER_NAMES[tier], tier, ...FALLBACK_PRICES[tier], allowed: true };
}
