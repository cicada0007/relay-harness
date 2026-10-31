/**
 * RT07, `relay team` (admin), as the canvas draws it (30 Oct 2026):
 *
 *     relay 0.7 · org scriptonia · Team · you are @maya, admin · claude ✓ Claude Max · codex ✓ ChatGPT Pro
 *
 *     scriptonia · Team · October
 *
 *       Seats         8 active of 10 · billed for active seats only · $20/seat yearly
 *       Cloud pool    160h this month · 92h used · resets Nov 1   ████████████░░░░░░░░ 58%   20h per active seat, pooled
 *
 *       person      proven   cloud used / cap       plan usage, % of their own Claude / ChatGPT window
 *       @arjun          41   32h of 40h  80%        claude wk 66% · codex wk 38%     ▲ alert sent to you and #relay · 10:14
 *       …
 *
 *       Policy floor  never: push to main · add packages · read .env · internet   members can't loosen these
 *       Approvers     payments/** needs @maya   Relay routes the PR to you before it can merge
 *       Slack         #relay   proven, stopped, questions, requests to you, 80% cloud alerts
 *
 *     ╭──────────────────────────────────────────────────────────────╮
 *     │ ❯ 1. Change cloud caps     @arjun is at 80% of theirs · …     │
 *     │   2. Edit policy           applies to every member from …     │
 *     │   3. Invite someone        2 seats open · billed only once …  │
 *     ╰──────────────────────────────────────────────────────────────╯
 *     scriptonia · main · enter choose · esc close          claude 5h 12% · wk 40%  │  … │  cloud 16h · pool 68h
 *
 * `teamScreen` draws a `TeamSheet` in RT07's layout and colours; `teamSheet` fills it from what this machine can read:
 * the plan answer (team, seats, the pool's minutes), the team policy (the ceilings members are held to), the roster
 * when relayevals.com answers one (`core/relay-account/team-roster.ts`), and the connected agents.
 */

import { APP_NAME, VERSION } from "../../config.js";
import type { PlanUsage } from "../../core/plan-usage/types.js";
import { PLAN_LABELS, type PlanState } from "../../core/relay-account/plan.js";
import {
	dollars,
	minutesWords,
	monthName,
	planOffer,
	resetsOn,
	yearAsMonth,
} from "../../core/relay-account/plan-catalogue.js";
import type { TeamPolicyState } from "../../core/relay-account/team-policy.js";
import type { RosterMember, TeamRoster } from "../../core/relay-account/team-roster.js";
import { fold } from "../terminal-choice.js";
import {
	type BoxChoice,
	bar,
	box,
	choiceLines,
	cut,
	fitParts,
	type Line,
	type Run,
	run,
	statusLine,
	trimEnd,
	usageWords,
	width,
} from "./paint.js";

/** One person's row in the table. */
export interface PersonRow {
	who: string;
	proven?: number;
	used?: number;
	cap?: number;
	usage: string;
	/** Amber, after the usage: "▲ alert sent to you and #relay · 10:14". */
	alert?: string;
	/** Quiet, after the usage: "joined Oct 22". */
	note?: string;
}

export interface TeamSheet {
	/** The one-line header, quiet. */
	header: string;
	/** "scriptonia" and its quiet words: "Team", "October". */
	title: { name: string; about: string[] };
	/** Seats and the cloud pool. */
	rows: { label: string; value: Line }[];
	/** The people table, when there is a roster. */
	people?: PersonRow[];
	/** Policy floor, approvers, Slack. */
	after: { label: string; value: Line }[];
	/** The admin's menu; none for a member, or when there is no roster to know who is an admin. */
	choices: BoxChoice[];
	/** In place of the menu: where the rest is done. */
	footer: Line[];
	where: string[];
	usage: string[];
}

/** RT07's menu details start here, inside the box. */
const TEAM_DETAIL_AT = 27;
const LABEL = 14;

/**
 * "  Seats         8 active of 10 · …". A row too wide for the terminal puts each part after a three-space gap on its
 * own line under the value, so nothing wraps; a part still too wide is cut.
 */
function labelled(label: string, value: Line, columns = Number.POSITIVE_INFINITY): Line[] {
	const whole = trimEnd([run("text", "  "), run("dim", label.padEnd(LABEL)), ...value]);
	if (width(whole) <= columns) return [whole];
	const parts: Run[][] = [[]];
	for (const each of value) {
		if (each.text === "   ") parts.push([]);
		else (parts[parts.length - 1] as Run[]).push(each);
	}
	const indent = 2 + LABEL;
	return parts
		.filter((part) => part.length > 0)
		.flatMap((part, index) => {
			const lead = run("dim", (index === 0 ? label : "").padEnd(LABEL));
			const line = trimEnd([run("text", "  "), lead, ...part]);
			if (width(line) <= columns || part.length !== 1) return [cut(line, Math.max(indent + 1, columns))];
			// One run of " · " parts: folded under itself.
			const only = part[0] as Run;
			return fold(" ".repeat(indent), only.text.split(" · "), columns).map(
				(each, row): Line => [
					run("text", "  "),
					row === 0 ? lead : run("text", " ".repeat(LABEL)),
					run(only.role, each.slice(indent)),
				],
			);
		});
}

/** The people table: who, proven, cloud used / cap (amber at 80%), plan usage, then any alert or note. */
export function peopleLines(people: readonly PersonRow[], columns = Number.POSITIVE_INFINITY): Line[] {
	const lines = peopleTable(people, { notes: true, usage: true });
	if (lines.every((line) => width(line) <= columns)) return lines;
	// Narrow: the alerts and notes go first, then the plan usage column; who, proven and cloud stay.
	const quieter = peopleTable(people, { notes: false, usage: true });
	if (quieter.every((line) => width(line) <= columns)) return quieter;
	return peopleTable(people, { notes: false, usage: false });
}

function peopleTable(people: readonly PersonRow[], show: { notes: boolean; usage: boolean }): Line[] {
	const whoWidth = Math.max(...people.map((person) => person.who.length), "person".length) + 6;
	/* Nothing used yet reads "0h" beside caps in hours, as the column counts them. */
	const usedWords = (person: PersonRow) =>
		person.used === 0 && (person.cap ?? 0) >= 60 ? "0h" : minutesWords(person.used ?? 0);
	const usedWidth = Math.max(0, ...people.map((person) => (person.used === undefined ? 0 : usedWords(person).length)));
	const cloudCell = (person: PersonRow) => {
		if (person.used === undefined) return "";
		const used = usedWords(person).padStart(usedWidth);
		if (!person.cap) return used;
		const share = person.used / person.cap;
		return `${used} of ${minutesWords(person.cap)}${share >= 0.8 ? `  ${Math.round(share * 100)}%` : ""}`;
	};
	const head = "cloud used / cap";
	const cloudWidth = Math.max(head.length, ...people.map((person) => cloudCell(person).length)) + 7;
	const usageWidth = Math.max(0, ...people.map((person) => person.usage.length)) + 5;
	const lines: Line[] = [
		[
			run("text", "  "),
			run(
				"dim",
				`${"person".padEnd(whoWidth)}proven   ${show.usage ? `${head.padEnd(cloudWidth)}plan usage, % of their own Claude / ChatGPT window` : head}`,
			),
		],
	];
	for (const person of people) {
		const cloud = cloudCell(person);
		const hot = person.used !== undefined && !!person.cap && person.used / person.cap >= 0.8;
		const line: Run[] = [
			run(
				"text",
				`  ${person.who.padEnd(whoWidth)}${person.proven === undefined ? "".padStart(6) : String(person.proven).padStart(6)}   `,
			),
			run(hot ? "amber" : "text", cloud),
			...(show.usage ? [run("text", " ".repeat(cloudWidth - cloud.length)), run("text", person.usage)] : []),
		];
		if (show.notes && show.usage && (person.alert || person.note)) {
			line.push(run("text", " ".repeat(usageWidth - person.usage.length)));
			if (person.alert) line.push(run("amber", person.alert));
			else if (person.note) line.push(run("dim", person.note));
		}
		lines.push(trimEnd(line));
	}
	return lines;
}

/** Every line of RT07 above the menu. */
export function teamBody(sheet: TeamSheet, columns: number): Line[] {
	const lines: Line[] = [
		[run("dim", fitParts(sheet.header.split(" · "), columns))],
		[],
		[run("white", sheet.title.name), run("dim", ` · ${sheet.title.about.join(" · ")}`)],
		[],
	];
	for (const row of sheet.rows) lines.push(...labelled(row.label, row.value, columns));
	if (sheet.people && sheet.people.length > 0) {
		lines.push([], ...peopleLines(sheet.people, columns));
		lines.push(
			...fold(
				"  ",
				["proven = tasks proven this month", "usage is never shown in dollars", "each person uses their own plan"],
				columns,
			).map((each): Line => [run("text", "  "), run("dim", each.slice(2))]),
		);
	}
	if (sheet.after.length > 0) {
		lines.push([]);
		for (const row of sheet.after) lines.push(...labelled(row.label, row.value, columns));
	}
	return lines.map((line) => (width(line) > columns ? cut(line, columns) : line));
}

/** The menu in its box and the status line, or the footer for somebody who is not an admin. */
export function teamMenu(sheet: TeamSheet, columns: number, selected = 0): Line[] {
	// Decision 13: a member, or no roster, still gets the status line under the footer, without keys.
	const status = statusLine([], sheet.usage, columns, sheet.where);
	if (sheet.choices.length === 0) return [...(sheet.footer.length > 0 ? [[], ...sheet.footer] : []), status];
	return [
		[],
		...box(choiceLines(sheet.choices, selected, columns - 4, { detailAt: TEAM_DETAIL_AT }), columns, "green").map(
			trimEnd,
		),
		statusLine(["enter choose", "esc close"], sheet.usage, columns, sheet.where),
	];
}

export function teamScreen(sheet: TeamSheet, columns: number, selected = 0): Line[] {
	return [...teamBody(sheet, columns), ...teamMenu(sheet, columns, selected)];
}

/* ── from what this machine can read ──────────────────────────────────────── */

/** "10:14", in the machine's own time. */
function clock(iso: string): string | undefined {
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return undefined;
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The person's row: their numbers, the alert sent this month, or "joined Oct 22" for somebody new this month. */
export function personRow(member: RosterMember, periodStart: string | undefined, channel?: string): PersonRow {
	const usage = member.planUsage.map((each) => `${each.provider} wk ${Math.round(each.weekPct)}%`).join(" · ");
	const alertAt = member.capAlertAt ? clock(member.capAlertAt) : undefined;
	const joined = member.joinedAt ? Date.parse(member.joinedAt) : Number.NaN;
	const since = periodStart ? Date.parse(periodStart) : Number.NaN;
	const newThisMonth = Number.isFinite(joined) && Number.isFinite(since) && joined >= since;
	const joinedDate = new Date(joined);
	return {
		who: `@${member.login}`,
		...(member.proven !== undefined ? { proven: member.proven } : {}),
		...(member.cloudUsedMinutes !== undefined ? { used: member.cloudUsedMinutes } : {}),
		...(member.cloudCapMinutes !== undefined ? { cap: member.cloudCapMinutes } : {}),
		usage,
		...(alertAt ? { alert: `▲ alert sent to you${channel ? ` and ${channel}` : ""} · ${alertAt}` } : {}),
		...(!alertAt && newThisMonth ? { note: `joined ${MONTHS[joinedDate.getMonth()]} ${joinedDate.getDate()}` } : {}),
	};
}

/** The ceilings the team set, as RT07's policy floor, or why there are none. */
function floorWords(policy: TeamPolicyState): { value: string; note?: string } | undefined {
	if (policy.awaitingConsentFor)
		return { value: `waiting for your yes to ${policy.awaitingConsentFor}'s limits on relayevals.com` };
	const ceilings = policy.policy?.ceilings;
	if (!ceilings) return undefined;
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
	if (items.length === 0) return undefined;
	return { value: items.join(" · "), note: "members can't loosen these" };
}

export interface TeamSheetInput {
	state: PlanState;
	policy: TeamPolicyState;
	roster?: TeamRoster | undefined;
	/** "claude ✓ Claude Max": each connected agent, as `relay agents` reads it. */
	agents: readonly string[];
	usage: readonly PlanUsage[];
	where: readonly string[];
	origin: string;
	/** Whether a person is at the terminal, to be offered the menu. */
	interactive: boolean;
	/** The terminal's width, for the lines a link ends. */
	columns?: number;
}

/** RT07's data for this machine. Undefined when the account is on no team (the caller says so in words). */
export function teamSheet(input: TeamSheetInput): TeamSheet | undefined {
	const { state, policy, roster } = input;
	const plan = state.plan;
	if (plan.source !== "team" || plan.team === null) return undefined;
	const sandbox = plan.sandbox;
	const offer = planOffer(plan.plan);
	const teamName = roster?.team.name ?? plan.team.name;
	const admin = roster && (roster.you.role === "admin" || roster.you.role === "owner") ? roster.you : undefined;
	const version = VERSION.split(".").slice(0, 2).join(".");
	const header = [
		`relay ${version}`,
		`org ${plan.team.slug}`,
		PLAN_LABELS[plan.plan],
		...(roster ? [`you are @${roster.you.login}${roster.you.role === "member" ? "" : `, ${roster.you.role}`}`] : []),
		...input.agents,
	].join(" · ");
	const month = sandbox ? monthName(sandbox.periodStart) : undefined;

	const perSeatMonth = yearAsMonth(offer);
	const price = perSeatMonth !== null ? `${dollars(perSeatMonth)}/seat yearly` : "a contract";
	const seats = roster?.seats;
	const rows: TeamSheet["rows"] = [
		{
			label: "Seats",
			value: seats
				? [
						run("white", `${seats.active} active of ${seats.paid}`),
						run("text", ` · ${seats.billing === "active" ? "billed for active seats only · " : ""}${price}`),
					]
				: [run("white", `${plan.seats ?? "?"}`), run("text", ` · paid for by ${teamName} · ${price}`)],
		},
	];
	if (sandbox) {
		const reset = resetsOn(sandbox.periodStart);
		const share = sandbox.allowanceMinutes > 0 ? sandbox.usedMinutes / sandbox.allowanceMinutes : 0;
		rows.push({
			label: "Cloud pool",
			value: [
				run("white", `${minutesWords(sandbox.allowanceMinutes)} this month`),
				run("text", ` · ${minutesWords(sandbox.usedMinutes)} used${reset ? ` · resets ${reset}` : ""}`),
				run("text", "   "),
				...bar(share, 20, "white", "dim"),
				run("text", ` ${Math.round(share * 100)}%`),
				run("text", "   "),
				run(
					"dim",
					`${minutesWords(offer.sandboxMinutes)} per ${seats?.billing === "active" ? "active " : ""}seat, pooled`,
				),
			],
		});
	}

	const after: TeamSheet["after"] = [];
	const floor = floorWords(policy);
	if (floor) {
		after.push({
			label: "Policy floor",
			value: [run("text", floor.value), ...(floor.note ? [run("text", "   "), run("dim", floor.note)] : [])],
		});
	}
	if (roster && roster.approvers.length > 0) {
		const you = roster.you.login;
		const words = roster.approvers.map((each) => `${each.paths} needs @${each.login}`).join(" · ");
		after.push({
			label: "Approvers",
			value: [
				run("text", words),
				...(roster.approvers.some((each) => each.login === you)
					? [run("text", "   "), run("dim", "Relay routes the PR to you before it can merge")]
					: []),
			],
		});
	}
	if (roster?.slack) {
		after.push({
			label: "Slack",
			value: [
				run("text", roster.slack.channel),
				...(roster.slack.sends.length > 0 ? [run("text", "   "), run("dim", roster.slack.sends.join(", "))] : []),
			],
		});
	}

	const teamPage = `${input.origin}/control/team`;
	const choices: BoxChoice[] = [];
	if (admin && input.interactive) {
		const hot = roster?.members.find(
			(member) =>
				member.cloudUsedMinutes !== undefined &&
				!!member.cloudCapMinutes &&
				member.cloudUsedMinutes / member.cloudCapMinutes >= 0.8,
		);
		const hotShare = hot ? Math.round(((hot.cloudUsedMinutes ?? 0) / (hot.cloudCapMinutes ?? 1)) * 100) : 0;
		const open = seats ? seats.paid - seats.active : 0;
		choices.push(
			{
				label: "Change cloud caps",
				...(hot
					? {
							detail: `@${hot.login} is at ${hotShare}% of theirs · raise it, or leave it and they move work to their laptop`,
						}
					: {}),
			},
			{ label: "Edit policy", detail: "applies to every member from their next task" },
			{
				label: "Invite someone",
				...(seats
					? {
							detail: `${open} ${open === 1 ? "seat" : "seats"} open${seats.billing === "active" ? " · billed only once they're active" : ""}`,
						}
					: {}),
			},
		);
	}
	// The link is never cut: a person copies it whole, so it moves to its own line when the words and it don't fit.
	const link = (words: string): Line[] =>
		fold("  ", [...words.split(" "), teamPage], input.columns ?? Number.POSITIVE_INFINITY, " ").map(
			(each): Line => [run("text", "  "), run("dim", each.slice(2))],
		);
	const footer: Line[] =
		choices.length > 0
			? []
			: [
					...(roster ? [] : link("The roster and each person's cloud time:")),
					...link("Cloud caps, the policy and invites are on the Team page:"),
				];

	const usage = input.usage.map(usageWords).filter((part): part is string => part !== undefined);
	const mine = roster?.members.find((member) => member.login === roster.you.login);
	const cloud = [
		mine?.cloudCapMinutes !== undefined && mine.cloudUsedMinutes !== undefined
			? `cloud ${minutesWords(Math.max(0, mine.cloudCapMinutes - mine.cloudUsedMinutes))}`
			: undefined,
		sandbox ? `pool ${minutesWords(sandbox.availableMinutes)}` : undefined,
	].filter((part): part is string => part !== undefined);
	if (cloud.length > 0) usage.push(cloud.join(" · "));

	return {
		header,
		title: { name: teamName, about: [PLAN_LABELS[plan.plan], ...(month ? [month] : [])] },
		rows,
		...(roster
			? {
					// K13 (founder, 1 Nov 2026): members by name, never by count; no leaderboard (foundations §11).
					people: [...roster.members]
						.sort((left, right) => left.login.localeCompare(right.login))
						.map((member) => personRow(member, sandbox?.periodStart, roster.slack?.channel)),
				}
			: {}),
		after,
		choices,
		footer,
		where: [...input.where],
		usage,
	};
}

/** Where each menu choice is done: the Team page, which the machine opens. */
export function teamMenuUrl(origin: string, choice: number): string {
	const anchors = ["caps", "policy", "invite"];
	return `${origin}/control/team#${anchors[choice] ?? ""}`;
}

/** What the command says for an account on no team. */
export function noTeamWords(state: PlanState, origin: string): string[] {
	const teamPage = `${origin}/control/team`;
	const why =
		state.freshness === "signed-out"
			? `This machine is not signed in to Relay, so it knows of no team. ${APP_NAME} login signs it in.`
			: state.freshness === "offline"
				? `Relay could not be reached, so this machine cannot say which team it is on. ${APP_NAME} team --refresh asks again.`
				: `This account is on no team: its plan is ${PLAN_LABELS[state.plan.plan]}${state.plan.source === "trial" ? " (trial)" : ""}.`;
	return [why, `A team: ${APP_NAME} upgrade team · an invite from a team's owner arrives on ${teamPage}`];
}
