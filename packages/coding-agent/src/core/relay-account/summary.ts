/**
 * Turning an account and a cache into words.
 *
 * Pure: in go two plain records and a number, out come labels and strings. No
 * clock, no disk, no theme, no terminal — which is what lets every line of copy
 * below be pinned by a test rather than eyeballed once and then quietly rotted.
 *
 * THE COPY RULES, which are product decisions and not style preferences:
 *
 *   - A machine with no account says so once, plainly, and stops. It is a fully
 *     supported way to run this agent, not a setup step left undone, so there is
 *     no warning colour, no "action required", and nothing that reads as a nag.
 *   - A free machine is told what it IS, never what it is not. No feature it is
 *     "missing", no comparison, no count of things behind a plan. One neutral line
 *     names relayevals.com/pricing for anyone who wants to go looking, and that is
 *     the entire extent of it.
 *   - Nothing here may claim a capability the agent does not have. The server's
 *     `features` list is real, but every one of them is something relayevals.com
 *     does, not something this CLI does — so it is labelled as such, right next to
 *     the standing fact that the agent runs identically on every plan.
 *   - Old data is labelled old. Never dressed as current, never suppressed.
 */

import { DEFAULT_RELAY_ORIGIN } from "./constants.js";
import type { RelayTeam } from "./entitlements.js";
import type { CachedEntitlements } from "./entitlements-store.js";
import type { RelayAccount } from "./store.js";

export interface RelayAccountStatusRow {
	label: string;
	value: string;
}

export interface RelayAccountStatus {
	rows: RelayAccountStatusRow[];
	/** Calm, factual lines printed under the rows. Never an upsell. */
	notes: string[];
}

/**
 * The ambient origin, passed in rather than read, because this file has no env.
 *
 * It exists so a disagreement can be NAMED. The account's own server is where its
 * token is sent and where every row below came from; RELAY_SERVER is where the next
 * sign-in would go. Silently preferring either one leaves somebody reading a screen
 * about a server they did not think they were on.
 */
export interface RelayAccountContext {
	ambientServer?: string;
	/**
	 * Whether this machine reports what its sessions cost.
	 *
	 * Passed in rather than read here, because this module builds sentences and
	 * does not own settings. Absent means unknown, and an unknown state is
	 * described as the default rather than asserted either way.
	 */
	usageReporting?: boolean;
}

/**
 * Printed in prose, so it keeps the bare host form the sentences already used —
 * scheme stripped, not re-typed, so the host follows the one origin constant.
 */
export const RELAY_PRICING_URL = `${DEFAULT_RELAY_ORIGIN.replace(/^https:\/\//u, "")}/pricing`;

/**
 * The one fact that has to survive every future edit to this file: whatever the
 * rows say, they describe an account, not a capability, and the agent is the same
 * agent either way.
 */
const SAME_ON_EVERY_PLAN = "Relay runs the same on every plan; the CLI never checks a licence.";

/** Extends the agents-view idiom (`12m ago`, `3h ago`) with days for older caches. */
function formatAge(ageMs: number): string {
	const minutes = Math.floor(Math.max(0, ageMs) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 120) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

function cacheAge(cached: CachedEntitlements, nowMs: number): string | undefined {
	const fetchedAt = Date.parse(cached.fetchedAt);
	return Number.isNaN(fetchedAt) ? undefined : formatAge(nowMs - fetchedAt);
}

/** A producer id is 73 characters of hex nobody reads. Show enough to tell two apart. */
export function shortProducerId(producerId: string): string {
	return producerId.length > 24 ? `${producerId.slice(0, 24)}…` : producerId;
}

/** Who this is, as a person would say it. Falls back to the machine when GitHub did not say. */
function describeWho(account: RelayAccount): string {
	return account.githubLogin ?? shortProducerId(account.producerId);
}

function describeTeam(team: RelayTeam): string {
	return `${team.slug} — ${team.plan} plan · ${team.role}`;
}

/** True when at least one team is on something other than the free plan. */
function hasPaidTeam(teams: readonly RelayTeam[]): boolean {
	return teams.some((team) => team.plan !== "free");
}

/**
 * One line when the environment points somewhere other than the account's server.
 *
 * A statement, not a warning: pointing RELAY_SERVER at a staging deployment while
 * signed in to production is a thing people do deliberately. What must not happen
 * is that it goes unsaid — the rows above describe the account's own server, and
 * the token behind them is only ever sent there.
 */
function describeServerDisagreement(account: RelayAccount, ambientServer: string | undefined): string | undefined {
	const ambient = ambientServer?.trim();
	if (!ambient || !account.server || ambient === account.server) return undefined;
	return [
		`This machine is signed in to ${account.server}; RELAY_SERVER points at ${ambient}.`,
		`The rows above came from ${account.server}; a new sign-in would go to ${ambient}.`,
	].join(" ");
}

/**
 * The single value for the onboarding ready step's `relay` row.
 *
 * Short by construction: it sits in a column beside `provider` and `model`, and a
 * row that wraps is a row that makes the summary look like a problem. The age is
 * appended only when the data is genuinely old — straight after a sign-in it never
 * is, so the common case stays a name and a team.
 */
export function summariseRelayAccount(
	account: RelayAccount | undefined,
	cached: CachedEntitlements | undefined,
	nowMs: number,
	staleAfterMs: number,
): string {
	if (!account) return "not signed in";
	const who = describeWho(account);
	if (!cached) return who;

	const [first, ...rest] = cached.teams;
	const team = first ? `${first.slug} (${first.plan})${rest.length > 0 ? ` +${rest.length} more` : ""}` : "no team";

	const fetchedAt = Date.parse(cached.fetchedAt);
	const stale = Number.isNaN(fetchedAt) || nowMs - fetchedAt >= staleAfterMs;
	const age = stale ? cacheAge(cached, nowMs) : undefined;
	return `${who} · ${team}${age ? `, as of ${age}` : ""}`;
}

/**
 * The fuller block `/relay` prints.
 *
 * Every branch ends somewhere calm. There is no state this function can describe
 * that leaves the reader with a task they must do before the agent will work.
 */
export function describeRelayAccount(
	account: RelayAccount | undefined,
	cached: CachedEntitlements | undefined,
	nowMs: number,
	context: RelayAccountContext = {},
): RelayAccountStatus {
	if (!account) {
		return {
			rows: [{ label: "Account", value: "not signed in" }],
			notes: [
				SAME_ON_EVERY_PLAN,
				/* THIS SENTENCE USED TO END "and nothing else", which was true until a
				   signed-in machine began reporting what its sessions cost. A promise
				   in the product that the code has quietly outgrown is worse than no
				   promise, and this is the screen someone reads BEFORE deciding to
				   sign in — which makes it the one place the disclosure has to be. */
				"Signing in records which team this machine belongs to, and reports what each session costs — counts and money only, never your code, file names or prompts.",
				"You can turn that off at any time with /account reporting off.",
				`Sign in with /account login. Plans are listed at ${RELAY_PRICING_URL}.`,
			],
		};
	}

	const rows: RelayAccountStatusRow[] = [
		{ label: "Signed in as", value: describeWho(account) },
		{ label: "Machine", value: shortProducerId(account.producerId) },
		{ label: "Server", value: account.server || "unknown" },
	];
	// Stated, never resolved for them: which of the two the user meant is not
	// something this client can know, and it is not an error either way.
	const elsewhere = describeServerDisagreement(account, context.ambientServer);

	if (!cached) {
		rows.push({ label: "Team", value: "not known on this machine yet" });
		return {
			rows,
			notes: [
				SAME_ON_EVERY_PLAN,
				...(elsewhere ? [elsewhere] : []),
				`Run /account refresh when you are online to fetch it. Plans are listed at ${RELAY_PRICING_URL}.`,
			],
		};
	}

	if (cached.teams.length === 0) {
		rows.push({ label: "Team", value: "none" });
	} else {
		for (const [index, team] of cached.teams.entries()) {
			rows.push({ label: index === 0 ? "Teams" : "", value: describeTeam(team) });
		}
	}

	const age = cacheAge(cached, nowMs);
	rows.push({ label: "Plan data", value: age ? `fetched ${age}` : "fetched at an unknown time" });

	const notes = [SAME_ON_EVERY_PLAN];
	if (elsewhere) notes.push(elsewhere);
	/* Stated on the status screen, not only at sign-in. Somebody who signed in
	   months ago should be able to find out what this machine sends without
	   reading a changelog, and be one command away from stopping it. */
	notes.push(
		context.usageReporting === false
			? "This machine does not report what its sessions cost. /account reporting on turns that back on."
			: "This machine reports what each session costs — counts and money only, never your code, file names or prompts. /account reporting off stops it.",
	);
	if (cached.features.length > 0) {
		// Named as what they are — things the website does for the team — so that no
		// reading of this line suggests the agent behaves differently because of them.
		notes.push(`On relayevals.com this team also gets: ${[...cached.features].sort().join(", ")}.`);
	}
	if (!hasPaidTeam(cached.teams)) {
		// The one pricing line. A statement of where the plans are written down,
		// with no claim about what this machine is missing.
		notes.push(`Plans are listed at ${RELAY_PRICING_URL}.`);
	}
	return { rows, notes };
}
