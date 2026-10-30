/**
 * THE TEAM'S ROSTER, AS AN ADMIN'S MACHINE ASKS FOR IT (RT07; 30 Oct 2026).
 *
 * `relay team` draws a per-person table (proven this month, cloud used and cap, each person's own plan usage as %),
 * the seats in use, the approvers and the Slack channel. relayevals.com does not answer any of that to a machine yet:
 * its `/api/teams/:id/members` is a browser session's. This file is the machine's side of the request the web has to
 * add, written down so both sides build the same thing:
 *
 *     GET /api/team/roster            Authorization: Bearer <the machine's Relay sign-in>
 *
 *     200  {
 *            "schema": "relay.team.roster/1",
 *            "team":   { "slug": "scriptonia", "name": "scriptonia" },
 *            "you":    { "login": "maya", "role": "admin" },            owner | admin | member
 *            "seats":  { "active": 8, "paid": 10, "billing": "active" },  billing: "active" bills active seats only
 *            "members": [
 *              { "login": "arjun", "role": "member",
 *                "proven_this_month": 41,
 *                "cloud_used_minutes": 1920, "cloud_cap_minutes": 2400,
 *                "plan_usage": [ { "provider": "claude", "week_pct": 66 }, { "provider": "codex", "week_pct": 38 } ],
 *                "joined_at": "2026-10-22T09:00:00Z",
 *                "cap_alert_at": "2026-10-30T10:14:00Z" } ],          when the 80% alert went to the admins and Slack
 *            "approvers": [ { "paths": "payments/**", "login": "maya" } ],
 *            "slack": { "channel": "#relay", "sends": ["proven", "stopped", "questions", "requests to you", "80% cloud alerts"] }
 *          }
 *     403  the person is on the team but not an admin: the roster is an admin's
 *     404  no such route yet (every server today): `relay team` shows what the plan answer has and links the Team page
 *
 * WHAT IT CARRIES. Logins, counts and percentages an admin can already read on the Team page. Never a task title, a
 * prompt, a path, a diff, a log, a login's credentials or a dollar of anybody's AI usage (usage is % of each person's
 * own plan window, as D-107 reads it). Nothing is sent but the bearer token.
 *
 * IT NEVER COSTS A RUN. Like the plan and the team policy it answers rather than throws, waits five seconds at most,
 * and is asked only by `relay team`; no task, queue or session ever waits on it.
 */

import { VERSION } from "../../config.js";
import { loadRelayAccount, relayAccountPath } from "./store.js";

export const TEAM_ROSTER_PATH = "/api/team/roster";
export const TEAM_ROSTER_SCHEMA = "relay.team.roster/1";

const REQUEST_TIMEOUT_MS = 5_000;

export type TeamRole = "owner" | "admin" | "member";

export interface RosterMember {
	readonly login: string;
	readonly role: TeamRole;
	readonly proven?: number;
	readonly cloudUsedMinutes?: number;
	readonly cloudCapMinutes?: number;
	/** Each provider's weekly window, as that person's machine last read it. */
	readonly planUsage: readonly { provider: string; weekPct: number }[];
	readonly joinedAt?: string;
	/** When the 80% cap alert went out this month, if it did. */
	readonly capAlertAt?: string;
}

export interface TeamRoster {
	readonly team: { readonly slug: string; readonly name: string };
	readonly you: { readonly login: string; readonly role: TeamRole };
	readonly seats?: { readonly active: number; readonly paid: number; readonly billing: "active" | "paid" };
	readonly members: readonly RosterMember[];
	readonly approvers: readonly { readonly paths: string; readonly login: string }[];
	readonly slack?: { readonly channel: string; readonly sends: readonly string[] };
}

export type TeamRosterAnswer =
	| { kind: "roster"; roster: TeamRoster }
	/** Not an admin, signed out, no route yet, or unreachable: `relay team` draws what the plan answer has. */
	| { kind: "none"; why: "not-admin" | "signed-out" | "unavailable" };

/** Asks relayevals.com for the roster with this machine's sign-in. Resolves; never rejects. */
export async function teamRoster(
	options: { agentDir?: string; fetch?: typeof globalThis.fetch } = {},
): Promise<TeamRosterAnswer> {
	const account = loadRelayAccount(relayAccountPath(options.agentDir));
	if (account === undefined || !account.server || !account.token) return { kind: "none", why: "signed-out" };
	const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	try {
		const response = await fetcher(`${account.server.replace(/\/+$/u, "")}${TEAM_ROSTER_PATH}`, {
			method: "GET",
			headers: { authorization: `Bearer ${account.token}`, "x-relay-version": VERSION },
			signal: timeout,
		});
		if (response.status === 403) return { kind: "none", why: "not-admin" };
		if (response.status === 401) return { kind: "none", why: "signed-out" };
		if (!response.ok) return { kind: "none", why: "unavailable" };
		const roster = readRoster(await response.json().catch(() => undefined));
		return roster ? { kind: "roster", roster } : { kind: "none", why: "unavailable" };
	} catch {
		return { kind: "none", why: "unavailable" };
	}
}

/** The answer, read defensively: a field that is not the shape it should be is dropped, never guessed at. */
export function readRoster(value: unknown): TeamRoster | undefined {
	const answer = record(value);
	if (!answer || answer.schema !== TEAM_ROSTER_SCHEMA) return undefined;
	const team = record(answer.team);
	const you = record(answer.you);
	const slug = text(team?.slug);
	const login = text(you?.login);
	const role = roleOf(you?.role);
	if (!slug || !login || !role) return undefined;
	const seats = record(answer.seats);
	const active = count(seats?.active);
	const paid = count(seats?.paid);
	const slack = record(answer.slack);
	const channel = text(slack?.channel);
	return {
		team: { slug, name: text(team?.name) ?? slug },
		you: { login, role },
		...(active !== undefined && paid !== undefined
			? { seats: { active, paid, billing: seats?.billing === "active" ? "active" : "paid" } }
			: {}),
		members: list(answer.members).flatMap((each): RosterMember[] => {
			const member = record(each);
			const name = text(member?.login);
			if (!member || !name) return [];
			const proven = count(member.proven_this_month);
			const used = count(member.cloud_used_minutes);
			const cap = count(member.cloud_cap_minutes);
			const joinedAt = text(member.joined_at);
			const capAlertAt = text(member.cap_alert_at);
			return [
				{
					login: name,
					role: roleOf(member.role) ?? "member",
					...(proven !== undefined ? { proven } : {}),
					...(used !== undefined ? { cloudUsedMinutes: used } : {}),
					...(cap !== undefined ? { cloudCapMinutes: cap } : {}),
					planUsage: list(member.plan_usage).flatMap((usage) => {
						const row = record(usage);
						const provider = text(row?.provider);
						const pct =
							typeof row?.week_pct === "number" && Number.isFinite(row.week_pct) ? row.week_pct : undefined;
						return provider && pct !== undefined ? [{ provider, weekPct: pct }] : [];
					}),
					...(joinedAt ? { joinedAt } : {}),
					...(capAlertAt ? { capAlertAt } : {}),
				},
			];
		}),
		approvers: list(answer.approvers).flatMap((each) => {
			const row = record(each);
			const paths = text(row?.paths);
			const who = text(row?.login);
			return paths && who ? [{ paths, login: who }] : [];
		}),
		...(channel
			? {
					slack: {
						channel,
						sends: list(slack?.sends).flatMap((each) => (text(each) ? [text(each) as string] : [])),
					},
				}
			: {}),
	};
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined;
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function roleOf(value: unknown): TeamRole | undefined {
	return value === "owner" || value === "admin" || value === "member" ? value : undefined;
}
