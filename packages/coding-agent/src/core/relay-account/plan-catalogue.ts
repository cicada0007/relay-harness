/**
 * THE FOUR PLANS SIDE BY SIDE, as `relay plans` and `relay upgrade` print them (RT01, RT03; 30 Oct 2026).
 *
 * What each plan lets the agent do is `PLAN_LIMITS` in plan.ts, which the gates already enforce; this file adds only
 * what a person compares plans by: Relay's own price and the sandbox minutes each plan carries.
 *
 * ── COPIED, NOT DECIDED HERE ──
 *
 * Every number below is relayevals.com's, copied as it stands on 30 Oct 2026:
 *
 *     prices          apps/web/lib/billing/pricing.ts   PRICE_MINOR, ENTERPRISE_FROM_YEAR_MINOR
 *     minutes, seats  apps/web/lib/billing/plans.ts     SANDBOX_MINUTES, TEAM_MIN_SEATS, TRIAL_DAYS
 *
 * The web is where they are decided, and Polar is where they are charged. A price changes there first, and then here in
 * the same week, or `relay plans` quotes a number the checkout page does not. Nothing in the agent computes a charge
 * from these: they are words on a screen, and the checkout page states the price it takes. For the plan a machine is
 * actually on, the server's own answer (`plan.sandbox`) is what is shown, never this table.
 *
 * ── THE ONLY DOLLARS ──
 *
 * These are Relay's own prices, the only dollars the terminal shows about a plan (R04). AI usage is never priced here:
 * it is each person's own Claude or ChatGPT plan, shown as a % of its windows.
 */

import { PLAN_LABELS, PLAN_LIMITS, type PlanLimits, type RelayPlanName } from "./plan.js";

/** One plan as the comparison shows it. */
export interface PlanOffer {
	readonly plan: RelayPlanName;
	readonly label: string;
	readonly limits: PlanLimits;
	/** Per person, or per seat when `perSeat`, in US cents. Null for a contract (Enterprise). */
	readonly monthMinor: number | null;
	readonly yearMinor: number | null;
	/** Where a contract starts, a year, in US cents (Enterprise only). */
	readonly fromYearMinor?: number;
	readonly perSeat: boolean;
	/** The fewest seats a team buys. */
	readonly minSeats?: number;
	/** Sandbox minutes a month: per person, or per seat and pooled across the team when `perSeat`. */
	readonly sandboxMinutes: number;
}

/** The free trial: Pro, once per account, no card. */
export const TRIAL_DAYS = 14;

export const PLAN_OFFERS: readonly PlanOffer[] = [
	{
		plan: "free",
		label: PLAN_LABELS.free,
		limits: PLAN_LIMITS.free,
		monthMinor: 0,
		yearMinor: 0,
		perSeat: false,
		sandboxMinutes: 0,
	},
	{
		plan: "pro",
		label: PLAN_LABELS.pro,
		limits: PLAN_LIMITS.pro,
		monthMinor: 1_500,
		yearMinor: 14_400,
		perSeat: false,
		sandboxMinutes: 300,
	},
	{
		plan: "team",
		label: PLAN_LABELS.team,
		limits: PLAN_LIMITS.team,
		monthMinor: 2_500,
		yearMinor: 24_000,
		perSeat: true,
		minSeats: 2,
		sandboxMinutes: 600,
	},
	{
		plan: "enterprise",
		label: PLAN_LABELS.enterprise,
		limits: PLAN_LIMITS.enterprise,
		monthMinor: null,
		yearMinor: null,
		fromYearMinor: 2_000_000,
		perSeat: true,
		sandboxMinutes: 1_500,
	},
];

export function planOffer(plan: RelayPlanName): PlanOffer {
	return PLAN_OFFERS.find((offer) => offer.plan === plan) ?? (PLAN_OFFERS[0] as PlanOffer);
}

/** "$12", "$15", "$144", "$20k": whole dollars, and thousands as k. */
export function dollars(minor: number): string {
	const whole = minor / 100;
	if (whole >= 1_000 && whole % 1_000 === 0) return `$${whole / 1_000}k`;
	return Number.isInteger(whole) ? `$${whole}` : `$${whole.toFixed(2)}`;
}

/** A yearly price as a month of it: $144 a year is $12 a month. */
export function yearAsMonth(offer: PlanOffer): number | null {
	return offer.yearMinor === null ? null : offer.yearMinor / 12;
}

/** "5 h", "10 h", "25 h", "90 min": minutes the way the plans are compared. */
export function minutesAsHours(minutes: number): string {
	if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} h`;
	return `${minutes} min`;
}

/** "48m", "2h 05m", "160h": an amount of sandbox time used or left. */
export function minutesWords(minutes: number): string {
	const safe = Math.max(0, Math.round(minutes));
	if (safe < 60) return `${safe}m`;
	const hours = Math.floor(safe / 60);
	const rest = safe % 60;
	return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 1": the day a month that started on `periodStart` resets, in UTC as the service counts it. */
export function resetsOn(periodStart: string): string | undefined {
	const start = Date.parse(periodStart);
	if (!Number.isFinite(start)) return undefined;
	const date = new Date(start);
	const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
	return `${MONTHS[next.getUTCMonth()]} ${next.getUTCDate()}`;
}

/** "October": the month a period started on, in UTC. */
export function monthName(periodStart: string): string | undefined {
	const start = Date.parse(periodStart);
	if (!Number.isFinite(start)) return undefined;
	return new Date(start).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
}
