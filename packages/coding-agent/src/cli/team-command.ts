/**
 * `relay team` (RT07, read-only first; 30 Oct 2026): the team this machine's account is on, from what the machine
 * already asks relayevals.com for.
 *
 *     Scriptonia · Team · October
 *       Seats         10, paid for by Scriptonia · $20/seat yearly, $25 monthly
 *       Sandbox pool  100h this month · 58h 20m used · resets Nov 1   ████████████░░░░░░░░ 58%   10 h per seat, pooled
 *       Team limits   at most 40 turns a task · autonomy verified · members can't loosen these
 *       People        the roster and each person's sandbox use: https://relayevals.com/control/team
 *
 * WHAT IT READS, AND ONLY THAT. The plan answer (`GET /api/plan`: the team's name, its seats and the pool's minutes this
 * month) and the team policy (`GET /api/policy`: the ceilings every member's machine is held to), the two requests a
 * signed-in machine already sends with its bearer token. No new request, nothing about any other person.
 *
 * THE ROSTER IS THE WEB'S, FOR NOW. RT07's per-person table (proven, sandbox used and cap, plan usage %) needs a roster
 * a machine can read with its own token, and relayevals.com has none yet: `/api/teams/:id/members` is a browser
 * session's. So the people line links to the Team page, and `TeamCommandOptions.roster` is where that answer plugs in
 * when it exists; the table it draws is tested with a stand-in. Changing caps, the policy or invites is the web's too:
 * this command never writes anything.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";
import { PLAN_LABELS, type PlanState, relayPlan } from "../core/relay-account/plan.js";
import {
	dollars,
	minutesWords,
	monthName,
	planOffer,
	resetsOn,
	yearAsMonth,
} from "../core/relay-account/plan-catalogue.js";
import { type TeamPolicyState, teamPolicy } from "../core/relay-account/team-policy.js";
import { WIDE } from "./plans-command.js";
import { fold, wrap } from "./terminal-choice.js";

/** One person on the team, as a roster would say it. Every field but the login is optional. */
export interface TeamMember {
	login: string;
	role?: "owner" | "admin" | "member";
	/** Tasks proven this month. */
	proven?: number;
	sandboxUsedMinutes?: number;
	sandboxCapMinutes?: number;
	/** "claude wk 40% · codex wk 22%": their own plans' usage, as their machines last read it. */
	planUsage?: string;
}

/** What `relay team` reaches outside itself, so a test can stand in for each. */
export interface TeamCommandOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	plan?: (options: { refresh: boolean }) => Promise<PlanState>;
	policy?: (options: { refresh: boolean }) => Promise<TeamPolicyState>;
	/** The team's roster, when relayevals.com answers one to a machine; undefined today. */
	roster?: () => Promise<TeamMember[] | undefined>;
	columns?: number;
}

/** Runs `relay team [--json] [--refresh]`. Returns the process exit code. */
export async function runTeamCommand(args: string[], options: TeamCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" }, refresh: { type: "boolean" } },
	});
	if (positionals.length > 0) throw new Error(`Usage: ${APP_NAME} team [--json] [--refresh]`);
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const refresh = values.refresh === true;
	const [state, policy, roster] = await Promise.all([
		(options.plan ?? ((o) => relayPlan({ ...o, agentDir })))({ refresh }),
		(options.policy ?? ((o) => teamPolicy({ ...o, agentDir })))({ refresh }),
		(options.roster ?? (async () => undefined))().catch(() => undefined),
	]);
	if (values.json === true) {
		log(JSON.stringify(teamJson(state, policy, roster), null, 2));
		return 0;
	}
	const columns = options.columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined) ?? WIDE;
	for (const line of teamLines({ state, policy, roster, origin: relayServerOrigin(env), width: columns })) log(line);
	return 0;
}

/** Every line `relay team` prints. */
export function teamLines(input: {
	state: PlanState;
	policy: TeamPolicyState;
	roster?: readonly TeamMember[] | undefined;
	origin: string;
	width?: number;
}): string[] {
	const { state, policy, origin } = input;
	const width = input.width ?? WIDE;
	const { plan } = state;
	const teamPage = `${origin}/control/team`;
	if (plan.source !== "team" || plan.team === null) {
		const why =
			state.freshness === "signed-out"
				? `This machine is not signed in to Relay, so it knows of no team. ${APP_NAME} login signs it in.`
				: state.freshness === "offline"
					? `Relay could not be reached, so this machine cannot say which team it is on. ${APP_NAME} team --refresh asks again.`
					: `This account is on no team: its plan is ${PLAN_LABELS[plan.plan]}${plan.source === "trial" ? " (trial)" : ""}.`;
		return [
			...wrap("", why, width),
			...fold(
				"",
				[`A team: ${APP_NAME} upgrade team`, `an invite from a team's owner arrives on ${teamPage}`],
				width,
			),
		];
	}
	const team = plan.team;
	const sandbox = plan.sandbox;
	const month = sandbox ? monthName(sandbox.periodStart) : undefined;
	const lines = [`${team.name} · ${PLAN_LABELS[plan.plan]}${month ? ` · ${month}` : ""}`];
	const row = (label: string, items: string[]) => fold(`  ${label.padEnd(14)}`, items, width);

	const offer = planOffer(plan.plan);
	const perSeatMonth = yearAsMonth(offer);
	const price =
		perSeatMonth !== null && offer.monthMinor !== null
			? `${dollars(perSeatMonth)}/seat yearly, ${dollars(offer.monthMinor)} monthly`
			: "a contract";
	lines.push(...row("Seats", [`${plan.seats ?? "?"}, paid for by ${team.name}`, price]));

	if (sandbox) {
		const reset = resetsOn(sandbox.periodStart);
		const used = sandbox.allowanceMinutes > 0 ? sandbox.usedMinutes / sandbox.allowanceMinutes : 0;
		lines.push(
			...row("Sandbox pool", [
				`${minutesWords(sandbox.allowanceMinutes)} this month`,
				`${minutesWords(sandbox.usedMinutes)} used${reset ? ` · resets ${reset}` : ""}`,
				`${bar(used)} ${Math.round(used * 100)}%`,
				`${minutesWords(offer.sandboxMinutes)} per seat, pooled`,
			]),
		);
	} else {
		lines.push(...row("Sandbox pool", ["not told yet · relayevals.com counts it once the team runs a check"]));
	}

	lines.push(...row("Team limits", policyItems(policy)));

	if (input.roster && input.roster.length > 0) {
		lines.push("", ...rosterLines(input.roster, width));
	} else {
		lines.push(
			...fold(`  ${"People".padEnd(14)}`, ["the roster and each person's sandbox use:", teamPage], width, " "),
		);
	}
	lines.push("", ...fold("  ", ["Change sandbox caps, the team's limits or invite someone:", teamPage], width, " "));
	return lines;
}

/** The ceilings the team set, in the words a member reads, or why there are none. */
function policyItems(policy: TeamPolicyState): string[] {
	if (policy.awaitingConsentFor) {
		return [
			`waiting for your yes to ${policy.awaitingConsentFor}'s limits on relayevals.com`,
			"nothing applies until then",
		];
	}
	const ceilings = policy.policy?.ceilings;
	if (!ceilings) return ["none published · each machine keeps its own (relay policy)"];
	const items: string[] = [];
	if (ceilings.maxTurnsPerTask !== undefined) items.push(`at most ${ceilings.maxTurnsPerTask} turns a task`);
	if (ceilings.autonomy !== undefined) items.push(`autonomy ${ceilings.autonomy}`);
	// Dollars appear only where an API key is in use (decision 4): these hold a key's spend, never a plan's.
	const usd = [
		ceilings.maxUsdPerTask === undefined ? undefined : `${dollars(ceilings.maxUsdPerTask * 100)} a task`,
		ceilings.maxUsdPerDay === undefined ? undefined : `${dollars(ceilings.maxUsdPerDay * 100)} a day`,
		ceilings.maxUsdPerMonth === undefined ? undefined : `${dollars(ceilings.maxUsdPerMonth * 100)} a month`,
	].filter((part): part is string => part !== undefined);
	if (usd.length > 0) items.push(`on an API key: ${usd.join(", ")}`);
	if (items.length === 0) items.push("published, with no ceilings set");
	items.push(`version ${policy.policy?.version ?? "?"}`, "members can't loosen these");
	return items;
}

/** "████████████░░░░░░░░": 20 cells, filled by the share used. */
export function bar(share: number, cells = 20): string {
	const filled = Math.max(0, Math.min(cells, Math.round(share * cells)));
	return `${"█".repeat(filled)}${"░".repeat(cells - filled)}`;
}

/** RT07's people table. The plan-usage column drops first at a narrow width; nothing wraps. */
export function rosterLines(roster: readonly TeamMember[], width: number): string[] {
	const name = Math.max(6, ...roster.map((member) => member.login.length + 1)) + 2;
	const cells = roster.map((member) => {
		const used = member.sandboxUsedMinutes;
		const cap = member.sandboxCapMinutes;
		const share = used !== undefined && cap ? used / cap : undefined;
		return {
			who: `@${member.login}`,
			proven: member.proven === undefined ? "" : String(member.proven),
			sandbox:
				used === undefined
					? ""
					: `${minutesWords(used)}${cap ? ` of ${minutesWords(cap)}` : ""}${share !== undefined && share >= 0.8 ? `  ${Math.round(share * 100)}%` : ""}`,
			usage: member.planUsage ?? "",
		};
	});
	const sandboxWidth = Math.max("sandbox used / cap".length, ...cells.map((cell) => cell.sandbox.length)) + 3;
	const head = {
		who: "person",
		proven: "proven",
		sandbox: "sandbox used / cap",
		usage: "plan usage, % of their own plan",
	};
	const fits = 2 + name + 9 + sandboxWidth + head.usage.length <= width;
	const line = (cell: typeof head) =>
		`  ${cell.who.padEnd(name)}${cell.proven.padStart(6)}   ${fits ? cell.sandbox.padEnd(sandboxWidth) + cell.usage : cell.sandbox}`.trimEnd();
	return [
		line(head),
		...cells.map(line),
		...fold(
			"  ",
			["proven = tasks proven this month", "usage is never shown in dollars", "each person uses their own plan"],
			width,
		),
	];
}

/** The JSON form: the team, its seats and pool, the ceilings, and the roster when there is one. */
export function teamJson(
	state: PlanState,
	policy: TeamPolicyState,
	roster: readonly TeamMember[] | undefined,
): Record<string, unknown> {
	const { plan } = state;
	return {
		team: plan.source === "team" ? plan.team : null,
		plan: plan.plan,
		source: plan.source,
		seats: plan.seats,
		sandbox: plan.sandbox
			? {
					period_start: plan.sandbox.periodStart,
					used_minutes: plan.sandbox.usedMinutes,
					allowance_minutes: plan.sandbox.allowanceMinutes,
					available_minutes: plan.sandbox.availableMinutes,
				}
			: null,
		policy: policy.policy
			? { version: policy.policy.version, team: policy.policy.teamSlug, ceilings: policy.policy.ceilings }
			: null,
		...(policy.awaitingConsentFor ? { awaiting_consent_for: policy.awaitingConsentFor } : {}),
		roster: roster ?? null,
		answer: state.freshness,
	};
}
