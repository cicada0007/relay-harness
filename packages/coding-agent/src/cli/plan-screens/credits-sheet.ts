/**
 * WHAT A PERSON SEES ABOUT CREDITS (pricing v5's screens, the design canvas "Relay pricing: the customer journey",
 * 17 Nov 2026; D-118). Each screen is data in, lines out, so the chat and the shell commands draw the same words and a
 * test reads them without a terminal:
 *
 *     3 · The bonus lands      bonusLines        "✓ $10.00 of credits added · good for 30 days"
 *     4 · The first task       taskRunRows       "Model   Relay small   about $0.56" / "Limit   stops at $0.50 …"
 *     status line              creditsStatus     "$27.40 credits"
 *     5 · Running low          runningLowLine    one line, said once
 *     6 · At zero              atZeroLines       the task is saved; run on my plan · top up and run it · leave it
 *     7 · Topping up           topUpLines        `relay topup`: the page, the wait, "$25.00 added."
 *     8 · Pro, every month     plansV5Body       `relay plans`: the table, then this month's refill and top-ups
 *
 * The canvas draws a green accent from a design mock; these use the plan screens' own roles (paint.ts), so the theme
 * colours them. Nothing here is shown unless the site sends credits for the account (credits.ts): until launch every
 * screen about credits stays away.
 */

import { APP_NAME } from "../../config.js";
import { cloudTimeWords, creditsWords, usdWords } from "../../core/plan-usage/words.js";
import { PLAN_LABELS, type PlanState, type RelayPlan, type RelayPlanName } from "../../core/relay-account/plan.js";
import {
	dollars,
	minutesWords,
	PLAN_OFFERS,
	TRIAL_DAYS,
	yearAsMonth,
} from "../../core/relay-account/plan-catalogue.js";
import type { RelayCredits, WelcomeBonus } from "../../core/relay-credits/credits.js";
import { usd } from "../../core/relay-credits/gateway.js";
import { isNoTaskLimit, type TaskEstimate } from "../../core/relay-credits/limits.js";
import { type Line, type Run, run, trimEnd, width } from "./paint.js";

/* ── v5's plans, as `relay plans` compares them ───────────────────────────── */

/**
 * v5 §2: what each plan includes every month. Copied from the pricing plan (Pro $12 and Team $15 a seat since 23 Nov
 * 2026, every Relay model on every plan); the site decides and enforces them, and on Pro the person's own column says
 * what the site said this month's credits were (`creditsCell`).
 */
export const V5_MONTHLY: Readonly<
	Record<RelayPlanName, { credits: string; cloud: string; models: string; queue: string; unattended: boolean }>
> = {
	free: { credits: "$1", cloud: "2 h", models: "all", queue: "1", unattended: false },
	pro: { credits: "$12", cloud: "5 h", models: "all", queue: "any number", unattended: true },
	team: {
		credits: "$15 a seat, pooled",
		cloud: "10 h a seat, pooled",
		models: "all",
		queue: "any number",
		unattended: true,
	},
	enterprise: {
		credits: "on contract",
		cloud: "25 h a seat, pooled",
		models: "all",
		queue: "any number",
		unattended: true,
	},
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 17": a day the site named, in UTC; the text itself when it is not a date. */
export function dayWords(value: string): string {
	const at = Date.parse(value);
	if (!Number.isFinite(at)) return value;
	const date = new Date(at);
	return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

/** Whole days from `now` to `value`, at least 0. */
export function daysUntil(value: string, now: number): number | undefined {
	const at = Date.parse(value);
	return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 86_400_000)) : undefined;
}

/* ── 3 · the bonus lands ──────────────────────────────────────────────────── */

/**
 * After sign-in, when the site says this account got the welcome bonus:
 *
 *     ✓ $10.00 of credits added · good for 30 days
 *     ✓ 2h of cloud time this month · every month on Free
 */
export function bonusLines(input: {
	bonus: WelcomeBonus;
	plan: RelayPlanName;
	/** The month's cloud minutes, when the plan has any. */
	cloudMinutes?: number;
	now: number;
}): Line[] {
	const days = input.bonus.expiresAt ? daysUntil(input.bonus.expiresAt, input.now) : 30;
	const lines: Line[] = [
		[
			run("green", "✓"),
			run("text", " "),
			run("white", `${usd(input.bonus.amount)} of credits added`),
			run("dim", ` · good for ${days ?? 30} days`),
		],
	];
	if (input.cloudMinutes && input.cloudMinutes > 0) {
		lines.push([
			run("green", "✓"),
			run("text", ` ${cloudTimeWords(input.cloudMinutes)} this month`),
			run("dim", ` · every month on ${PLAN_LABELS[input.plan]}`),
		]);
	}
	return lines;
}

/* ── the status line ──────────────────────────────────────────────────────── */

/**
 * "$27.40 credits" (tui-craft-spec §6): the balance on Relay's models, as the status line says it beside a task's spend
 * ("$1.80 of $5 this task · $27.40 credits"). The amount is green, amber when running low or at zero. The cloud time is
 * its own segment ("4h 55m of cloud time left"), shown only when it matters.
 */
export function creditsStatus(credits: RelayCredits, low: boolean): Line {
	// creditsWords' two halves, so the amount takes its own colour: "$27.40" + " credits".
	const words = creditsWords(credits.balance);
	const amount = usdWords(credits.balance);
	return [run(low || credits.balance <= 0 ? "amber" : "green", amount), run("dim", words.slice(amount.length))];
}

/* ── 5 · running low ──────────────────────────────────────────────────────── */

/**
 * One line, said once (credits.ts `takeRunningLow`), under the task that took the balance under $1 or 10%:
 *
 *     ● $1.20 of credits left. Your bonus ends in 18 days. relay topup adds from $10; /model switches to your own plan or key.
 */
export function runningLowLine(credits: RelayCredits, now: number): Line {
	const bonusEnd = credits.giftExpiresAt ?? credits.welcome?.expiresAt;
	const ends = bonusEnd && credits.byKind.gift > 0 ? daysUntil(bonusEnd, now) : undefined;
	return [
		run("amber", "●"),
		run("text", " "),
		run("white", `${usd(credits.balance)} of credits left.`),
		...(ends !== undefined ? [run("dim", ` Your bonus ends in ${ends} ${ends === 1 ? "day" : "days"}.`)] : []),
		run("dim", ` ${APP_NAME} topup adds from $10; /model switches to your own plan or key.`),
	];
}

/* ── 6 · at zero ──────────────────────────────────────────────────────────── */

export interface AtZeroInput {
	/** The agent with a plan of its own to run the task on now: "claude" with "Claude", when one is connected. */
	ownPlan?: { agent: string; name: string };
	/** "Dec 17", when the month's credits refill. */
	refillsOn?: string;
	/** Whether the plan has cloud hours (the second ✓ line). */
	cloud: boolean;
	/** On Free, the refill is $1. */
	plan: RelayPlanName;
}

/** The choices at zero, in order: the person's own plan (when there is one), top up and run it, leave it for later. */
export function atZeroChoices(input: AtZeroInput): { id: "own" | "topup" | "later"; label: string; detail?: string }[] {
	return [
		...(input.ownPlan
			? [{ id: "own" as const, label: `Run it on my ${input.ownPlan.name} plan`, detail: "free" }]
			: []),
		{ id: "topup" as const, label: "Top up and run it", detail: "from $10" },
		{ id: "later" as const, label: "Leave it for later" },
	];
}

/**
 * AtZero, as drawn:
 *
 *     ● You're out of credits. Nothing was charged.
 *
 *         ✓ Your own plan or key keeps working
 *         ✓ Checks run on this laptop once your cloud hours are used
 *         ○ Relay's models are paused · $1 refill on Dec 17
 *
 *         Your task is saved. Pick how to run it:
 *       ▸ 1. Run it on my Claude plan        free
 *         2. Top up and run it               from $10
 *         3. Leave it for later
 */
export function atZeroLines(input: AtZeroInput, selected: number): Line[] {
	const refill =
		input.refillsOn !== undefined
			? ` · ${input.plan === "free" ? "$1 refill" : "refill"} on ${dayWords(input.refillsOn)}`
			: "";
	const lines: Line[] = [
		[
			run("amber", "●"),
			run("text", " "),
			run("white", "You're out of credits."),
			run("dim", " Nothing was charged."),
		],
		[],
		[run("text", "    "), run("green", "✓"), run("text", " Your own plan or key keeps working")],
	];
	if (input.cloud) {
		lines.push([
			run("text", "    "),
			run("green", "✓"),
			run("text", " Checks run on this laptop"),
			run("dim", " once your cloud hours are used"),
		]);
	}
	lines.push(
		[run("text", "    "), run("dim", "○"), run("text", " Relay's models are paused"), run("dim", refill)],
		[],
		[run("text", "    "), run("dim", "Your task is saved. Pick how to run it:")],
	);
	const choices = atZeroChoices(input);
	choices.forEach((choice, index) => {
		const head = `${index + 1}. ${choice.label}`;
		const pad = " ".repeat(Math.max(2, 35 - head.length));
		lines.push(
			trimEnd([
				run(index === selected ? "green" : "text", index === selected ? "  ▸ " : "    "),
				run(index === selected ? "white" : "text", head),
				...(choice.detail ? [run("text", pad), run(index === selected ? "text" : "dim", choice.detail)] : []),
			]),
		);
	});
	return lines;
}

/* ── 4 · how the task will run ────────────────────────────────────────────── */

export interface TaskRunInput {
	/** "Relay small". */
	model: string;
	estimate: TaskEstimate;
	limit: number;
	plan: RelayPlanName;
	/** True when the estimate is over the ask threshold and the task waits for a yes. */
	asks: boolean;
	askOver: number;
}

/**
 * FirstTask's rows under the task's title:
 *
 *     Model   Relay small                 about $0.56
 *     Limit   stops at $0.50 a task on Free · your work is kept
 *     Started on its own. Tasks expected over $1 ask first.
 *
 * Over the threshold, the estimate is a range and the last row says it asks ("An estimate, $1.20–$3.60. Start it?").
 */
export function taskRunRows(input: TaskRunInput): Line[] {
	const label = (text: string): Run[] => [run("text", "    "), run("dim", text.padEnd(8))];
	const model = input.model.padEnd(28);
	const { estimate } = input;
	const cost = input.asks ? `${usd(estimate.lowUsd)}–${usd(estimate.highUsd)}` : usd(estimate.usd);
	return [
		[...label("Model"), run("text", model), run("dim", "about "), run(input.asks ? "amber" : "green", cost)],
		isNoTaskLimit(input.limit)
			? [
					...label("Limit"),
					run("text", `none on ${PLAN_LABELS[input.plan]}`),
					run("dim", " · your credits stop it at zero, your work kept"),
				]
			: [
					...label("Limit"),
					run("text", `stops at ${usd(input.limit)} a task on ${PLAN_LABELS[input.plan]}`),
					run("dim", " · your work is kept"),
				],
		[
			run("text", "    "),
			run(
				"dim",
				input.asks
					? `An estimate, from the task's size and the model's price. Over ${usd(input.askOver)}, so Relay asks first.`
					: `Started on its own. Tasks expected over ${dollars(Math.round(input.askOver * 100))} ask first.`,
			),
		],
		// Likely to reach its limit (a long task on Free reaches $0.50 in minutes): said before it starts, with the way out.
		...(estimate.usd > input.limit
			? [
					[
						run("text", "    "),
						run(
							"amber",
							`Likely more than its ${usd(input.limit)} limit: it stops there with its work kept. Your own Claude or ChatGPT plan runs it for nothing.`,
						),
					],
				]
			: []),
	];
}

/* ── 7 · topping up ───────────────────────────────────────────────────────── */

/** `relay topup`'s lines as it goes: the page it opened, the wait, and what arrived. */
export const topUpLines = {
	opening: (page: string): Line => [
		run("text", "Opening "),
		run("white", page.replace(/^https?:\/\//u, "")),
		run("text", " in your browser."),
	],
	/** Added 20 Nov 2026: the browser could not be opened; the link follows on its own line. */
	couldNotOpen: (): Line => [run("text", "Couldn't open a browser. Open this link:")],
	/** No browser here (SSH, CI, no display): why, from `describeNoBrowser`, then the link on its own line. */
	noBrowser: (why: string): Line => [run("text", `${why} Open this link:`)],
	/** The page's full address, alone on its line so it can be copied. */
	link: (page: string): Line => [run("white", page)],
	waiting: (): Line => [
		run("dim", "Waiting for your top-up. Nothing is charged here; the page takes the payment. Ctrl+C stops waiting."),
	],
	added: (amount: number, starting?: string): Line => [
		run("green", "✓"),
		run("text", " "),
		run("white", `${usd(amount)} added.`),
		...(starting ? [run("dim", ` Starting ${starting}.`)] : []),
	],
	timedOut: (minutes: number): Line => [
		run(
			"dim",
			`No top-up arrived in ${minutes} minutes. If you paid, it shows within a minute: ${APP_NAME} plans --refresh.`,
		),
	],
	stopped: (): Line => [run("dim", `Stopped waiting. A top-up made later still arrives: ${APP_NAME} plans shows it.`)],
	noAccount: (): Line => [run("text", `Sign in first, so the credits reach this machine: ${APP_NAME} login`)],
	notOn: (): Line => [run("text", "Credits are not on for your account yet. Your own plan or key keeps working.")],
};

/* ── 8 · `relay plans` ────────────────────────────────────────────────────── */

const DAY_MS = 86_400_000;

/**
 * The day the plan's current month started (fixed 20 Nov 2026): a trial's is the day the trial started, TRIAL_DAYS
 * before it ends, never the 1st of the calendar month; a paid plan's is its billing day, the renewal (or the refill the
 * site named) stepped back by whole months to the last one on or before today, counted in whole UTC days so a renewal
 * later today never makes it a month early. Else the period the site sent with the cloud minutes.
 */
export function planMonthStart(plan: RelayPlan, credits: RelayCredits | undefined, now: number): string | undefined {
	if (plan.source === "trial" && plan.trialEndsAt) {
		const ends = Date.parse(plan.trialEndsAt);
		if (Number.isFinite(ends)) return new Date(ends - TRIAL_DAYS * DAY_MS).toISOString();
	}
	if (plan.plan !== "free") {
		const end = Date.parse(plan.renewsAt ?? credits?.refillsOn ?? "");
		if (Number.isFinite(end) && end > now) {
			const today = utcDay(now);
			for (let back = 1; back <= 24; back++) {
				const start = shiftMonths(new Date(end), -back);
				if (utcDay(start.getTime()) <= today) return start.toISOString();
			}
		}
	}
	return plan.sandbox?.periodStart || undefined;
}

/** The start of the UTC day `at` falls in. */
function utcDay(at: number): number {
	const date = new Date(at);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** The same day `months` months away, held to the month's last day (Jan 31 back from Mar 31 is Feb 28). */
function shiftMonths(date: Date, months: number): Date {
	const year = date.getUTCFullYear();
	const month = date.getUTCMonth() + months;
	const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	return new Date(
		Date.UTC(
			year,
			month,
			Math.min(date.getUTCDate(), last),
			date.getUTCHours(),
			date.getUTCMinutes(),
			date.getUTCSeconds(),
			date.getUTCMilliseconds(),
		),
	);
}

/**
 * The "credits a month" cell: on Pro, for the person on it, what the site said this month included, when it said; else
 * the pricing plan's amount. Team's site amount is the pool, not a seat's, so it is not read here.
 */
function creditsCell(plan: RelayPlanName, youOn: RelayPlanName | undefined, credits: RelayCredits): string {
	const included = credits.includedThisMonth;
	if (plan === "pro" && youOn === "pro" && included > 0) {
		return Number.isInteger(included) ? `$${included}` : usd(included);
	}
	return V5_MONTHLY[plan].credits;
}

/**
 * ProMonth's table: Free, Pro and Team side by side, the plan you are on marked, then this month's refill and top-ups.
 *
 *                           Free          Pro ← you       Team
 *       price               $0            $15 · $12       $25 · $20 a seat
 *       credits a month     $1            $12             $15 a seat, pooled
 *       …
 *
 *     ── Jan 17 · your Pro month started ─────────────────
 *
 *     ✓ Refilled.
 *         This month   $12.00 of credits · 5 h cloud    resets Feb 17 · doesn't roll over
 *         Top-ups      $19.40                          never expires · used last
 */
export function plansV5Body(state: PlanState, credits: RelayCredits, columns: number, now = Date.now()): Line[] {
	const shown: RelayPlanName[] = ["free", "pro", "team"];
	const current = state.plan.plan;
	const youOn = shown.includes(current) ? current : undefined;
	const labelWidth = 20;
	const cellWidth = 16;
	const priceOf = (plan: RelayPlanName): string => {
		const offer = PLAN_OFFERS.find((each) => each.plan === plan);
		if (!offer || offer.monthMinor === null) return "custom";
		if (offer.monthMinor === 0) return "$0";
		const year = yearAsMonth(offer);
		return `${dollars(offer.monthMinor)} · ${year === null ? "" : dollars(year)}${offer.perSeat ? " a seat" : ""}`;
	};
	const rows: { label: string; cells: (plan: RelayPlanName) => Line }[] = [
		{ label: "price", cells: (plan) => [run(plan === youOn ? "green" : "text", priceOf(plan))] },
		{
			label: "credits a month",
			cells: (plan) => [run(plan === youOn ? "green" : "text", creditsCell(plan, youOn, credits))],
		},
		{ label: "cloud a month", cells: (plan) => [run(plan === youOn ? "green" : "text", V5_MONTHLY[plan].cloud)] },
		{ label: "Relay's models", cells: (plan) => [run(plan === youOn ? "green" : "text", V5_MONTHLY[plan].models)] },
		{
			label: "repos in the queue",
			cells: (plan) => [run(plan === youOn ? "green" : "text", V5_MONTHLY[plan].queue)],
		},
		{
			label: "unattended runs",
			cells: (plan) => (V5_MONTHLY[plan].unattended ? [run("green", "✓")] : [run("dim", "no")]),
		},
		{ label: "own plan or key", cells: (plan) => [run(plan === youOn ? "green" : "text", "free")] },
	];
	const line = (label: Run[], cells: Line[]): Line => {
		const out: Run[] = [run("text", "  "), ...label, run("text", " ".repeat(Math.max(1, labelWidth - width(label))))];
		cells.forEach((cell, index) => {
			out.push(...cell);
			if (index < cells.length - 1) out.push(run("text", " ".repeat(Math.max(2, cellWidth - width(cell)))));
		});
		return trimEnd(out);
	};
	const lines: Line[] = [
		line(
			[],
			shown.map((plan) =>
				plan === youOn ? [run("green", `${PLAN_LABELS[plan]} ← you`)] : [run("dim", PLAN_LABELS[plan])],
			),
		),
		...rows.map((row) => line([run("dim", row.label)], shown.map(row.cells))),
		[],
	];
	// This month: when it started and when it resets, from the plan's own dates or the refill the site named.
	const startedAt = planMonthStart(state.plan, credits, now);
	const started = startedAt ? dayWords(startedAt) : undefined;
	const title = started
		? `${started} · your ${PLAN_LABELS[current]} month started`
		: `this month on ${PLAN_LABELS[current]}`;
	const ruleRoom = Math.max(3, Math.min(columns, 110) - title.length - 5);
	lines.push([run("faint", "── "), run("dim", title), run("faint", ` ${"─".repeat(ruleRoom)}`)], []);
	const cloud = state.plan.sandbox ? `${minutesWords(state.plan.sandbox.allowanceMinutes)} cloud` : undefined;
	const resets = credits.refillsOn ? `resets ${dayWords(credits.refillsOn)} · doesn't roll over` : "doesn't roll over";
	if (credits.includedThisMonth > 0) lines.push([run("green", "✓"), run("text", " "), run("white", "Refilled.")]);
	const monthLeft: Run[] = [
		run("green", usd(credits.byKind.monthly)),
		run("text", " of credits"),
		...(cloud ? [run("dim", " · "), run("text", cloud)] : []),
	];
	const topups: Run[] = [run("green", usd(credits.byKind.topup))];
	const gift: Run[] = [run("green", usd(credits.byKind.gift))];
	const row = (label: string, value: Run[], quiet: string): Line => {
		const head: Run[] = [run("text", "    "), run("dim", label.padEnd(13)), ...value];
		return [...head, run("text", " ".repeat(Math.max(3, 52 - width(head)))), run("dim", quiet)];
	};
	lines.push(row("This month", monthLeft, resets));
	if (credits.byKind.gift > 0 || credits.welcome) {
		// The bonus's own end (credits-wire.ts `bonusEndsAt`), never the next credits to end, which are often the month's
		// (20 Nov 2026).
		const end = credits.giftExpiresAt ?? credits.welcome?.expiresAt ?? undefined;
		lines.push(row("Bonus", gift, `${end ? `ends ${dayWords(end)} · ` : ""}used second`));
	}
	lines.push(row("Top-ups", topups, "never expires · used last"));
	return lines;
}
