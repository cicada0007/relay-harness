/**
 * AN ACCOUNT'S CREDITS, AS THIS MACHINE KNOWS THEM (pricing v5, 17 Nov 2026; D-118).
 *
 * 1 credit = $1. Credits pay only for Relay's models (through relayevals.com's gateway to Amazon Bedrock); cloud time
 * comes with the plan each month and with every top-up, never from credits. They come in three kinds, spent in this
 * order: the month's credits (refilled on the billing day, never rolled over), gifts (the $10 welcome bonus, 30 days),
 * then top-ups (never expire).
 *
 * ── WHERE THE NUMBERS COME FROM ──
 *
 * Two answers of relayevals.com's, both read defensively, and only while the site's credits switch is on:
 *
 *     GET /api/plan      a `credits` block beside the plan (the balance and its kinds); kept in plan.json with the plan
 *     GET /api/credits   the same, plus the next refill, the period's included credits and the last changes (the welcome
 *                        bonus among them); kept in credits.json
 *
 * A machine whose site sends neither has no credits to show, and nothing in Relay talks about credits: that is how the
 * whole of this stays invisible until launch (plan.md, phase 4, step 9).
 *
 * ── IT NEVER COSTS A RUN ──
 *
 * The rule plan.ts keeps: nothing waits on the network for long, nothing retries, and a failure is never an error a
 * person has to deal with. The status line reads files only; asking happens in the background.
 *
 * ── WHAT LEAVES THE MACHINE ──
 *
 * A GET with the account's bearer token: no body, no query, nothing about the person's code.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, VERSION } from "../../config.js";
import { cachedPlan } from "../relay-account/plan.js";
import { loadRelayAccount, relayAccountPath } from "../relay-account/store.js";
import { creditsToWire, parseCredits, type RelayCredits, type WelcomeBonus } from "./credits-wire.js";

export { creditsToWire, parseCredits, type RelayCredits, type WelcomeBonus };

export const CREDITS_PATH = "/api/credits";

/** Five minutes: the balance moves with every task, so it is asked more often than the plan. */
export const CREDITS_TTL_MS = 5 * 60 * 1_000;

/** What the status line still shows when it cannot ask: the plan's three days. */
export const CREDITS_GRACE_MS = 72 * 60 * 60 * 1_000;

const REQUEST_TIMEOUT_MS = 5_000;

/* ── the wire ─────────────────────────────────────────────────────────────── */

export interface CreditsPorts {
	fetch: typeof globalThis.fetch;
	now?: () => number;
}

export type CreditsFetch =
	| { kind: "credits"; credits: RelayCredits }
	/** The site has no credits for this account: switched off (404), or an answer with no balance. */
	| { kind: "none" }
	| { kind: "signed_out" }
	| { kind: "unreachable"; note: string };

/** Asks the site. Resolves; never rejects. */
export async function fetchCredits(
	ports: CreditsPorts,
	credential: { server: string; token: string },
	signal?: AbortSignal,
): Promise<CreditsFetch> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await ports.fetch(`${credential.server.replace(/\/+$/u, "")}${CREDITS_PATH}`, {
			method: "GET",
			headers: { authorization: `Bearer ${credential.token}`, "x-relay-version": VERSION },
			signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
		});
		if (response.status === 401) return { kind: "signed_out" };
		if (response.status === 404) return { kind: "none" };
		if (!response.ok) return { kind: "unreachable", note: `the credits service answered HTTP ${response.status}` };
		const parsed = parseCredits(await response.json().catch(() => undefined));
		return parsed === undefined ? { kind: "none" } : { kind: "credits", credits: parsed };
	} catch (error) {
		return {
			kind: "unreachable",
			note: `the credits service could not be reached: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/* ── the cache ────────────────────────────────────────────────────────────── */

interface CreditsCache {
	server: string;
	producerId: string;
	fetchedAt: string;
	/** Null: the site said this account has no credits (switched off). */
	credits: RelayCredits | null;
}

export function creditsCachePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "credits.json");
}

function readCreditsCache(path: string): CreditsCache | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		if (typeof parsed.fetchedAt !== "string") return undefined;
		return {
			server: typeof parsed.server === "string" ? parsed.server : "",
			producerId: typeof parsed.producerId === "string" ? parsed.producerId : "",
			fetchedAt: parsed.fetchedAt,
			credits: parsed.credits === null ? null : (parseCredits(parsed.credits) ?? null),
		};
	} catch {
		return undefined;
	}
}

function writeCreditsCache(cache: CreditsCache, path: string): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			`${JSON.stringify({ ...cache, credits: cache.credits === null ? null : creditsToWire(cache.credits) }, null, 2)}\n`,
			{ mode: 0o600 },
		);
	} catch {
		/* A cache: losing it costs one request. */
	}
}

/** Two reads of the balance this close together are taken to be of the same moment, give or take a spend. */
const READ_TOGETHER_MS = 10 * 60_000;

export interface CreditsState {
	readonly credits: RelayCredits;
	/** When the numbers were read from the site. */
	readonly checkedAt: string;
}

/**
 * This account's credits from what the machine already has, no network: credits.json while it belongs to this account
 * and is under three days old, else the `credits` block of the plan's own cache. Undefined when the account has no
 * credits (signed out, or the site's credits switched off), so every screen about credits stays away.
 */
export function cachedCredits(agentDir: string = getAgentDir(), now: number = Date.now()): CreditsState | undefined {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) return undefined;
	const cache = readCreditsCache(creditsCachePath(agentDir));
	const planState = cachedPlan(agentDir, now);
	const fromPlan = planState.plan.credits ?? undefined;
	const usable =
		cache !== undefined &&
		cache.server === account.server &&
		cache.producerId === account.producerId &&
		now - Date.parse(cache.fetchedAt) <= CREDITS_GRACE_MS;
	if (usable && cache.credits !== null) {
		// 24 Nov 2026: a customer's balance read $10.00, $9.80, then $9.90. The two copies are stamped when their answers
		// came back, not when the site read the balance, so a slow plan answer asked before a spend could land after the
		// credits' and win with the older, higher balance. Spends only lower it: read close together, the lower is the
		// newer. A top-up shows at the next read of the credits, a minute later at most while the chat is open.
		if (
			fromPlan &&
			planState.checkedAt &&
			Math.abs(Date.parse(planState.checkedAt) - Date.parse(cache.fetchedAt)) <= READ_TOGETHER_MS
		) {
			if (fromPlan.balance < cache.credits.balance) {
				return {
					credits: { ...cache.credits, balance: fromPlan.balance, byKind: fromPlan.byKind },
					checkedAt: planState.checkedAt,
				};
			}
			return { credits: cache.credits, checkedAt: cache.fetchedAt };
		}
		// The plan asked later than the credits did: its balance is the newer one.
		if (fromPlan && planState.checkedAt && Date.parse(planState.checkedAt) > Date.parse(cache.fetchedAt)) {
			return {
				credits: { ...cache.credits, balance: fromPlan.balance, byKind: fromPlan.byKind },
				checkedAt: planState.checkedAt,
			};
		}
		return { credits: cache.credits, checkedAt: cache.fetchedAt };
	}
	if (usable && cache.credits === null && !fromPlan) return undefined;
	return fromPlan ? { credits: fromPlan, checkedAt: planState.checkedAt ?? new Date(now).toISOString() } : undefined;
}

/**
 * Relay's gateway answered `out_of_credits` (20 Nov 2026): the copy here says so at once, with the balance the gateway
 * gave (none left, unless it said otherwise), so the status line no longer shows "credits $10.00" beside a reply that
 * could not be paid for. The site is asked again as usual; its answer replaces this one. Undefined when this machine
 * shows no credits.
 */
export function noteOutOfCredits(
	agentDir: string = getAgentDir(),
	now: number = Date.now(),
	balance = 0,
): CreditsState | undefined {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) return undefined;
	const known = cachedCredits(agentDir, now);
	if (!known) return undefined;
	const left = Math.max(0, Number.isFinite(balance) ? balance : 0);
	if (known.credits.balance <= left) return known;
	const credits: RelayCredits = {
		...known.credits,
		balance: left,
		byKind: left === 0 ? { monthly: 0, gift: 0, topup: 0 } : known.credits.byKind,
	};
	const fetchedAt = new Date(now).toISOString();
	writeCreditsCache(
		{ server: account.server, producerId: account.producerId, fetchedAt, credits },
		creditsCachePath(agentDir),
	);
	return { credits, checkedAt: fetchedAt };
}

export interface CreditsOptions {
	readonly agentDir?: string;
	readonly ports?: CreditsPorts;
	readonly signal?: AbortSignal;
}

/** Asks the site now and keeps the answer. Undefined when the account has no credits or the site cannot be reached. */
export async function refreshCredits(options: CreditsOptions = {}): Promise<CreditsState | undefined> {
	const agentDir = options.agentDir ?? getAgentDir();
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) return undefined;
	const ports = options.ports ?? { fetch: globalThis.fetch.bind(globalThis) };
	const now = ports.now?.() ?? Date.now();
	const answer = await fetchCredits(ports, { server: account.server, token: account.token }, options.signal);
	const fetchedAt = new Date(now).toISOString();
	if (answer.kind === "credits") {
		writeCreditsCache(
			{ server: account.server, producerId: account.producerId, fetchedAt, credits: answer.credits },
			creditsCachePath(agentDir),
		);
		return { credits: answer.credits, checkedAt: fetchedAt };
	}
	if (answer.kind === "none") {
		writeCreditsCache(
			{ server: account.server, producerId: account.producerId, fetchedAt, credits: null },
			creditsCachePath(agentDir),
		);
		return undefined;
	}
	return cachedCredits(agentDir, now);
}

const lastAsked = new Map<string, number>();

/**
 * For sessions: ask in the background when the copy is older than five minutes (or `force`, after a task ended), at
 * most once a minute. Returns whether it asked; never a promise, so nothing waits on it.
 */
export function refreshCreditsIfStale(
	options: CreditsOptions & { force?: boolean; onAnswer?: (state: CreditsState | undefined) => void } = {},
): boolean {
	try {
		const agentDir = options.agentDir ?? getAgentDir();
		const now = options.ports?.now?.() ?? Date.now();
		const account = loadRelayAccount(relayAccountPath(agentDir));
		if (account === undefined || !account.server) return false;
		const last = lastAsked.get(agentDir);
		if (last !== undefined && now - last < 60_000) return false;
		if (!options.force) {
			const cache = readCreditsCache(creditsCachePath(agentDir));
			if (cache && now - Date.parse(cache.fetchedAt) < CREDITS_TTL_MS) return false;
		}
		lastAsked.set(agentDir, now);
		void refreshCredits(options)
			.then((state) => options.onAnswer?.(state))
			.catch(() => undefined);
		return true;
	} catch {
		return false;
	}
}

/* ── what has been said ───────────────────────────────────────────────────── */

/**
 * What the chat has already said about credits on this machine, so each thing is said once: the welcome bonus, and
 * running low (once per fall: said again only after the balance has gone back up, by a refill or a top-up).
 */
interface CreditsSaid {
	welcomeSaid?: string;
	/** The highest balance seen since running low was last said. */
	peak?: number;
	lowSaidAt?: string;
}

export function creditsSaidPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "credits-said.json");
}

function readSaid(path: string): CreditsSaid {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as CreditsSaid;
		return typeof parsed === "object" && parsed !== null ? parsed : {};
	} catch {
		return {};
	}
}

function writeSaid(said: CreditsSaid, path: string): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(said, null, 2)}\n`, { mode: 0o600 });
	} catch {
		/* Not written: said again next time, which is the lesser fault. */
	}
}

/** Running low: under $1, or under 10% of the most this account held since it was last said (v5; the canvas's RunningLow). */
export const LOW_UNDER_USD = 1;
export const LOW_UNDER_SHARE = 0.1;

/** Whether `balance` is running low against `peak`. Zero is not low: it is out, and AtZero says so. */
export function isRunningLow(balance: number, peak: number): boolean {
	if (balance <= 0) return false;
	return balance < LOW_UNDER_USD || (peak > 0 && balance < peak * LOW_UNDER_SHARE);
}

/**
 * Whether the running-low line is due now, marking it said when it is. Each call also notes the highest balance seen,
 * and a balance back above the low line (a refill, a top-up) lets it be said again on the next fall.
 */
export function takeRunningLow(
	credits: RelayCredits,
	agentDir: string = getAgentDir(),
	now: number = Date.now(),
): boolean {
	const path = creditsSaidPath(agentDir);
	const said = readSaid(path);
	const peak = Math.max(said.peak ?? 0, credits.balance);
	if (!isRunningLow(credits.balance, peak)) {
		// Back above the line after it was said (a refill, a top-up): the next fall is measured from here.
		if (said.lowSaidAt !== undefined) writeSaid({ ...said, peak: credits.balance, lowSaidAt: undefined }, path);
		else if (peak !== said.peak) writeSaid({ ...said, peak }, path);
		return false;
	}
	if (said.lowSaidAt !== undefined) return false;
	writeSaid({ ...said, peak, lowSaidAt: new Date(now).toISOString() }, path);
	return true;
}

/** The welcome bonus, once: the first time this machine sees the site say the account got it. */
export function takeWelcomeBonus(credits: RelayCredits, agentDir: string = getAgentDir()): WelcomeBonus | undefined {
	if (credits.welcome === null) return undefined;
	const path = creditsSaidPath(agentDir);
	const said = readSaid(path);
	const key = credits.welcome.at ?? "welcome";
	if (said.welcomeSaid === key) return undefined;
	writeSaid({ ...said, welcomeSaid: key, peak: Math.max(said.peak ?? 0, credits.balance) }, path);
	return credits.welcome;
}
