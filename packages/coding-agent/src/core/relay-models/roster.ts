/**
 * WHICH RELAY MODELS THIS ACCOUNT HAS (D-117).
 *
 * `GET {base}` (`https://relayevals.com/api/models`, or `RELAY_MODELS_URL`) answers, for the signed-in account, the
 * roster: each model's slug, label, tier, whether this plan may use it and its price per million tokens to the
 * customer, and the credits balance. That live list wins over the built-in one (`@relay/ai`'s `RELAY_ROSTER`) whenever
 * it can be read. It is asked as the plan is (`relay-account/plan.ts`): at most once an hour, with the account's token,
 * five seconds at most, never retried, and its last answer honoured for three days when the gateway cannot be reached.
 *
 * Relay models are offered (listed for /model, chosen by auto) only when:
 * - this machine is signed in to a Relay account, and
 * - `RELAY_MODELS` is not `0`, and
 * - the gateway's last answer, live or kept, listed models and did not say they are off (503 `models_off`), or, before
 *   it has ever answered, `RELAY_MODELS=1` says to use the built-in roster.
 *
 * So until the gateway is live, nothing a person sees changes unless they set `RELAY_MODELS=1`.
 *
 * ── WHAT LEAVES THE MACHINE ──
 *
 * A GET with the account's bearer token and the machine's id. No body, no repository, no prompt.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	RELAY_ROSTER,
	type RelayModelTier,
	type RelayRosterEntry,
	relayFamilyOf,
	relayModelsBaseUrl,
	relayRosterEntry,
} from "@relay/ai";
import { getAgentDir, VERSION } from "../../config.js";
import { relayServerOrigin } from "../relay-account/constants.js";
import { cachedPlan, type RelayPlanName } from "../relay-account/plan.js";
import { loadRelayAccount, type RelayAccount, relayAccountPath } from "../relay-account/store.js";

/** The switch: `0` turns Relay models off on this machine; `1` uses the built-in roster before the gateway answers. */
export const RELAY_MODELS_ENV = "RELAY_MODELS";

export const ROSTER_TTL_MS = 60 * 60 * 1000;
export const ROSTER_GRACE_MS = 72 * 60 * 60 * 1000;
/**
 * How long one ask of Relay's model service may take. 5 s was too short (25 Nov 2026): the service took 2 to 14 s to
 * answer from this Mac, so first run gave up on it, decided Relay's models were off and said "No AI connected yet"
 * to a person signed in with credits.
 */
const REQUEST_TIMEOUT_MS = 20_000;

/** One model of the account's roster, as Relay uses it: the roster entry and whether this account may use it. */
export interface RelayModelOffer extends RelayRosterEntry {
	allowed: boolean;
}

export interface RelayRosterAnswer {
	models: Array<{
		slug: string;
		label?: string;
		tier?: RelayModelTier;
		allowed?: boolean;
		price?: { input: number; output: number };
		/** Whether auto may let it write code (D-119). */
		writesCode?: boolean;
	}>;
	/** Credits left, in dollars, when the gateway said (`balance`, or the site's `balance_cents`). */
	balance?: number;
	/** False when the gateway said Relay's models are switched off for everyone (its top-level `on`). */
	on?: boolean;
}

interface RosterCache {
	server: string;
	producerId: string;
	fetchedAt: string;
	/** The gateway said Relay models are off (503 `models_off`). */
	off?: boolean;
	answer?: RelayRosterAnswer;
}

export function relayRosterCachePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "relay-models.json");
}

/* ── the wire ─────────────────────────────────────────────────────────────── */

export type RosterFetch =
	| { kind: "roster"; answer: RelayRosterAnswer }
	| { kind: "off" }
	| { kind: "signed_out" }
	| { kind: "unreachable"; note: string };

/** Asks the gateway for this account's roster. Resolves; never rejects. */
export async function fetchRelayRoster(
	fetcher: typeof globalThis.fetch,
	request: { base: string; token: string; machine: string },
	signal?: AbortSignal,
): Promise<RosterFetch> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetcher(request.base, {
			method: "GET",
			headers: {
				authorization: `Bearer ${request.token}`,
				"x-relay-machine": request.machine,
				"x-relay-version": VERSION,
			},
			signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
		});
		if (response.status === 401) return { kind: "signed_out" };
		const body: unknown = await response.json().catch(() => undefined);
		if (!response.ok) {
			const said = typeof body === "object" && body !== null ? (body as Record<string, unknown>).error : undefined;
			if (said === "models_off") return { kind: "off" };
			return { kind: "unreachable", note: `Relay's model service answered HTTP ${response.status}` };
		}
		const answer = parseRelayRoster(body);
		return answer
			? { kind: "roster", answer }
			: { kind: "unreachable", note: "Relay's model service answered something this version cannot read" };
	} catch (error) {
		return {
			kind: "unreachable",
			note: `Relay's model service could not be reached: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/** The roster as the gateway answers it, read defensively: a model with no slug is left out, an unknown tier too. */
export function parseRelayRoster(value: unknown): RelayRosterAnswer | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const list = Array.isArray(record.models) ? record.models : Array.isArray(record.roster) ? record.roster : undefined;
	if (!list) return undefined;
	const models: RelayRosterAnswer["models"] = [];
	for (const item of list) {
		if (typeof item !== "object" || item === null) continue;
		const model = item as Record<string, unknown>;
		const slug = typeof model.slug === "string" ? model.slug.trim() : "";
		if (!slug) continue;
		const tier =
			model.tier === "frontier" || model.tier === "standard" || model.tier === "small" ? model.tier : undefined;
		if (model.tier !== undefined && tier === undefined) continue;
		const price = priceOf(model.price ?? model);
		models.push({
			slug,
			...(typeof model.label === "string" && model.label.trim() ? { label: model.label.trim() } : {}),
			...(tier ? { tier } : {}),
			...(typeof model.allowed === "boolean" ? { allowed: model.allowed } : {}),
			...(typeof model.writesCode === "boolean"
				? { writesCode: model.writesCode }
				: typeof model.writes_code === "boolean"
					? { writesCode: model.writes_code }
					: {}),
			...(price ? { price } : {}),
		});
	}
	// relayevals.com answers `balance_cents` (20 Nov 2026); `balance` in dollars is read too.
	const cents =
		typeof record.balance_cents === "number" && Number.isFinite(record.balance_cents)
			? record.balance_cents
			: undefined;
	const balance =
		cents !== undefined
			? cents / 100
			: typeof record.balance === "number" && Number.isFinite(record.balance)
				? record.balance
				: undefined;
	return {
		models,
		...(balance !== undefined ? { balance } : {}),
		...(record.on === false ? { on: false } : {}),
	};
}

function priceOf(value: unknown): { input: number; output: number } | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const input = [record.input, record.in, record.price_in].find((each) => typeof each === "number");
	const output = [record.output, record.out, record.price_out].find((each) => typeof each === "number");
	return typeof input === "number" && typeof output === "number" && input >= 0 && output >= 0
		? { input, output }
		: undefined;
}

/* ── the cache ────────────────────────────────────────────────────────────── */

function readCache(path: string): RosterCache | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RosterCache>;
		if (typeof parsed.server !== "string" || typeof parsed.producerId !== "string") return undefined;
		if (typeof parsed.fetchedAt !== "string") return undefined;
		const answer = parsed.answer === undefined ? undefined : parseRelayRoster(parsed.answer);
		return {
			server: parsed.server,
			producerId: parsed.producerId,
			fetchedAt: parsed.fetchedAt,
			...(parsed.off === true ? { off: true } : {}),
			...(answer ? { answer } : {}),
		};
	} catch {
		return undefined;
	}
}

function writeCache(path: string, cache: RosterCache): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
	} catch {
		// A machine that cannot write the cache asks again next time.
	}
}

function keptCache(
	account: RelayAccount,
	path: string,
	now: number,
	maxAgeMs: number,
): { cache: RosterCache; ageMs: number } | undefined {
	const cache = readCache(path);
	if (!cache || cache.server !== account.server || cache.producerId !== account.producerId) return undefined;
	const ageMs = now - Date.parse(cache.fetchedAt);
	return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= maxAgeMs ? { cache, ageMs } : undefined;
}

/* ── the answer ───────────────────────────────────────────────────────────── */

export interface RosterOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	/** Ask even when the kept answer is fresh. */
	refresh?: boolean;
	signal?: AbortSignal;
}

/** Asks the gateway when the kept answer is older than an hour (or `refresh`), and keeps what it says. */
export async function refreshRelayRoster(options: RosterOptions = {}): Promise<void> {
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	if (env[RELAY_MODELS_ENV]?.trim() === "0") return;
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (!account?.server) return;
	const now = options.now?.() ?? Date.now();
	const path = relayRosterCachePath(agentDir);
	if (options.refresh !== true && keptCache(account, path, now, ROSTER_TTL_MS)) return;
	const answer = await fetchRelayRoster(
		options.fetch ?? globalThis.fetch.bind(globalThis),
		{ base: relayModelsBaseUrl(env), token: account.token, machine: account.producerId },
		options.signal,
	);
	const base = { server: account.server, producerId: account.producerId, fetchedAt: new Date(now).toISOString() };
	if (answer.kind === "roster") writeCache(path, { ...base, answer: answer.answer });
	else if (answer.kind === "off") writeCache(path, { ...base, off: true });
	// Signed out: the plan's own check records it. Unreachable: the last answer stands for three days.
}

const inFlight = new Map<string, Promise<void>>();
const lastAsked = new Map<string, number>();

/** For sessions: asks in the background when the kept answer is stale, at most once a minute. Never waits. */
export function refreshRelayRosterIfStale(options: RosterOptions = {}): void {
	try {
		const agentDir = options.agentDir ?? getAgentDir();
		const now = options.now?.() ?? Date.now();
		if (inFlight.has(agentDir)) return;
		const last = lastAsked.get(agentDir);
		if (last !== undefined && now - last < 60_000) return;
		lastAsked.set(agentDir, now);
		const asked = refreshRelayRoster({ ...options, agentDir }).catch(() => undefined);
		inFlight.set(agentDir, asked);
		void asked.finally(() => inFlight.delete(agentDir));
	} catch {
		// Nothing about the roster is worth disturbing a session for.
	}
}

/** Whether Relay models are offered here, and if so which, with what this account may use. */
export type RelayModelsState =
	| {
			on: true;
			models: RelayModelOffer[];
			plan: RelayPlanName;
			/** Where the list came from: the gateway's answer (fresh or kept), or the built-in one (`RELAY_MODELS=1`). */
			source: "live" | "built-in";
			balance?: number;
	  }
	| {
			on: false;
			why: string;
			/** Signed in and not turned off: Relay's model service has just not answered this machine yet. */
			pending?: true;
	  };

/** Reads files only: the account, the plan and the roster as last kept. */
export function relayModelsState(
	options: { agentDir?: string; env?: NodeJS.ProcessEnv; now?: number } = {},
): RelayModelsState {
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const now = options.now ?? Date.now();
	const flag = env[RELAY_MODELS_ENV]?.trim();
	if (flag === "0") return { on: false, why: `Relay models are turned off on this machine (${RELAY_MODELS_ENV}=0)` };
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (!account?.server) return { on: false, why: "Relay models need you signed in to Relay (relay login)" };
	const plan = cachedPlan(agentDir, now).plan.plan;
	const kept = keptCache(account, relayRosterCachePath(agentDir), now, ROSTER_GRACE_MS);
	if (kept?.cache.off || kept?.cache.answer?.on === false)
		return { on: false, why: "Relay's model service says Relay models are off right now" };
	if (kept?.cache.answer && kept.cache.answer.models.length > 0) {
		return {
			on: true,
			models: mergeRoster(kept.cache.answer),
			plan,
			source: "live",
			...(kept.cache.answer.balance !== undefined ? { balance: kept.cache.answer.balance } : {}),
		};
	}
	if (flag === "1") {
		return { on: true, models: mergeRoster(undefined), plan, source: "built-in" };
	}
	return { on: false, why: "Relay's model service has not answered this machine yet", pending: true };
}

/**
 * Whether a person can run Relay's models now (20 Nov 2026): "ready"; "needs-credits" when they are on for the account
 * but the balance is known to be $0 (the roster's, else this machine's last credits answer), so first run and the chat
 * say "add credits: relay topup" rather than either hiding them or calling them ready; "no-answer" when the person is
 * signed in but Relay's model service has not answered this machine yet, so nothing may say there is no AI; or "off".
 * `creditsBalance` (the credits answer, asked more often than the roster) wins over the roster's balance when it is
 * known.
 */
export type RelayModelsReadiness = "off" | "ready" | "needs-credits" | "no-answer";

export function relayModelsReadiness(state: RelayModelsState, creditsBalance?: number): RelayModelsReadiness {
	if (!state.on) return state.pending ? "no-answer" : "off";
	const balance = creditsBalance ?? state.balance;
	return balance !== undefined && balance <= 0 ? "needs-credits" : "ready";
}

/**
 * The live roster over the built-in one: each live model keeps what the built-in entry knows of it (family, context
 * window, output limit, list price) and takes the live label, tier, price and permission. Without a live roster, the
 * built-in models that are on.
 *
 * Every plan may use every model (23 Nov 2026: Free used no frontier model before). A model is left out of what this
 * account may use only when the gateway's answer says `allowed: false` for it, so an older site that still holds Free
 * to small and standard models is honoured.
 */
export function mergeRoster(live: RelayRosterAnswer | undefined): RelayModelOffer[] {
	if (!live) {
		return RELAY_ROSTER.filter((entry) => entry.on).map((entry) => ({ ...entry, allowed: true }));
	}
	const offers: RelayModelOffer[] = [];
	for (const model of live.models) {
		const known = relayRosterEntry(model.slug);
		const tier = model.tier ?? known?.tier;
		if (!tier) continue;
		offers.push({
			slug: model.slug,
			label: model.label ?? known?.label ?? model.slug,
			tier,
			family: known?.family ?? relayFamilyOf(model.slug),
			listPrice: known?.listPrice ?? model.price ?? { input: 0, output: 0 },
			...(model.price ? { price: model.price } : {}),
			caching: known?.caching ?? {
				mode: "unknown",
				cachePoint: false,
				source: "not in this version's roster, so counted with no cache",
			},
			...(known?.exam !== undefined ? { exam: known.exam } : {}),
			contextWindow: known?.contextWindow ?? 128_000,
			maxTokens: known?.maxTokens ?? 16_384,
			on: true,
			allowed: model.allowed ?? true,
			// A model this version's roster does not know reviews and helps until the roster says it may write.
			writesCode: model.writesCode ?? known?.writesCode ?? false,
			// How hard it thinks is this version's measurement: a model it does not know takes no setting.
			...(known?.reasoning ? { reasoning: known.reasoning } : {}),
		});
	}
	// Best first within each tier, as the built-in roster orders them; models it does not know go last.
	const order = (slug: string) => {
		const at = RELAY_ROSTER.findIndex((entry) => entry.slug === slug);
		return at < 0 ? RELAY_ROSTER.length : at;
	};
	return offers.sort((left, right) => order(left.slug) - order(right.slug));
}

/** The site's public switch for Relay models (relayevals#148): `GET {site}/api/models/status` answers `{ "on": true }`. */
export const RELAY_MODELS_STATUS_PATH = "/api/models/status";
const STATUS_TIMEOUT_MS = 1_500;

/**
 * Whether Relay's models are known to be on, before anyone signs in (D-119), for the welcome's words: `RELAY_MODELS=1`;
 * or this machine's last answer from Relay's model service listed models; or the site's public status says on. The
 * status is asked once, for at most 1.5 s, and any failure reads as off. `RELAY_MODELS=0` is off.
 */
export async function relayModelsKnownOn(
	options: { agentDir?: string; env?: NodeJS.ProcessEnv; fetch?: typeof globalThis.fetch } = {},
): Promise<boolean> {
	const env = options.env ?? process.env;
	const flag = env[RELAY_MODELS_ENV]?.trim();
	if (flag === "0") return false;
	if (flag === "1") return true;
	const kept = readCache(relayRosterCachePath(options.agentDir ?? getAgentDir()));
	if (kept && !kept.off && (kept.answer?.models.length ?? 0) > 0) return true;
	const timeout = AbortSignal.timeout(STATUS_TIMEOUT_MS);
	try {
		const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
		const response = await fetcher(`${relayServerOrigin(env)}${RELAY_MODELS_STATUS_PATH}`, {
			method: "GET",
			headers: { "x-relay-version": VERSION },
			signal: timeout,
		});
		if (!response.ok) return false;
		const body: unknown = await response.json();
		return typeof body === "object" && body !== null && (body as { on?: unknown }).on === true;
	} catch {
		return false;
	}
}
