/**
 * WHICH PLAN THIS MACHINE IS ON (D-63), and what that lets the agent do.
 *
 * The four plans are enforced here and in the call sites that ask it — the
 * queue's repository limit, `--unattended`, the model router, sandbox checks
 * and checks on your own runners. Every one of them asks this module and
 * nothing else, so there is one answer per machine and one place to change
 * when the plans do.
 *
 * ── IT MUST NEVER COST ANYBODY A RUN ──
 *
 * The rule usage.ts keeps for reporting holds here for asking: nothing waits on
 * the network for long, nothing retries, and no failure is ever an error a
 * person has to deal with. The answer is cached for an hour and honoured for
 * three days when the server cannot be reached, so a flight, a coffee shop or
 * an outage at our end does not take away a plan somebody is paying for. Only
 * after three days of silence does the agent fall back to Free — and even then
 * it keeps working, because Free is the whole agent.
 *
 * ── SIGNED OUT IS FREE, AND THAT IS NOT A PUNISHMENT ──
 *
 * A machine with no Relay account is Free: it never asks us anything, which is
 * the mode the harness was built for and still the mode most of it runs in.
 * Signing in is how a paid plan is read, and nothing else about the agent
 * changes when you do.
 *
 * ── WHAT LEAVES THE MACHINE ──
 *
 * A GET with the account's bearer token. No body, no query, no repository, no
 * path, no prompt. The server answers with the plan and the month's sandbox
 * minutes, and that answer is written to `plan.json` — which therefore holds a
 * team name and a slug, and nothing else about anybody.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { APP_NAME, getAgentDir, VERSION } from "../../config.js";
import { creditsToWire, parseCredits, type RelayCredits } from "../relay-credits/credits-wire.js";
import {
	loadExpiredRelaySignIn,
	loadRelayAccount,
	markRelaySignInExpired,
	type RelayAccount,
	relayAccountPath,
} from "./store.js";

export const PLAN_PATH = "/api/plan";

/** An hour. Long enough that a session never waits twice, short enough that paying works within the hour. */
export const PLAN_TTL_MS = 60 * 60 * 1_000;

/** Three days. A plan already paid for survives an outage, a flight, and a long weekend offline. */
export const PLAN_GRACE_MS = 72 * 60 * 60 * 1_000;

/** Nothing waits on this: a queue run that cannot ask in five seconds proceeds on what it has. */
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * After `relay upgrade`, how long the machine keeps asking more often than hourly.
 *
 * The page opens before anybody has paid, so the answer `relay upgrade` gets is
 * the old plan. Without this window that answer would stand for the hour, and
 * somebody who has just paid would be told their machine is on Free.
 */
export const PLAN_RECHECK_WINDOW_MS = 2 * 60 * 60 * 1_000;

/** Inside that window: an answer older than a minute is asked again. */
export const PLAN_RECHECK_INTERVAL_MS = 60 * 1_000;

/** What `relay plan` says about a machine whose sign-in the server stopped accepting. */
const SIGN_IN_EXPIRED_NOTE = `this machine's Relay sign-in expired; run \`${APP_NAME} login\` to sign in again`;

export type RelayPlanName = "free" | "pro" | "team" | "enterprise";

/** Where the plan comes from: nothing, the one free trial, a person's own subscription, or their team's. */
export type RelayPlanSource = "none" | "trial" | "personal" | "team";

/**
 * What the agent may do on this plan.
 *
 * THESE NAMES ARE A CONTRACT with `GET /api/plan`. The server's
 * lib/billing/plan-answer.ts writes them in snake_case and its own test spells
 * them out; renaming one on either side without the other turns a paying
 * machine into a Free one, silently, which is why both files say so.
 */
export interface PlanLimits {
	/** Repositories whose queue may hold queued or running tasks at once. `null` is any number. */
	readonly queueRepositories: number | null;
	/** `relay queue run --unattended`. */
	readonly unattended: boolean;
	/** The model router: `models.tiers`, and the Decider that routes, consults and reviews. */
	readonly router: boolean;
	/** Queue checks in Relay's sandboxes. */
	readonly sandboxChecks: boolean;
	/**
	 * Queue checks on the team's own runners, the blueprint's `runner` (D-69). Team and Enterprise. Only a server that
	 * says `true` turns it on: an older server, or a `plan.json` it wrote, never does.
	 */
	readonly runners: boolean;
}

/** The pool's sandbox minutes this calendar month, as the service counts them. */
export interface PlanSandbox {
	readonly periodStart: string;
	readonly usedMinutes: number;
	readonly allowanceMinutes: number;
	readonly packMinutes: number;
	readonly overageCapMinutes: number;
	readonly availableMinutes: number;
}

export interface RelayPlan {
	readonly plan: RelayPlanName;
	readonly source: RelayPlanSource;
	readonly team: { readonly slug: string; readonly name: string } | null;
	/**
	 * The seats the team pays for, when the plan comes from a team. Null
	 * otherwise, and null from a server older than the field: it describes the
	 * plan and decides nothing, so its absence costs nobody anything.
	 */
	readonly seats: number | null;
	readonly trialEndsAt: string | null;
	readonly renewsAt: string | null;
	readonly limits: PlanLimits;
	/** Null on Free: there are no minutes to spend. */
	readonly sandbox: PlanSandbox | null;
	/**
	 * Added 17 Nov 2026 (pricing v5, D-118). The account's credits, when the site sends them (its credits switch is on);
	 * absent otherwise, and absent from every older server. Shown, never enforced: the gateway enforces credits.
	 */
	readonly credits?: RelayCredits | null;
	/**
	 * Added 17 Nov 2026 (plan.md item 14). The person's name as the site says it, for an account with no GitHub login
	 * (Google, Agent ID). Absent from an older server: the chat then shows the GitHub login, or nothing, as before.
	 */
	readonly displayName?: string | null;
}

const PRO: PlanLimits = {
	queueRepositories: null,
	unattended: true,
	router: true,
	sandboxChecks: true,
	runners: false,
};
const TEAM: PlanLimits = { ...PRO, runners: true };

/**
 * The limits each plan carries, kept here as well as on the server.
 *
 * NOT A SECOND OPINION: the server's answer wins whenever it says anything.
 * This table is what a field the server did not send falls back to, keyed by
 * the plan it named — so an older server that learns a new plan name, or a
 * field lost in a bad deploy, refuses nothing the plan includes.
 */
export const PLAN_LIMITS: Readonly<Record<RelayPlanName, PlanLimits>> = {
	free: { queueRepositories: 1, unattended: false, router: false, sandboxChecks: false, runners: false },
	pro: PRO,
	team: TEAM,
	enterprise: TEAM,
};

/** The names a person reads, and the plan each feature is part of. */
export const PLAN_LABELS: Readonly<Record<RelayPlanName, string>> = {
	free: "Free",
	pro: "Pro",
	team: "Team",
	enterprise: "Enterprise",
};

export const FREE_PLAN: RelayPlan = {
	plan: "free",
	source: "none",
	team: null,
	seats: null,
	trialEndsAt: null,
	renewsAt: null,
	limits: PLAN_LIMITS.free,
	sandbox: null,
};

/**
 * Where the answer came from.
 *
 * `relay plan` prints it, and a refusal uses it to say "you are on Free"
 * differently from "we could not ask, so this machine is on Free for now".
 */
export type PlanFreshness = "server" | "cache" | "grace" | "signed-out" | "offline";

export interface PlanState {
	readonly plan: RelayPlan;
	readonly freshness: PlanFreshness;
	/** When the answer was fetched, for a cached or grace answer. */
	readonly checkedAt?: string;
	/** What went wrong, when something did. Never shown unless somebody asks for the plan. */
	readonly note?: string;
}

interface PlanCache {
	/** The origin and machine the answer belongs to: another account's plan is not this one's. */
	server: string;
	producerId: string;
	fetchedAt: string;
	plan: RelayPlan;
}

export function planCachePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "plan.json");
}

/* ── the wire ─────────────────────────────────────────────────────────────── */

export interface PlanPorts {
	fetch: typeof globalThis.fetch;
	now?: () => number;
}

export type PlanFetch =
	| { kind: "plan"; plan: RelayPlan }
	/** The token is gone or revoked: this machine is signed out, and signed out is Free. */
	| { kind: "signed_out" }
	| { kind: "unreachable"; note: string };

/** Asks the server. Resolves; never rejects. */
export async function fetchPlan(
	ports: PlanPorts,
	credential: { server: string; token: string },
	signal?: AbortSignal,
): Promise<PlanFetch> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await ports.fetch(`${credential.server.replace(/\/+$/u, "")}${PLAN_PATH}`, {
			method: "GET",
			headers: {
				authorization: `Bearer ${credential.token}`,
				"x-relay-version": VERSION,
			},
			signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
		});
		if (response.status === 401) {
			return { kind: "signed_out" };
		}
		if (!response.ok) {
			return { kind: "unreachable", note: `the plan service answered HTTP ${response.status}` };
		}
		const parsed = parsePlan(await response.json().catch(() => undefined));
		return parsed === undefined
			? { kind: "unreachable", note: "the plan service answered something this version cannot read" }
			: { kind: "plan", plan: parsed };
	} catch (error) {
		return {
			kind: "unreachable",
			note: `the plan service could not be reached: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The answer, read defensively.
 *
 * A plan is the one thing this agent takes from a server and then enforces
 * against its own user, so a malformed answer must never widen what is allowed
 * and must never narrow it below the plan it names. Unknown plan names are
 * refused outright (undefined), which leaves the caller on its cache or on
 * Free, rather than on limits invented from a string nobody recognises.
 */
export function parsePlan(value: unknown): RelayPlan | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const answer = value as Record<string, unknown>;
	const name = answer.plan;
	if (name !== "free" && name !== "pro" && name !== "team" && name !== "enterprise") return undefined;
	const source = answer.source;
	const fallback = PLAN_LIMITS[name];
	const limits =
		typeof answer.limits === "object" && answer.limits !== null ? (answer.limits as Record<string, unknown>) : {};
	return {
		plan: name,
		source: source === "trial" || source === "personal" || source === "team" ? source : "none",
		team: teamOf(answer.team),
		seats: seatsOf(answer.seats),
		trialEndsAt: text(answer.trial_ends_at),
		renewsAt: text(answer.renews_at),
		limits: {
			queueRepositories: repositories(limits.queue_repositories, fallback.queueRepositories),
			unattended: flag(limits.unattended, fallback.unattended),
			router: flag(limits.router, fallback.router),
			sandboxChecks: flag(limits.sandbox_checks, fallback.sandboxChecks),
			// Unlike the others, absent is Free's answer whatever the plan: it gates where checks run (D-69).
			runners: flag(limits.runners, false),
		},
		sandbox: sandboxOf(answer.sandbox),
		// Pricing v5 (D-118): only when the site sends them; an older answer, and plan.json written by one, have neither.
		...(answer.credits === undefined ? {} : { credits: parseCredits(answer.credits) ?? null }),
		...displayNameOf(answer),
	};
}

/**
 * The person's name, when the site sends one (plan.md item 14): `display_name` or `displayName`, trimmed, at most 40
 * characters, and never a line break or a control character, since it is drawn on the status line.
 */
export function displayNameOf(answer: Record<string, unknown>): { displayName?: string } {
	const raw = answer.display_name ?? answer.displayName;
	if (typeof raw !== "string") return {};
	const clean = raw
		.replace(/[\u0000-\u001f\u007f]/gu, "")
		.trim()
		.slice(0, 40);
	return clean.length > 0 ? { displayName: clean } : {};
}

function teamOf(value: unknown): { slug: string; name: string } | null {
	if (typeof value !== "object" || value === null) return null;
	const team = value as Record<string, unknown>;
	const slug = text(team.slug);
	const name = text(team.name);
	return slug === null || name === null ? null : { slug, name };
}

function sandboxOf(value: unknown): PlanSandbox | null {
	if (typeof value !== "object" || value === null) return null;
	const sandbox = value as Record<string, unknown>;
	return {
		periodStart: text(sandbox.period_start) ?? "",
		usedMinutes: count(sandbox.used_minutes),
		allowanceMinutes: count(sandbox.allowance_minutes),
		packMinutes: count(sandbox.pack_minutes),
		overageCapMinutes: count(sandbox.overage_cap_minutes),
		availableMinutes: count(sandbox.available_minutes),
	};
}

/** A seat count the server sent, or null: absent (an older server), null (not a team's plan) or not a count. */
function seatsOf(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function flag(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** `null` is any number of repositories; a number is a limit; anything else is the plan's own. */
function repositories(value: unknown, fallback: number | null): number | null {
	if (value === null) return null;
	if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value);
	return fallback;
}

/* ── the cache ────────────────────────────────────────────────────────────── */

export function readPlanCache(path: string = planCachePath()): PlanCache | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PlanCache>;
		const plan = parsePlan(parsed.plan);
		if (plan === undefined || typeof parsed.fetchedAt !== "string") return undefined;
		return {
			server: typeof parsed.server === "string" ? parsed.server : "",
			producerId: typeof parsed.producerId === "string" ? parsed.producerId : "",
			fetchedAt: parsed.fetchedAt,
			plan,
		};
	} catch {
		return undefined;
	}
}

export function writePlanCache(cache: PlanCache, path: string = planCachePath()): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ ...cache, plan: planToWire(cache.plan) }, null, 2)}\n`, { mode: 0o600 });
	} catch {
		/* A machine that cannot write its cache asks again next time. It is a
		   cache: losing it costs one request, and refusing to work because of
		   it would cost a run. */
	}
}

/**
 * A plan in the server's own words: the shape parsePlan reads.
 *
 * THE CACHE STORES THIS, not RelayPlan. readPlanCache runs the file through
 * parsePlan like any answer, so a file written in the agent's own field names
 * came back with its trial and renewal dates and its sandbox minutes gone, and
 * its limits taken from the plan's table instead of the server's.
 */
export function planToWire(plan: RelayPlan): Record<string, unknown> {
	return {
		plan: plan.plan,
		source: plan.source,
		team: plan.team,
		seats: plan.seats,
		trial_ends_at: plan.trialEndsAt,
		renews_at: plan.renewsAt,
		limits: {
			queue_repositories: plan.limits.queueRepositories,
			unattended: plan.limits.unattended,
			router: plan.limits.router,
			sandbox_checks: plan.limits.sandboxChecks,
			runners: plan.limits.runners,
		},
		sandbox:
			plan.sandbox === null
				? null
				: {
						period_start: plan.sandbox.periodStart,
						used_minutes: plan.sandbox.usedMinutes,
						allowance_minutes: plan.sandbox.allowanceMinutes,
						pack_minutes: plan.sandbox.packMinutes,
						overage_cap_minutes: plan.sandbox.overageCapMinutes,
						available_minutes: plan.sandbox.availableMinutes,
					},
		...(plan.credits === undefined ? {} : { credits: plan.credits === null ? null : creditsToWire(plan.credits) }),
		...(plan.displayName ? { display_name: plan.displayName } : {}),
	};
}

/** Forgets the plan. Called on sign-out, so the next account starts with a question rather than an answer. */
export function clearPlanCache(path: string = planCachePath()): void {
	rmSync(path, { force: true });
	rmSync(planRecheckPathBeside(path), { force: true });
}

/* ── after `relay upgrade` ────────────────────────────────────────────────── */

/** The plan the machine had when somebody went to change it, and until when to keep asking. */
interface PlanRecheck {
	until: string;
	plan: RelayPlanName;
	source: RelayPlanSource;
	packMinutes: number;
}

export function planRecheckPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "plan-recheck.json");
}

function planRecheckPathBeside(cachePath: string): string {
	return join(dirname(cachePath), "plan-recheck.json");
}

function readPlanRecheck(path: string): PlanRecheck | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PlanRecheck>;
		if (typeof parsed.until !== "string" || !Number.isFinite(Date.parse(parsed.until))) return undefined;
		return {
			until: parsed.until,
			plan: parsed.plan === "pro" || parsed.plan === "team" || parsed.plan === "enterprise" ? parsed.plan : "free",
			source:
				parsed.source === "trial" || parsed.source === "personal" || parsed.source === "team"
					? parsed.source
					: "none",
			packMinutes: typeof parsed.packMinutes === "number" ? parsed.packMinutes : 0,
		};
	} catch {
		return undefined;
	}
}

/**
 * Somebody has gone to change this machine's plan: ask again every minute for
 * the next two hours, until the answer is a different plan.
 *
 * `relay upgrade` calls this as it opens the page. Sessions, queue commands and
 * `relay plan` then treat an answer older than a minute as stale, so whichever
 * of them runs first after the checkout picks the new plan up.
 */
export function markPlanChanging(agentDir: string = getAgentDir(), now: number = Date.now()): void {
	const current = cachedPlan(agentDir, now).plan;
	const marker: PlanRecheck = {
		until: new Date(now + PLAN_RECHECK_WINDOW_MS).toISOString(),
		plan: current.plan,
		source: current.source,
		packMinutes: current.sandbox?.packMinutes ?? 0,
	};
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(planRecheckPath(agentDir), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
	} catch {
		/* Without the marker the machine asks again within the hour, as before. */
	}
}

/** Whether an answer shows the change somebody went to make: another plan, or more pack minutes. */
function recheckSettled(marker: PlanRecheck, plan: RelayPlan): boolean {
	return (
		plan.plan !== marker.plan ||
		plan.source !== marker.source ||
		(plan.sandbox?.packMinutes ?? 0) > marker.packMinutes
	);
}

/**
 * Whether a cached answer still stands, beyond its age.
 *
 * It does not once a trial or a paid period it names has ended since it was
 * asked — that is when the plan changes on the server — or while somebody is
 * in the middle of changing it.
 */
function answerStillStands(cache: PlanCache, ageMs: number, now: number, recheck: PlanRecheck | undefined): boolean {
	if (ageMs > PLAN_TTL_MS) return false;
	const fetchedAt = now - ageMs;
	for (const boundary of [cache.plan.trialEndsAt, cache.plan.renewsAt]) {
		const at = boundary === null ? Number.NaN : Date.parse(boundary);
		if (Number.isFinite(at) && at > fetchedAt && at <= now) return false;
	}
	if (recheck !== undefined && Date.parse(recheck.until) > now && ageMs > PLAN_RECHECK_INTERVAL_MS) return false;
	return true;
}

/** The cache, when it belongs to this account and still answers without asking. */
function currentCache(account: RelayAccount, path: string, now: number): PlanCache | undefined {
	const usable = usableCache(account, path, now, PLAN_TTL_MS);
	if (usable === undefined) return undefined;
	const recheck = readPlanRecheck(planRecheckPathBeside(path));
	return answerStillStands(usable.cache, usable.ageMs, now, recheck) ? usable.cache : undefined;
}

/** The cache, when it belongs to this account and is not older than `maxAgeMs`. */
function usableCache(
	account: RelayAccount,
	path: string,
	now: number,
	maxAgeMs: number,
): { cache: PlanCache; ageMs: number } | undefined {
	const cache = readPlanCache(path);
	if (cache === undefined) return undefined;
	if (cache.server !== account.server || cache.producerId !== account.producerId) return undefined;
	const fetchedAt = Date.parse(cache.fetchedAt);
	if (!Number.isFinite(fetchedAt)) return undefined;
	const ageMs = now - fetchedAt;
	return ageMs >= 0 && ageMs <= maxAgeMs ? { cache, ageMs } : undefined;
}

/* ── the answer ───────────────────────────────────────────────────────────── */

export interface PlanOptions {
	readonly agentDir?: string;
	readonly ports?: PlanPorts;
	/** Ask the server even when the cache is fresh. `relay plan --refresh`. */
	readonly refresh?: boolean;
	readonly signal?: AbortSignal;
}

/**
 * The plan this machine is on, asking the server at most once an hour.
 *
 * Every gate calls this before it refuses anything, which is why it answers
 * rather than throws: the worst outcome available to a caller is the Free plan
 * a signed-out machine already has.
 */
export async function relayPlan(options: PlanOptions = {}): Promise<PlanState> {
	const agentDir = options.agentDir ?? getAgentDir();
	const path = planCachePath(agentDir);
	const now = options.ports?.now?.() ?? Date.now();
	const accountPath = relayAccountPath(agentDir);
	const account = loadRelayAccount(accountPath);
	if (account === undefined || !account.server) {
		return loadExpiredRelaySignIn(accountPath) === undefined
			? { plan: FREE_PLAN, freshness: "signed-out" }
			: { plan: FREE_PLAN, freshness: "signed-out", note: SIGN_IN_EXPIRED_NOTE };
	}

	if (options.refresh !== true) {
		const fresh = currentCache(account, path, now);
		if (fresh !== undefined) {
			return { plan: fresh.plan, freshness: "cache", checkedAt: fresh.fetchedAt };
		}
	}

	const ports = options.ports ?? { fetch: globalThis.fetch.bind(globalThis) };
	const answer = await fetchPlan(ports, { server: account.server, token: account.token }, options.signal);
	if (answer.kind === "plan") {
		const fetchedAt = new Date(now).toISOString();
		writePlanCache({ server: account.server, producerId: account.producerId, fetchedAt, plan: answer.plan }, path);
		const recheckPath = planRecheckPathBeside(path);
		const recheck = readPlanRecheck(recheckPath);
		if (recheck !== undefined && (Date.parse(recheck.until) <= now || recheckSettled(recheck, answer.plan))) {
			rmSync(recheckPath, { force: true });
		}
		return { plan: answer.plan, freshness: "server", checkedAt: fetchedAt };
	}
	if (answer.kind === "signed_out") {
		/* RECORDED, NOT ONLY ANSWERED. Clearing the plan alone left the dead
		   token in account.json: `/account status` kept naming the account, every
		   turn asked again with it, and nothing said why paid features stopped. */
		markRelaySignInExpired(account.token, accountPath, new Date(now));
		clearPlanCache(path);
		return { plan: FREE_PLAN, freshness: "signed-out", note: SIGN_IN_EXPIRED_NOTE };
	}

	/* THE THREE DAYS. A plan somebody is paying for is not taken away because a
	   request failed — the last answer stands until it is three days old. */
	const kept = usableCache(account, path, now, PLAN_GRACE_MS);
	return kept === undefined
		? { plan: FREE_PLAN, freshness: "offline", note: answer.note }
		: { plan: kept.cache.plan, freshness: "grace", checkedAt: kept.cache.fetchedAt, note: answer.note };
}

/**
 * The plan from the cache alone — no network, no promise.
 *
 * For anything inside a session, where a turn may not wait on an HTTP request
 * and a stale answer is better than a slow one. A machine that has never asked
 * reads as Free here until `refreshPlanIfStale`, which a session starts when it
 * starts and before each turn, has written the cache.
 */
export function cachedPlan(agentDir: string = getAgentDir(), now: number = Date.now()): PlanState {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) {
		return { plan: FREE_PLAN, freshness: "signed-out" };
	}
	const kept = usableCache(account, planCachePath(agentDir), now, PLAN_GRACE_MS);
	if (kept === undefined) {
		return { plan: FREE_PLAN, freshness: "offline" };
	}
	return {
		plan: kept.cache.plan,
		freshness: kept.ageMs <= PLAN_TTL_MS ? "cache" : "grace",
		checkedAt: kept.cache.fetchedAt,
	};
}

/**
 * Refreshes the cache without anybody waiting for it.
 *
 * Returns void rather than a promise so no caller can await it by accident —
 * the same shape, and for the same reason, as reporting what a session cost.
 */
export function refreshPlanInBackground(options: PlanOptions = {}): void {
	try {
		void relayPlan(options).catch(() => undefined);
	} catch {
		/* An unreadable home directory is not a reason to disturb anything. */
	}
}

/**
 * Whether this machine should ask for its plan: it is signed in, and its copy
 * is missing, older than an hour, past a trial or period it names, or older
 * than a minute while an upgrade is under way. Reads files only.
 */
export function planNeedsRefresh(agentDir: string = getAgentDir(), now: number = Date.now()): boolean {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) return false;
	return currentCache(account, planCachePath(agentDir), now) === undefined;
}

export interface PlanRefreshOptions {
	readonly agentDir?: string;
	readonly ports?: PlanPorts;
	readonly env?: NodeJS.ProcessEnv;
	/** Called once the answer is in, when it changed what the plan allows. Never called for an unchanged plan. */
	readonly onChange?: (state: PlanState) => void;
}

/** One question at a time per agent directory, however many sessions start together. */
const inFlightRefreshes = new Map<string, Promise<PlanState>>();

/** And at most one a minute: a machine that cannot reach Relay is not asked again every turn. */
const lastRefreshAt = new Map<string, number>();

/**
 * For sessions: ask for the plan in the background when this machine's copy is
 * stale, and say so when the answer changes what the session may do.
 *
 * Returns whether a question was asked (or joined), never a promise, so a
 * session cannot wait on it by accident. A machine that is not signed in, or
 * runs with `--offline`, asks nothing.
 */
export function refreshPlanIfStale(options: PlanRefreshOptions = {}): boolean {
	try {
		if (planRefreshOffline(options.env ?? process.env)) return false;
		const agentDir = options.agentDir ?? getAgentDir();
		const now = options.ports?.now?.() ?? Date.now();
		if (!planNeedsRefresh(agentDir, now)) return false;
		const before = cachedPlan(agentDir, now).plan;
		let pending = inFlightRefreshes.get(agentDir);
		if (pending === undefined) {
			const last = lastRefreshAt.get(agentDir);
			if (last !== undefined && now >= last && now - last < PLAN_RECHECK_INTERVAL_MS) return false;
			lastRefreshAt.set(agentDir, now);
			const asked = relayPlan({ agentDir, ports: options.ports });
			pending = asked;
			inFlightRefreshes.set(agentDir, asked);
			void asked
				.finally(() => {
					if (inFlightRefreshes.get(agentDir) === asked) inFlightRefreshes.delete(agentDir);
				})
				.catch(() => undefined);
		}
		const onChange = options.onChange;
		void pending
			.then((state) => {
				if (onChange !== undefined && planAllowsDifferently(before, state.plan)) onChange(state);
			})
			.catch(() => undefined);
		return true;
	} catch {
		return false;
	}
}

/** The same rule `--offline` sets: RELAY_OFFLINE (or PI_OFFLINE) is 1, true or yes. */
function planRefreshOffline(env: NodeJS.ProcessEnv): boolean {
	const value = env.RELAY_OFFLINE ?? env.PI_OFFLINE;
	return value !== undefined && /^(1|true|yes)$/iu.test(value);
}

function planAllowsDifferently(before: RelayPlan, after: RelayPlan): boolean {
	return (
		before.plan !== after.plan ||
		before.limits.router !== after.limits.router ||
		before.limits.unattended !== after.limits.unattended ||
		before.limits.sandboxChecks !== after.limits.sandboxChecks ||
		before.limits.runners !== after.limits.runners ||
		before.limits.queueRepositories !== after.limits.queueRepositories
	);
}

/* ── where a plan is changed ──────────────────────────────────────────────── */

/** What `relay upgrade` asks for: a plan, or a pack of sandbox minutes. */
export type UpgradeTarget = "pro" | "team" | "pack";

/**
 * The page that starts a plan (D-63): the free trial for an account that never used it, a checkout otherwise. One
 * function, so `relay upgrade` and the panel's Upgrade link send a person to the same place.
 */
export function upgradePageUrl(
	origin: string,
	what: UpgradeTarget = "pro",
	interval: "month" | "year" = "month",
): string {
	return what === "pack" ? `${origin}/upgrade?plan=pack` : `${origin}/upgrade?plan=${what}&interval=${interval}`;
}

/** The Billing page: the plan, its invoices and cancelling, where `relay downgrade` goes (it was /control/plan). */
export function planPageUrl(origin: string): string {
	return `${origin}/control/billing`;
}

/* ── what a refusal says ──────────────────────────────────────────────────── */

/**
 * One line, naming the plan that includes the thing and how to get it (D-63).
 *
 * Every gate prints this, so a person meets the same sentence whichever limit
 * they reach first, and never a bare "not allowed".
 */
export function upgradeLine(what: string, plan: RelayPlanName = "pro"): string {
	return `${what} is part of ${PLAN_LABELS[plan]}. Run \`relay upgrade\` to start it, or \`relay plan\` to see the plan this machine is on.`;
}

/**
 * What a refusal says instead when this machine is Free only because it could
 * not ask: signed in, and no answer from the last three days.
 *
 * The account may well be paying. "Part of Pro, run relay upgrade" would then
 * tell somebody who has Pro to buy it, so the line says what actually happened
 * and the command that asks again.
 */
export const UNREACHABLE_LINE = `This machine could not reach Relay to ask which plan your account is on, so it runs as ${PLAN_LABELS.free} until it can. Run \`relay plan --refresh\` to ask again.`;

/**
 * The line a refusal ends with: the plan that includes `what`, or — when the
 * machine only fell back to Free because Relay could not be reached — that.
 */
export function refusalLine(what: string, freshness: PlanFreshness | undefined, plan: RelayPlanName = "pro"): string {
	return freshness === "offline" ? UNREACHABLE_LINE : upgradeLine(what, plan);
}

/** How a person's plan reads in one line: the plan, where it comes from, and when it ends. */
export function describePlan(state: PlanState): string {
	const { plan } = state;
	const day = (value: string | null): string => (value === null ? "" : value.slice(0, 10));
	switch (plan.source) {
		case "team":
			return `${PLAN_LABELS[plan.plan]}, through ${plan.team?.name ?? "your team"}${plan.renewsAt ? `, paid through ${day(plan.renewsAt)}` : ""}`;
		case "personal":
			return `${PLAN_LABELS[plan.plan]}${plan.renewsAt ? `, paid through ${day(plan.renewsAt)}` : ""}`;
		case "trial":
			return `${PLAN_LABELS[plan.plan]}, free trial until ${day(plan.trialEndsAt)}`;
		default:
			return state.freshness === "signed-out" && plan.plan === "free"
				? "Free — this machine is not signed in to Relay"
				: PLAN_LABELS[plan.plan];
	}
}
