/**
 * THE TEAM'S CEILINGS, PULLED FROM THE SERVER (D-64, C13).
 *
 * A team sets limits once — turns and spend per task, spend per day and per
 * month, and how far a verified task may go on its own — and every member's
 * machine is held to them. This module is how a machine learns them.
 *
 * ── IT CAN ONLY RESTRICT ──
 *
 * What comes back here is a layer ABOVE `policies.json`, and `core/queue/
 * policy.ts` takes the LOWER of the two for every ceiling. A team asking for
 * more than a member's own file allows changes nothing at all: the local file
 * is the floor, always, and that is what the member agreed to when they joined.
 * Nothing in this file can raise a limit, and its tests say so.
 *
 * ── AT START AND HOURLY, LIKE THE PLAN ──
 *
 * Same shape as `plan.ts`, and for the same reasons: cached for an hour so no
 * session waits twice, never awaited by anything on a run's path, and never an
 * error a person has to deal with. LOGIN_BUILD §7.5 asks for "at start and
 * hourly"; the sync reply carries the VERSION, so a machine that syncs notices
 * a change within thirty seconds instead of within the hour (`shouldRefetch`).
 *
 * ── THE PULL, NOT THE SYNC ──
 *
 * D-64 put delivery on a pull rather than on sync because sync is opt-in per
 * machine (D-57, C10): a policy that arrived only with sync would be one any
 * member could decline by leaving sync off. Every signed-in machine asks for
 * this, whether it syncs or not.
 *
 * ── OFFLINE KEEPS THE LAST COPY, WITH NO EXPIRY ──
 *
 * `plan.ts` forgets a paid plan after three days offline, because holding onto
 * one would be giving away a feature nobody is paying for. The opposite is true
 * here: forgetting a ceiling RAISES it. So the last copy stands until the
 * server replaces it, however long the machine is offline. The only thing that
 * clears it is the server saying, in so many words, that there is nothing to
 * apply — the team published nothing, the person is on no team, or they have
 * not consented.
 *
 * ── WHAT LEAVES THE MACHINE ──
 *
 * Nothing. A GET with the account's bearer token: no body, no query, no
 * repository, no path. The document travels the other way — numbers an admin
 * typed for their own team's machines, and the team's slug, which the member
 * can already read on the console.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AUTONOMY_LEVELS, type AutonomyLevel } from "@relay/supervisor";
import { APP_NAME, getAgentDir, VERSION } from "../../config.js";
import { loadRelayAccount, markRelaySignInExpired, type RelayAccount, relayAccountPath } from "./store.js";

export const TEAM_POLICY_PATH = "/api/policy";

/** The document this version can read. A newer one is refused whole, never half-applied. */
export const TEAM_POLICY_SCHEMA = "relay.team.harness-policy/1";

/** An hour, as LOGIN_BUILD §7.5 asks and `plan.ts` already does. */
export const TEAM_POLICY_TTL_MS = 60 * 60 * 1_000;

/** Nothing waits on this: a run that cannot ask in five seconds proceeds on what it has. */
const REQUEST_TIMEOUT_MS = 5_000;

/** The ceilings a team asks for. Every one optional; an absent one restricts nothing. */
export interface TeamCeilings {
	readonly maxTurnsPerTask?: number;
	readonly maxUsdPerTask?: number;
	readonly maxUsdPerDay?: number;
	readonly maxUsdPerMonth?: number;
	readonly autonomy?: AutonomyLevel;
}

export interface TeamPolicy {
	/** The published version this machine holds. Always 1 or more: version 0 is "no policy". */
	readonly version: number;
	readonly teamSlug: string | null;
	readonly ceilings: TeamCeilings;
}

/** Where the answer came from, for `relay policy` and the panel. */
export type TeamPolicyFreshness = "server" | "cache" | "offline" | "signed-out" | "none";

export interface TeamPolicyState {
	/** Undefined when nothing restricts this machine from a team. */
	readonly policy: TeamPolicy | undefined;
	readonly freshness: TeamPolicyFreshness;
	readonly checkedAt?: string;
	/** What went wrong, when something did. Never shown unless somebody asks. */
	readonly note?: string;
	/** The team waiting for this person's answer, when that is why there is no policy. */
	readonly awaitingConsentFor?: string;
}

interface TeamPolicyCache {
	/** The origin and machine the answer belongs to: another account's team is not this one's. */
	server: string;
	producerId: string;
	fetchedAt: string;
	policy: TeamPolicy;
}

export function teamPolicyCachePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "team-policy.json");
}

/* ── the wire ─────────────────────────────────────────────────────────────── */

export interface TeamPolicyPorts {
	fetch: typeof globalThis.fetch;
	now?: () => number;
}

export type TeamPolicyFetch =
	| { kind: "policy"; policy: TeamPolicy }
	/** The server says there is nothing to apply. The machine drops the copy it holds. */
	| { kind: "none"; awaitingConsentFor?: string }
	| { kind: "signed_out" }
	| { kind: "unreachable"; note: string };

/** Asks the server. Resolves; never rejects. */
export async function fetchTeamPolicy(
	ports: TeamPolicyPorts,
	credential: { server: string; token: string },
	signal?: AbortSignal,
): Promise<TeamPolicyFetch> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await ports.fetch(`${credential.server.replace(/\/+$/u, "")}${TEAM_POLICY_PATH}`, {
			method: "GET",
			headers: { authorization: `Bearer ${credential.token}`, "x-relay-version": VERSION },
			signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
		});
		if (response.status === 401) {
			return { kind: "signed_out" };
		}
		if (response.status === 404) {
			/* A server older than this feature. Not "no policy": that would drop a
			   copy this machine may still be bound by, on a deploy that happened to
			   roll back. It is simply unreachable, and the cache stands. */
			return { kind: "unreachable", note: "this Relay server does not serve team policies yet" };
		}
		if (!response.ok) {
			return { kind: "unreachable", note: `the policy service answered HTTP ${response.status}` };
		}
		return readAnswer(await response.json().catch(() => undefined));
	} catch (error) {
		return {
			kind: "unreachable",
			note: `the policy service could not be reached: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The answer, read defensively.
 *
 * A malformed answer must never widen what is allowed AND must never narrow it
 * by inventing a number nobody published, so a field that is not the shape it
 * should be is dropped rather than guessed at, and a document whose schema this
 * version does not know is refused whole.
 */
export function readAnswer(value: unknown): TeamPolicyFetch {
	if (typeof value !== "object" || value === null) {
		return { kind: "unreachable", note: "the policy service answered something this version cannot read" };
	}
	const answer = value as Record<string, unknown>;
	const version = answer["version"];
	const slug = teamSlugOf(answer["team"]);
	if (version === 0 || answer["policy"] === null || answer["policy"] === undefined) {
		return answer["reason"] === "awaiting_consent" && slug !== null
			? { kind: "none", awaitingConsentFor: slug }
			: { kind: "none" };
	}
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
		return { kind: "unreachable", note: "the policy service answered a version this version cannot read" };
	}
	const document = answer["policy"];
	if (typeof document !== "object" || document === null) {
		return { kind: "unreachable", note: "the policy service answered something this version cannot read" };
	}
	const record = document as Record<string, unknown>;
	if (record["schema"] !== TEAM_POLICY_SCHEMA) {
		/* A document a newer site wrote. Refused rather than trimmed to the
		   fields this build knows, because a trimmed policy is a ceiling
		   silently dropped — and the copy already held stands instead. */
		return { kind: "unreachable", note: `update ${APP_NAME} to apply this team's policy` };
	}
	return {
		kind: "policy",
		policy: { version, teamSlug: slug, ceilings: ceilingsOf(record["ceilings"], record["autonomy"]) },
	};
}

function ceilingsOf(value: unknown, autonomy: unknown): TeamCeilings {
	const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
	const turns = whole(record["turns_per_task"]);
	const perTask = dollars(record["usd_per_task"]);
	const perDay = dollars(record["usd_per_day"]);
	const perMonth = dollars(record["usd_per_month"]);
	const level = AUTONOMY_LEVELS.find((name) => name === autonomy);
	return {
		...(turns === undefined ? {} : { maxTurnsPerTask: turns }),
		...(perTask === undefined ? {} : { maxUsdPerTask: perTask }),
		...(perDay === undefined ? {} : { maxUsdPerDay: perDay }),
		...(perMonth === undefined ? {} : { maxUsdPerMonth: perMonth }),
		...(level === undefined ? {} : { autonomy: level }),
	};
}

function whole(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function dollars(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function teamSlugOf(value: unknown): string | null {
	if (typeof value !== "object" || value === null) return null;
	const slug = (value as Record<string, unknown>)["slug"];
	return typeof slug === "string" && slug.length > 0 && slug.length <= 120 ? slug : null;
}

/** The policy in the server's own words: the shape `readAnswer` reads. */
export function policyToWire(policy: TeamPolicy): Record<string, unknown> {
	return {
		version: policy.version,
		team: policy.teamSlug === null ? null : { slug: policy.teamSlug },
		policy: {
			schema: TEAM_POLICY_SCHEMA,
			ceilings: {
				...(policy.ceilings.maxTurnsPerTask === undefined
					? {}
					: { turns_per_task: policy.ceilings.maxTurnsPerTask }),
				...(policy.ceilings.maxUsdPerTask === undefined ? {} : { usd_per_task: policy.ceilings.maxUsdPerTask }),
				...(policy.ceilings.maxUsdPerDay === undefined ? {} : { usd_per_day: policy.ceilings.maxUsdPerDay }),
				...(policy.ceilings.maxUsdPerMonth === undefined ? {} : { usd_per_month: policy.ceilings.maxUsdPerMonth }),
			},
			...(policy.ceilings.autonomy === undefined ? {} : { autonomy: policy.ceilings.autonomy }),
		},
	};
}

/* ── the cache ────────────────────────────────────────────────────────────── */

export function readTeamPolicyCache(path: string = teamPolicyCachePath()): TeamPolicyCache | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<TeamPolicyCache> & { policy?: unknown };
		if (typeof parsed.fetchedAt !== "string") return undefined;
		/* Read back through the same reader as any answer, so a file edited by
		   hand into something wider than a policy is not honoured. */
		const answer = readAnswer(parsed.policy);
		if (answer.kind !== "policy") return undefined;
		return {
			server: typeof parsed.server === "string" ? parsed.server : "",
			producerId: typeof parsed.producerId === "string" ? parsed.producerId : "",
			fetchedAt: parsed.fetchedAt,
			policy: answer.policy,
		};
	} catch {
		return undefined;
	}
}

export function writeTeamPolicyCache(cache: TeamPolicyCache, path: string = teamPolicyCachePath()): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ ...cache, policy: policyToWire(cache.policy) }, null, 2)}\n`, {
			mode: 0o600,
		});
	} catch {
		/* A machine that cannot write its cache asks again next time. Losing it
		   costs one request; refusing to work over it would cost a run. */
	}
}

/** Forgets the team policy. Sign-out, and a server that says there is nothing to apply. */
export function clearTeamPolicyCache(path: string = teamPolicyCachePath()): void {
	rmSync(path, { force: true });
}

/** The cache, when it belongs to this account. NO AGE LIMIT — see the header. */
function usableCache(
	account: RelayAccount,
	path: string,
	now: number,
): { cache: TeamPolicyCache; ageMs: number } | undefined {
	const cache = readTeamPolicyCache(path);
	if (cache === undefined) return undefined;
	if (cache.server !== account.server || cache.producerId !== account.producerId) return undefined;
	const fetchedAt = Date.parse(cache.fetchedAt);
	if (!Number.isFinite(fetchedAt)) return undefined;
	return { cache, ageMs: Math.max(0, now - fetchedAt) };
}

/* ── the answer ───────────────────────────────────────────────────────────── */

export interface TeamPolicyOptions {
	readonly agentDir?: string;
	readonly ports?: TeamPolicyPorts;
	/** Ask the server even when the cache is fresh: at start, and when sync names another version. */
	readonly refresh?: boolean;
	readonly signal?: AbortSignal;
}

/**
 * The team policy this machine is held to, asking the server at most once an
 * hour.
 *
 * Answers rather than throws, like `relayPlan`: the worst outcome available to
 * a caller is the machine's own `policies.json`, which is where it started.
 */
export async function teamPolicy(options: TeamPolicyOptions = {}): Promise<TeamPolicyState> {
	const agentDir = options.agentDir ?? getAgentDir();
	const path = teamPolicyCachePath(agentDir);
	const now = options.ports?.now?.() ?? Date.now();
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) {
		return { policy: undefined, freshness: "signed-out" };
	}

	const held = usableCache(account, path, now);
	if (options.refresh !== true && held !== undefined && held.ageMs <= TEAM_POLICY_TTL_MS) {
		return { policy: held.cache.policy, freshness: "cache", checkedAt: held.cache.fetchedAt };
	}

	const ports = options.ports ?? { fetch: globalThis.fetch.bind(globalThis) };
	const answer = await fetchTeamPolicy(ports, { server: account.server, token: account.token }, options.signal);
	if (answer.kind === "policy") {
		const fetchedAt = new Date(now).toISOString();
		writeTeamPolicyCache(
			{ server: account.server, producerId: account.producerId, fetchedAt, policy: answer.policy },
			path,
		);
		return { policy: answer.policy, freshness: "server", checkedAt: fetchedAt };
	}
	if (answer.kind === "none") {
		/* THE ONE THING THAT DROPS A COPY. The server said there is nothing to
		   apply — nothing published, no team, or consent not given — which is a
		   statement, not a failure. */
		clearTeamPolicyCache(path);
		return {
			policy: undefined,
			freshness: "none",
			...(answer.awaitingConsentFor === undefined ? {} : { awaitingConsentFor: answer.awaitingConsentFor }),
		};
	}
	if (answer.kind === "signed_out") {
		markRelaySignInExpired(account.token, relayAccountPath(agentDir), new Date(now));
		clearTeamPolicyCache(path);
		return { policy: undefined, freshness: "signed-out" };
	}

	/* UNREACHABLE KEEPS WHAT IT HAS, FOREVER. Dropping a ceiling because a
	   request failed would raise it, which is the one direction this layer may
	   never move. */
	return held === undefined
		? { policy: undefined, freshness: "offline", note: answer.note }
		: { policy: held.cache.policy, freshness: "offline", checkedAt: held.cache.fetchedAt, note: answer.note };
}

/**
 * The team policy from the cache alone — no network, no promise.
 *
 * What every ceiling read inside a session and on `queue add` uses: a turn may
 * not wait on an HTTP request, and a policy that is an hour old is the one the
 * member consented to either way. The CLI and the daemon refresh around it.
 */
export function cachedTeamPolicy(agentDir: string = getAgentDir()): TeamPolicy | undefined {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) return undefined;
	return usableCache(account, teamPolicyCachePath(agentDir), Date.now())?.cache.policy;
}

/**
 * Whether the version a sync reply named means this machine should pull again.
 *
 * `null` from the server means "nothing applies to this machine": a copy still
 * held is dropped here rather than at the next hourly pull, because a member
 * who left a team should not keep its ceilings for another hour. Any other
 * number is compared with what is held.
 */
export function shouldRefetch(version: number | null, agentDir: string = getAgentDir()): boolean {
	const held = cachedTeamPolicy(agentDir);
	if (version === null) {
		if (held === undefined) return false;
		clearTeamPolicyCache(teamPolicyCachePath(agentDir));
		return false;
	}
	return held === undefined || held.version !== version;
}

/**
 * The shortest gap between two background pulls in one process.
 *
 * A GUARD AGAINST A TIGHT RETRY LOOP, not a second cache. A pull that fails
 * leaves the version the sync reply named still unmatched, so the next tick
 * would ask again thirty seconds later, and the one after that — the pattern
 * D-57's backoff exists to prevent. It also means a machine adding twenty tasks
 * at once asks once. Five minutes: short enough that a change is not held up,
 * long enough that a failing endpoint is not hammered.
 */
export const TEAM_POLICY_MIN_GAP_MS = 5 * 60 * 1_000;

let lastBackgroundPullAt = 0;

/** For tests: forgets when the last background pull was attempted. */
export function resetTeamPolicyBackoff(): void {
	lastBackgroundPullAt = 0;
}

/**
 * Refreshes the cache without anybody waiting for it.
 *
 * Returns void rather than a promise so no caller can await it by accident —
 * the same shape, and the same reason, as `refreshPlanInBackground`.
 */
export function refreshTeamPolicyInBackground(options: TeamPolicyOptions = {}): void {
	const at = options.ports?.now?.() ?? Date.now();
	if (at - lastBackgroundPullAt < TEAM_POLICY_MIN_GAP_MS) return;
	lastBackgroundPullAt = at;
	try {
		void teamPolicy(options).catch(() => undefined);
	} catch {
		/* An unreadable home directory is not a reason to disturb anything. */
	}
}
