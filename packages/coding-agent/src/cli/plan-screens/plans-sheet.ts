/**
 * RT01, `relay plans`, as the canvas draws it (30 Oct 2026):
 *
 *     ● You're on Free · this month so far · resets Nov 1
 *
 *         tasks at once     1 at a time
 *         cloud             ████████░░░░░░ 9 of 15 min used   6 min left · after that, tasks run on this laptop
 *
 *                                 Free  ← you   Pro                       Team                    Enterprise
 *       tasks at once             1             up to 6                   up to 6 per seat        custom
 *       …
 *       price (yearly · monthly)  $0            $12 · $15                 $20 · $25 per seat      custom
 *
 *       In every plan: sandboxes · Relay runs the proof · 0 tests changed check · honest stops · never buys usage
 *
 *     ╭──────────────────────────────────────────────────────────────╮
 *     │ ❯ 1. Upgrade          same as relay upgrade · checkout opens … │
 *     │   2. Stay on Free                                              │
 *     ╰──────────────────────────────────────────────────────────────╯
 *     acme-app · main · enter upgrade · esc close          claude 5h 34% · wk 52%  │  codex …  │  cloud 6m
 *
 * THE LAYOUT IS THE CANVAS'S; THE ROWS ARE THE PLANS'. `plansScreen` draws a `PlansSheet` exactly as RT01 lays it out,
 * colours by role included. What goes in the rows is data: `plansSheet` fills them from the server's answer for this
 * machine and from the four plans as relayevals.com defines them (`PLAN_LIMITS`, `PLAN_OFFERS`), never from the
 * canvas's sample, so a row the plans don't have is a row this screen doesn't print (the founder decides plans, the web
 * enforces them; this only shows them).
 *
 * At a narrow terminal (T00 rule 7) the comparison's columns drop from the right, never the plan you are on, and a line
 * says which went; the box and the status line take the terminal's width.
 */

import { APP_NAME } from "../../config.js";
import type { PlanUsage } from "../../core/plan-usage/types.js";
import { cloudTimeLeftWords, cloudTimeShown } from "../../core/plan-usage/words.js";
import { PLAN_LABELS, type PlanLimits, type PlanState } from "../../core/relay-account/plan.js";
import {
	dollars,
	minutesAsHours,
	minutesWords,
	PLAN_OFFERS,
	type PlanOffer,
	resetsOn,
	yearAsMonth,
} from "../../core/relay-account/plan-catalogue.js";
import { freshnessLines } from "../plan-command.js";
import { fold } from "../terminal-choice.js";
import {
	type BoxChoice,
	bar,
	box,
	choiceLines,
	type Line,
	type Run,
	run,
	statusLine,
	trimEnd,
	usageWords,
	width,
} from "./paint.js";

/** One row of "this month so far": a label and its value. */
export interface SheetRow {
	label: string;
	value: Line;
}

/** Everything RT01 shows, as data. */
export interface PlansSheet {
	/** "Free": the plan this machine is on. */
	plan: string;
	/** The quiet words after it: "this month so far", "resets Nov 1". */
	about: string[];
	/** Anything a person must know about the answer itself (couldn't reach Relay, not signed in). */
	notes: string[];
	rows: SheetRow[];
	/** The comparison's columns, left to right; `you` marks the plan this machine is on. */
	plans: { label: string; you: boolean }[];
	/** The comparison's rows: a label and one cell per plan. */
	table: { label: string; cells: Line[] }[];
	/** "In every plan: …". */
	everyPlan: string[];
	/** The choice under it, at a terminal with a person; none on a paid plan. */
	choices: BoxChoice[];
	/** What a script (or a paid plan) gets in place of the choice. */
	footer: string[];
	/** The status line: where (repository, branch) and keys on the left; plan usage and cloud time on the right. */
	where: string[];
	usage: string[];
}

/** The columns RT01's choice details start at, inside the box. */
const PLANS_DETAIL_AT = 22;
/** The label column of "this month so far". */
const ROW_LABEL = 18;

/** The keys under RT01's choice, by what Enter would do. */
export function plansKeys(choices: readonly BoxChoice[], selected: number): string[] {
	const label = choices[selected]?.label ?? "";
	const verb = /^Upgrade/u.test(label) ? "upgrade" : (label.split(" ")[0] ?? "choose").toLowerCase();
	return [`enter ${verb}`, "esc close"];
}

/** RT01's rows above the choice: the head, this month, the four plans, and "In every plan". */
export function plansBody(sheet: PlansSheet, columns: number, origin?: string): Line[] {
	const lines: Line[] = [[]];
	const about = sheet.about.length > 0 ? [run("dim", ` · ${sheet.about.join(" · ")}`)] : [];
	lines.push([run("green", "●"), run("text", " You're on "), run("white", sheet.plan), ...about]);
	for (const note of sheet.notes)
		for (const each of fold("  ", note.split(" "), columns, " ")) lines.push([run("dim", each)]);
	if (sheet.rows.length > 0) {
		lines.push([]);
		for (const row of sheet.rows) lines.push(...sheetRow(row, columns));
	}
	lines.push([], ...comparison(sheet, columns, origin));
	lines.push([]);
	for (const each of fold("  In every plan: ", sheet.everyPlan, columns)) {
		lines.push([run("text", each.slice(0, 2)), run("dim", each.slice(2))]);
	}
	return lines.map(trimEnd);
}

/**
 * One row of "this month so far": "    cloud             ████░░ 9 of 15 min used   6 min left · …". A row too wide for the
 * terminal moves its quiet tail under the value, folded at " · ", so nothing wraps.
 */
function sheetRow(row: SheetRow, columns: number): Line[] {
	const indent = 4 + ROW_LABEL;
	const head: Run[] = [
		run("text", "    "),
		run("white", row.label),
		run("text", " ".repeat(Math.max(1, ROW_LABEL - row.label.length))),
	];
	const whole: Line = [...head, ...row.value];
	if (width(whole) <= columns) return [whole];
	const last = row.value[row.value.length - 1];
	if (!last || last.role !== "dim" || row.value.length < 2) return [whole];
	const value = trimEnd(row.value.slice(0, -1));
	return [
		[...head, ...value],
		...fold(" ".repeat(indent), last.text.split(" · "), columns).map(
			(each): Line => [run("text", each.slice(0, indent)), run("dim", each.slice(indent))],
		),
	];
}

/** The whole of RT01 for one selection: the body, the boxed choice and the status line, or the footer. */
export function plansScreen(sheet: PlansSheet, columns: number, selected = 0, origin?: string): Line[] {
	return [...plansBody(sheet, columns, origin), ...plansChoice(sheet, columns, selected)];
}

/** The boxed choice and the status line under it, or the footer when there is no choice. */
export function plansChoice(sheet: PlansSheet, columns: number, selected = 0): Line[] {
	if (sheet.choices.length === 0) return sheet.footer.map((line) => [run("text", line)]);
	return [
		[],
		...box(choiceLines(sheet.choices, selected, columns - 4, { detailAt: PLANS_DETAIL_AT }), columns, "green").map(
			trimEnd,
		),
		statusLine(plansKeys(sheet.choices, selected), sheet.usage, columns, sheet.where),
	];
}

/* ── the comparison ───────────────────────────────────────────────────────── */

/** Even widths, as the canvas sets its columns: the widest cell plus the gap, rounded up to an even column. */
const even = (n: number) => n + (n % 2);

function comparison(sheet: PlansSheet, columns: number, origin?: string): Line[] {
	const labelWidth = even(Math.max(0, ...sheet.table.map((row) => row.label.length)) + 2);
	const all = sheet.plans.map((plan, index) => {
		const head: Run[] = [run("white", plan.label), ...(plan.you ? [run("text", "  "), run("green", "← you")] : [])];
		const cells = sheet.table.map((row) => row.cells[index] ?? []);
		const natural = Math.max(width(head), ...cells.map(width));
		return { plan, index, head, cells, natural, width: even(natural + 3) };
	});
	const shown = [...all];
	const total = () =>
		2 +
		labelWidth +
		shown.reduce((sum, column, i) => sum + (i === shown.length - 1 ? column.natural : column.width), 0);
	while (total() > columns && shown.length > 1) {
		const drop = [...shown].reverse().find((column) => !column.plan.you);
		if (!drop) break;
		shown.splice(shown.indexOf(drop), 1);
	}
	const line = (label: Line, cells: Line[]): Line => {
		const out: Run[] = [run("text", "  "), ...label, run("text", " ".repeat(Math.max(0, labelWidth - width(label))))];
		cells.forEach((cell, i) => {
			out.push(...cell);
			if (i < cells.length - 1) out.push(run("text", " ".repeat(Math.max(1, (shown[i]?.width ?? 0) - width(cell)))));
		});
		return trimEnd(out);
	};
	const lines: Line[] = [
		line(
			[],
			shown.map((column) => column.head),
		),
	];
	sheet.table.forEach((row, r) => {
		lines.push(
			line(
				[run("dim", row.label)],
				shown.map((column) => column.cells[r] ?? []),
			),
		);
	});
	const dropped = all.filter((column) => !shown.includes(column)).map((column) => column.plan.label);
	if (dropped.length > 0) {
		lines.push([
			run("text", "  "),
			run(
				"dim",
				`${dropped.join(" and ")}: a wider terminal shows ${dropped.length === 1 ? "it" : "them"}, or ${(origin ?? "https://relayevals.com").replace(/^https?:\/\//u, "")}/pricing`,
			),
		]);
	}
	return lines;
}

/* ── from the plans as they are ───────────────────────────────────────────── */

/** "9 of 15 min used", "48m of 5h used": an amount of cloud time against its allowance. */
export function amountWords(used: number, total: number): string {
	return used < 60 && total < 60
		? `${Math.round(used)} of ${Math.round(total)} min`
		: `${minutesWords(used)} of ${minutesWords(total)}`;
}

/** "6 min left", "4h 12m left". */
export function leftWords(minutes: number): string {
	return minutes < 60 ? `${Math.max(0, Math.round(minutes))} min left` : `${minutesWords(minutes)} left`;
}

const yes: Line = [run("green", "✓")];
const no: Line = [run("dim", "—")];
const on = (value: boolean): Line => (value ? yes : no);

/** The comparison's rows: what relayevals.com's plans carry (PLAN_LIMITS, PLAN_OFFERS), in RT01's layout. */
export function comparisonRows(offers: readonly PlanOffer[] = PLAN_OFFERS): { label: string; cells: Line[] }[] {
	const queue = (limits: PlanLimits): Line => [
		run("text", limits.queueRepositories === null ? "any number" : `${limits.queueRepositories} repo at a time`),
	];
	const cloud = (offer: PlanOffer): Line =>
		!offer.limits.sandboxChecks
			? no
			: [
					run(
						"text",
						offer.perSeat
							? `${minutesAsHours(offer.sandboxMinutes)}/seat/mo, pooled`
							: `${minutesAsHours(offer.sandboxMinutes)}/mo`,
					),
				];
	return [
		{ label: "queue", cells: offers.map((offer) => queue(offer.limits)) },
		{ label: "unattended runs", cells: offers.map((offer) => on(offer.limits.unattended)) },
		{ label: "a model per task", cells: offers.map((offer) => on(offer.limits.router)) },
		{ label: "cloud time", cells: offers.map(cloud) },
		{ label: "your own runners", cells: offers.map((offer) => on(offer.limits.runners)) },
		{ label: "price (yearly · monthly)", cells: offers.map(priceCell) },
	];
}

/** "$0", "$12 · $15", "$20 · $25 per seat", "custom": Relay's own price, the dollars white. */
export function priceCell(offer: PlanOffer): Line {
	if (offer.monthMinor === 0) return [run("white", "$0")];
	const month = yearAsMonth(offer);
	if (month === null || offer.monthMinor === null) {
		return [run("text", offer.fromYearMinor ? `from ${dollars(offer.fromYearMinor)} a year` : "custom")];
	}
	return [
		run("white", `${dollars(month)} · ${dollars(offer.monthMinor)}`),
		...(offer.perSeat ? [run("text", " per seat")] : []),
	];
}

/** RT01's choice for this machine: Upgrade or stay, on Free and on the trial; nothing on a paid plan. */
export function sheetChoices(state: PlanState): BoxChoice[] {
	const { plan } = state;
	if (state.freshness === "offline" || state.freshness === "grace") return [];
	if (plan.source === "trial") {
		return [
			{ label: "Upgrade", detail: "keep Pro after the trial · checkout opens in your browser" },
			{ label: "Stay on the trial" },
		];
	}
	if (plan.plan !== "free") return [];
	return [
		{ label: "Upgrade", detail: `same as ${APP_NAME} upgrade · checkout opens in your browser` },
		{ label: "Stay on Free" },
	];
}

/** What a script or a paid plan gets in place of the choice: the one command to run next. */
export function sheetFooter(state: PlanState, upgradable: boolean): string[] {
	const { plan } = state;
	if (state.freshness === "offline" || state.freshness === "grace")
		return ["", `Ask again: ${APP_NAME} plans --refresh`];
	if (upgradable) return ["", `Upgrade: ${APP_NAME} upgrade · checkout opens in your browser`];
	if (plan.source === "trial") return ["", `Keep Pro after the trial: ${APP_NAME} upgrade`];
	if (plan.source === "team") return ["", `Your team: ${APP_NAME} team · its owner manages the plan`];
	return ["", `Billing: ${APP_NAME} downgrade · a team: ${APP_NAME} upgrade team`];
}

/** The status line's right side: each provider's plan usage, then the cloud time left this month when it is worth a place. */
export function usageParts(usage: readonly PlanUsage[], state: PlanState): string[] {
	const parts = usage.map(usageWords).filter((part): part is string => part !== undefined);
	const left = state.plan.sandbox?.availableMinutes;
	// §6: cloud time shows only while a cloud run goes or when under an hour is left; a plan sheet runs none.
	if (cloudTimeShown({ leftMinutes: left, cloudRunGoing: false }) && left !== undefined)
		parts.push(cloudTimeLeftWords(left));
	return parts;
}

/** RT01's data for this machine, from the server's answer and the plans as relayevals.com defines them. */
export function plansSheet(
	state: PlanState,
	input: { usage: readonly PlanUsage[]; where: readonly string[]; interactive: boolean },
): PlansSheet {
	const { plan } = state;
	const sandbox = plan.sandbox;
	const reset = sandbox ? resetsOn(sandbox.periodStart) : undefined;
	const about: string[] = [];
	if (plan.source === "trial" && plan.trialEndsAt) about.push(`free trial until ${plan.trialEndsAt.slice(0, 10)}`);
	if (plan.source === "team" && plan.team) about.push(`through ${plan.team.name}`);
	about.push("this month so far", ...(reset ? [`resets ${reset}`] : []));
	const limits = plan.limits;
	const rows: SheetRow[] = [
		{
			label: "queue",
			value: [
				run(
					"text",
					limits.queueRepositories === null
						? "any number of repositories at once"
						: `${limits.queueRepositories} ${limits.queueRepositories === 1 ? "repository" : "repositories"} at a time`,
				),
			],
		},
		{
			label: "unattended runs",
			value: limits.unattended
				? [run("text", "on"), run("text", "   "), run("dim", "runs keep going after the terminal closes")]
				: [run("text", "needs an open terminal")],
		},
		{
			label: "a model per task",
			value: limits.router
				? [run("text", "on"), run("text", "   "), run("dim", "one model plans and reviews, another works")]
				: [run("text", "one model for every task")],
		},
	];
	if (sandbox) {
		const share = sandbox.allowanceMinutes > 0 ? sandbox.usedMinutes / sandbox.allowanceMinutes : 1;
		rows.push({
			label: "cloud",
			value: [
				...bar(share, 14, "dim", "faint"),
				run("text", ` ${amountWords(sandbox.usedMinutes, sandbox.allowanceMinutes)} used`),
				run("text", "   "),
				run("dim", `${leftWords(sandbox.availableMinutes)} · after that, checks run on this laptop`),
			],
		});
	} else {
		rows.push({
			label: "sandbox checks",
			value: [run("text", limits.sandboxChecks ? "in Relay sandboxes" : "on this laptop")],
		});
	}
	if (limits.runners) {
		rows.push({
			label: "your own runners",
			value: [run("text", "on"), run("text", "   "), run("dim", "checks on the runners your blueprint names")],
		});
	}
	const choices = sheetChoices(state);
	return {
		plan: PLAN_LABELS[plan.plan],
		about,
		// An answer up to an hour old is the answer; only a machine that couldn't ask, or isn't signed in, is told so.
		notes: state.freshness === "cache" ? [] : freshnessLines(state),
		rows,
		plans: PLAN_OFFERS.map((offer) => ({ label: offer.label, you: offer.plan === plan.plan })),
		table: comparisonRows(),
		everyPlan: ["sandboxes", "Relay runs the proof", "0 tests changed check", "honest stops", "never buys usage"],
		choices: input.interactive ? choices : [],
		footer: sheetFooter(state, choices.length > 0),
		where: [...input.where],
		usage: usageParts(input.usage, state),
	};
}
