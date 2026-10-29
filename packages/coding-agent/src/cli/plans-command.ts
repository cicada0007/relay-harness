/**
 * `relay plans` (RT01, R04's third moment; 30 Oct 2026): the plan this machine is on, this month so far, and the four
 * plans side by side, then one quiet choice.
 *
 *     ● You're on Free · this month so far
 *         queue             1 repository at a time
 *         ...
 *                               Free  ← you        Pro          Team                   Enterprise
 *       queue                   1 repo at a time   any number   any number             any number
 *       ...
 *     ❯ 1. Upgrade          same as relay upgrade · checkout opens in your browser
 *       2. Stay on Free
 *
 * QUIET, AND ONLY WHEN ASKED (R04). Nothing else in Relay prints this: it is the answer to a person typing the
 * command. The choice is shown only where a person is at the terminal and there is a plan above theirs to start; a
 * script gets the same lines with the one command to run instead, and `--json` gets the numbers alone.
 *
 * WHAT IT READS. The plan and the month's sandbox minutes are the server's answer (`relayPlan`, the same one `relay
 * plan` prints, at most an hour old); the comparison is `PLAN_LIMITS` and Relay's own prices (`plan-catalogue.ts`); the
 * AI usage line is each person's own Claude and ChatGPT plan as the plan meter last read it (D-107), as %, never
 * dollars. `relay plan` stays as it was, the longer account of the same answer.
 *
 * IT WORKS AT 80 COLUMNS (T00 rule 7). The comparison's columns drop from the right, never the one you are on, and a
 * line says which went; nothing wraps.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import { PlanUsageStore } from "../core/plan-usage/store.js";
import { PLAN_PROVIDERS, type PlanUsage, toPlanUsage } from "../core/plan-usage/types.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";
import {
	describePlan,
	PLAN_LABELS,
	type PlanLimits,
	type PlanState,
	type RelayPlanName,
	relayPlan,
} from "../core/relay-account/plan.js";
import {
	dollars,
	minutesAsHours,
	minutesWords,
	PLAN_OFFERS,
	type PlanOffer,
	resetsOn,
	yearAsMonth,
} from "../core/relay-account/plan-catalogue.js";
import { planUsageFromEnv } from "../modes/interactive/onboarding-agents.js";
import { freshnessLines, planJson, runUpgradeCommand } from "./plan-command.js";
import { personAtTerminal } from "./relay-sign-in-here.js";
import { stdinKeys, type TerminalKeys } from "./relay-sign-in-terminal.js";
import { choiceLines, chooseInTerminal, type TerminalChoice } from "./terminal-choice.js";

/** The width the canvas draws at, and the one a pipe gets. */
export const WIDE = 137;

/** What `relay plans` reaches outside itself, so a test can stand in for each. */
export interface PlansCommandOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	/** Raw output, for the choice redrawn in place. */
	write?: (text: string) => void;
	/** Reads the plan; tests pass a stand-in so nothing is asked over the network. */
	plan?: (options: { refresh: boolean }) => Promise<PlanState>;
	/** Each provider's plan usage, as the meter last read it. */
	usage?: () => PlanUsage[];
	/** Whether a person is at this terminal, to be offered the choice. */
	interactive?: boolean;
	keys?: TerminalKeys;
	columns?: number;
	/** What choosing Upgrade runs: `relay upgrade`, with its own picker. */
	upgrade?: () => Promise<number>;
}

/** Runs `relay plans [--json] [--refresh]`. Returns the process exit code. */
export async function runPlansCommand(args: string[], options: PlansCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" }, refresh: { type: "boolean" } },
	});
	if (positionals.length > 0) throw new Error(`Usage: ${APP_NAME} plans [--json] [--refresh]`);
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const state = await (options.plan ?? ((o) => relayPlan({ ...o, agentDir })))({ refresh: values.refresh === true });
	const usage = (options.usage ?? (() => meterUsage(agentDir, env)))();
	if (values.json === true) {
		log(JSON.stringify(plansJson(state, usage), null, 2));
		return 0;
	}
	const interactive = options.interactive ?? personAtTerminal(env);
	const choices = plansChoices(state);
	const columns = options.columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined) ?? WIDE;
	for (const line of plansLines(state, { usage, width: columns, origin: relayServerOrigin(env) })) log(line);
	if (choices.length === 0 || !interactive) {
		for (const line of plansFooter(state, choices.length > 0)) log(line);
		return 0;
	}
	log("");
	const write = options.write ?? ((text: string) => process.stdout.write(text));
	const picked = await chooseInTerminal(choices, {
		keys: options.keys ?? stdinKeys(),
		write,
		hint: "enter choose · esc close",
	});
	if (picked !== 0) return 0;
	log("");
	return (options.upgrade ?? (() => runUpgradeCommand([])))();
}

/** The choice under the comparison: Upgrade and stay, on Free and on the trial; nothing on a paid plan. */
export function plansChoices(state: PlanState): TerminalChoice[] {
	const { plan } = state;
	// A machine that could not ask may well be paying: it is told how to ask again, not offered Pro.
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
export function plansFooter(state: PlanState, upgradable: boolean): string[] {
	const { plan } = state;
	if (state.freshness === "offline" || state.freshness === "grace") {
		return ["", `Ask again: ${APP_NAME} plans --refresh`];
	}
	if (upgradable) return ["", `Upgrade: ${APP_NAME} upgrade · checkout opens in your browser`];
	if (plan.source === "team") return ["", `Your team: ${APP_NAME} team · its owner manages the plan`];
	return ["", `Billing: ${APP_NAME} downgrade · a team: ${APP_NAME} upgrade team`];
}

/** Every line `relay plans` prints above its choice. */
export function plansLines(
	state: PlanState,
	options: { usage: readonly PlanUsage[]; width?: number; origin?: string; choices?: boolean },
): string[] {
	const width = options.width ?? WIDE;
	const lines = [...currentLines(state, options.usage, width), ""];
	lines.push(...comparisonLines(state.plan.plan, width, options.origin));
	lines.push(
		"",
		...fold(
			"  In every plan: ",
			[
				"the whole agent",
				"sandboxes",
				"Relay runs the proof",
				"0 tests changed check",
				"honest stops",
				"never buys usage",
			],
			width,
		),
	);
	if (options.choices === true) {
		const choices = plansChoices(state);
		if (choices.length > 0) lines.push("", ...choiceLines(choices, 0));
	}
	return lines;
}

/* ── this month ───────────────────────────────────────────────────────────── */

function currentLines(state: PlanState, usage: readonly PlanUsage[], width: number): string[] {
	const { plan } = state;
	const reset = plan.sandbox ? resetsOn(plan.sandbox.periodStart) : undefined;
	const lines = [`● You're on ${describePlan(state)} · this month so far${reset ? ` · resets ${reset}` : ""}`];
	for (const line of freshnessLines(state)) lines.push(`  ${line}`);
	const row = (label: string, text: string) => `    ${label.padEnd(18)}${text}`;
	const limits = plan.limits;
	lines.push(
		row(
			"queue",
			limits.queueRepositories === null
				? "any number of repositories at once"
				: `${limits.queueRepositories} ${limits.queueRepositories === 1 ? "repository" : "repositories"} at a time`,
		),
		row(
			"unattended runs",
			limits.unattended ? "on · runs keep going after the terminal closes" : "needs an open terminal",
		),
		row(
			"a model per task",
			limits.router ? "on · one model plans and reviews, another works" : "one model for every task",
		),
	);
	if (plan.sandbox) {
		const { usedMinutes, allowanceMinutes, availableMinutes } = plan.sandbox;
		lines.push(
			row(
				"sandbox checks",
				`${minutesWords(usedMinutes)} of ${minutesWords(allowanceMinutes)} used · ${minutesWords(availableMinutes)} left · after that, checks run on this laptop`,
			),
		);
	} else {
		lines.push(row("sandbox checks", limits.sandboxChecks ? "in Relay sandboxes" : "on this laptop"));
	}
	if (limits.runners) lines.push(row("your own runners", "on · checks on the runners your blueprint names"));
	const known = usage.filter((each) => each.fiveHourPct !== undefined || each.weekPct !== undefined);
	lines.push(row("AI usage", "your own Claude and ChatGPT plans, as % · Relay never charges for it"));
	if (known.length > 0) {
		lines.push(...fold(" ".repeat(22), known.map(usageWords), width, "  │  "));
	}
	return lines;
}

/** "claude 5h 34% · wk 52%". */
function usageWords(usage: PlanUsage): string {
	const parts = [
		usage.fiveHourPct === undefined ? undefined : `5h ${Math.round(usage.fiveHourPct)}%`,
		usage.weekPct === undefined ? undefined : `wk ${Math.round(usage.weekPct)}%`,
	].filter((part) => part !== undefined);
	return `${usage.provider} ${parts.join(" · ")}`;
}

/* ── the four plans ───────────────────────────────────────────────────────── */

type Feature = { label: string; cell: (offer: PlanOffer) => string };

const yes = (on: boolean) => (on ? "✓" : "—");

const FEATURES: readonly Feature[] = [
	{ label: "queue", cell: (offer) => queueCell(offer.limits) },
	{ label: "unattended runs", cell: (offer) => yes(offer.limits.unattended) },
	{ label: "a model per task", cell: (offer) => yes(offer.limits.router) },
	{
		label: "sandbox checks",
		cell: (offer) =>
			!offer.limits.sandboxChecks
				? "—"
				: offer.perSeat
					? `${minutesAsHours(offer.sandboxMinutes)}/seat/mo, pooled`
					: `${minutesAsHours(offer.sandboxMinutes)}/mo`,
	},
	{ label: "your own runners", cell: (offer) => yes(offer.limits.runners) },
	{ label: "price (yearly · monthly)", cell: priceCell },
];

function queueCell(limits: PlanLimits): string {
	return limits.queueRepositories === null ? "any number" : `${limits.queueRepositories} repo at a time`;
}

/** "$0", "$12 · $15", "$20 · $25 per seat", "from $20k a year": Relay's own price, the only dollars here. */
export function priceCell(offer: PlanOffer): string {
	if (offer.monthMinor === 0) return "$0";
	const month = yearAsMonth(offer);
	if (month === null || offer.monthMinor === null) {
		return offer.fromYearMinor ? `from ${dollars(offer.fromYearMinor)} a year` : "custom";
	}
	return `${dollars(month)} · ${dollars(offer.monthMinor)}${offer.perSeat ? " per seat" : ""}`;
}

/**
 * The comparison table. Columns that do not fit `width` drop from the right, never the plan this machine is on, and
 * the line under it names them.
 */
export function comparisonLines(current: RelayPlanName, width: number, origin?: string): string[] {
	const GAP = 3;
	const labelWidth = Math.max(...FEATURES.map((feature) => feature.label.length)) + GAP;
	const columns = PLAN_OFFERS.map((offer) => {
		const head = offer.plan === current ? `${offer.label}  ← you` : offer.label;
		const cells = FEATURES.map((feature) => feature.cell(offer));
		return { offer, head, cells, width: Math.max(head.length, ...cells.map((cell) => cell.length)) + GAP };
	});
	const shown = [...columns];
	const total = () => 2 + labelWidth + shown.reduce((sum, column) => sum + column.width, 0) - GAP;
	while (total() > width && shown.length > 1) {
		const drop = [...shown].reverse().find((column) => column.offer.plan !== current);
		if (!drop) break;
		shown.splice(shown.indexOf(drop), 1);
	}
	const line = (label: string, cells: string[]) =>
		`  ${label.padEnd(labelWidth)}${cells.map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(shown[index]!.width))).join("")}`.trimEnd();
	const lines = [
		line(
			"",
			shown.map((column) => column.head),
		),
	];
	FEATURES.forEach((feature, row) => {
		lines.push(
			line(
				feature.label,
				shown.map((column) => column.cells[row] ?? ""),
			),
		);
	});
	const dropped = columns.filter((column) => !shown.includes(column)).map((column) => column.offer.label);
	if (dropped.length > 0) {
		lines.push(
			`  ${dropped.join(" and ")}: a wider terminal shows ${dropped.length === 1 ? "it" : "them"}, or ${(origin ?? "https://relayevals.com").replace(/^https?:\/\//u, "")}/pricing`,
		);
	}
	return lines;
}

/* ── shared ───────────────────────────────────────────────────────────────── */

/** Items joined by `separator` after `prefix`, onto as many lines as `width` needs, each later one indented to match. */
export function fold(prefix: string, items: readonly string[], width: number, separator = " · "): string[] {
	const indent = " ".repeat(prefix.length);
	const lines: string[] = [];
	let current = prefix;
	let empty = true;
	for (const item of items) {
		const next = empty ? `${current}${item}` : `${current}${separator}${item}`;
		if (!empty && next.length > width) {
			lines.push(current);
			current = `${indent}${item}`;
		} else {
			current = next;
		}
		empty = false;
	}
	lines.push(current);
	return lines;
}

/** What the plan meter last read of each plan, or the stand-in a capture sets (RELAY_PLAN_USAGE_FAKE). */
export function meterUsage(agentDir: string, env: NodeJS.ProcessEnv): PlanUsage[] {
	let store: PlanUsageStore | undefined;
	try {
		store = new PlanUsageStore(agentDir);
	} catch {
		store = undefined;
	}
	return PLAN_PROVIDERS.flatMap((provider): PlanUsage[] => {
		const fake = planUsageFromEnv(provider, env);
		if (fake) return [fake];
		let reading: ReturnType<PlanUsageStore["latest"]>;
		try {
			reading = store?.latest(provider);
		} catch {
			reading = undefined;
		}
		return reading ? [toPlanUsage(reading)] : [];
	});
}

/** The JSON form: `relay plan --json`'s answer, every plan's limits, minutes and price, and the AI usage %. */
export function plansJson(state: PlanState, usage: readonly PlanUsage[]): Record<string, unknown> {
	return {
		current: planJson(state),
		plans: PLAN_OFFERS.map((offer) => ({
			plan: offer.plan,
			label: PLAN_LABELS[offer.plan],
			limits: {
				queue_repositories: offer.limits.queueRepositories,
				unattended: offer.limits.unattended,
				router: offer.limits.router,
				sandbox_checks: offer.limits.sandboxChecks,
				runners: offer.limits.runners,
			},
			sandbox_minutes: offer.sandboxMinutes,
			per_seat: offer.perSeat,
			...(offer.minSeats ? { min_seats: offer.minSeats } : {}),
			price: {
				currency: "USD",
				month_minor: offer.monthMinor,
				year_minor: offer.yearMinor,
				...(offer.fromYearMinor ? { from_year_minor: offer.fromYearMinor } : {}),
			},
		})),
		ai_usage: usage.map((each) => ({
			provider: each.provider,
			five_hour_pct: each.fiveHourPct ?? null,
			week_pct: each.weekPct ?? null,
		})),
	};
}
