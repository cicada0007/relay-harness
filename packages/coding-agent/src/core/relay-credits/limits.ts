/**
 * A TASK ON RELAY'S MODELS: ITS SPEND LIMIT, AND ITS ESTIMATE (pricing v5 §2, §3, §7; plan.md phase 4, step 5; D-118).
 *
 * ── THE SPEND LIMIT ──
 *
 * Every task on Relay's models has one, so nobody gets a surprise bill (v5's table, "Spend limit on one task"):
 *
 *     Free         $0.50          fixed: "A Free task reaches $0.50 → the task stops, work is kept, Relay says why"
 *     Pro          $5             adjustable: `credits.taskLimitUsd` in the global settings, "off" for none
 *     Team         $10            adjustable the same way
 *     Enterprise   $10            "set by you": the same setting; $10 until it is set
 *
 * At the limit the task stops cleanly: its session ends at the turn that reached it (the queue's own per-attempt spend
 * limit, `Task.budgets.usd`), its work stays on its branch, and the chat says what was spent, what is kept, and offers
 * to go on with a higher limit. The gateway holds the same limit from `x-relay-task-limit-usd` (gateway.ts).
 *
 * ── THE ESTIMATE ──
 *
 * Before a task on Relay's models starts, Relay says about what it will cost, and asks first only when that is over $1
 * (`credits.askOverUsd`; v5 §3, "Before a task expected to cost more than $1, Relay shows the estimate and asks"). There
 * is one estimate, D-117's `relayTaskEstimateUsd`: calls by difficulty × the context each resends and what each
 * writes (`RELAY_TASK_SHAPES`), at the model's price from the live roster (`GET /api/models`, read by
 * `relay-models/roster.ts`) or the built-in roster's, with the cache counted only where the model caches. The screens
 * show it as a range, half to one and a half times it, and call it an estimate.
 */

import type { RelayPlanName } from "../relay-account/plan.js";

/** v5's spend limit on one task, by plan, in dollars. */
export const TASK_LIMIT_USD: Readonly<Record<RelayPlanName, number>> = {
	free: 0.5,
	pro: 5,
	team: 10,
	enterprise: 10,
};

/** Whether a plan's limit may be changed by the person (Free's may not: v5 lists it as $0.50 only). */
export function taskLimitAdjustable(plan: RelayPlanName): boolean {
	return plan !== "free";
}

/** The most a person may set a task's limit to, so a typo of 5000 is not a surprise bill. */
export const TASK_LIMIT_MAX_USD = 100;

/**
 * NO LIMIT ON A TASK (23 Nov 2026), on a paid plan only: `credits.taskLimitUsd` set to "off", or "no limit" from a task's
 * stop. relayevals.com's gateway has no word for "no limit" on Pro and Team: a call that names none is held to the plan's
 * $5 or $10. It takes any limit up to $10,000 (`taskLimitCents`, `apps/web/lib/models/gateway.ts`), so "no limit" is
 * sent as that, the most it takes, and is said as "no limit". The credits still stop a task at zero.
 */
export const NO_TASK_LIMIT_USD = 10_000;

/** What `credits.taskLimitUsd` may hold: dollars, or "off" for no limit on a paid plan. */
export type TaskLimitSetting = number | "off";

/** `credits.taskLimitUsd` as written: a positive number, or "off"/"none" (any case); anything else is unset. */
export function readTaskLimitSetting(value: unknown): TaskLimitSetting | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
	if (typeof value === "string" && /^(off|none)$/iu.test(value.trim())) return "off";
	return undefined;
}

/** Whether a limit is no limit: the gateway's ceiling, or above it. */
export function isNoTaskLimit(usd: number): boolean {
	return usd >= NO_TASK_LIMIT_USD;
}

/** "$5.00", or "no limit". */
export function taskLimitWords(usd: number): string {
	return isNoTaskLimit(usd) ? "no limit" : `$${Math.max(0, usd).toFixed(2)}`;
}

/**
 * The spend limit for a task on this plan: Free's $0.50, or the person's `credits.taskLimitUsd` on a paid plan (between
 * $0.50 and $100, or "off": no limit, `NO_TASK_LIMIT_USD`), else the plan's own.
 */
export function taskLimitUsd(plan: RelayPlanName, setting?: TaskLimitSetting): number {
	if (!taskLimitAdjustable(plan) || setting === undefined) return TASK_LIMIT_USD[plan];
	if (setting === "off") return NO_TASK_LIMIT_USD;
	if (!Number.isFinite(setting)) return TASK_LIMIT_USD[plan];
	return Math.min(TASK_LIMIT_MAX_USD, Math.max(TASK_LIMIT_USD.free, Math.round(setting * 100) / 100));
}

/**
 * The limit a person gives one task from its stop (`relay retry --limit`, the stop's keys), on a paid plan: between
 * $0.50 and $100, or `NO_TASK_LIMIT_USD` for no limit. It holds for that task only, above the plan's limit too.
 */
export function oneTaskLimitUsd(usd: number): number {
	if (isNoTaskLimit(usd)) return NO_TASK_LIMIT_USD;
	return Math.min(TASK_LIMIT_MAX_USD, Math.max(TASK_LIMIT_USD.free, Math.round(usd * 100) / 100));
}

/**
 * The status line while a task works on Relay's models (23 Nov 2026): what it spent so far against its limit, "task
 * $1.80 of $5", or "task $1.80 · no limit".
 */
export function taskSpendWords(spentUsd: number, limitUsd: number): string {
	const spent = `$${Math.max(0, spentUsd).toFixed(2)}`;
	if (isNoTaskLimit(limitUsd)) return `task ${spent} · no limit`;
	const limit = Number.isInteger(limitUsd) ? `$${limitUsd}` : `$${limitUsd.toFixed(2)}`;
	return `task ${spent} of ${limit}`;
}

/** The default for "ask first when the estimate is over": v5's $1. */
export const ASK_OVER_USD = 1;

/** `credits.askOverUsd` when it is a positive amount, else $1. */
export function askOverUsd(setting?: number): number {
	return setting !== undefined && Number.isFinite(setting) && setting > 0 ? setting : ASK_OVER_USD;
}

/** The estimate as the screens show it: the middle, and a range around it. */
export interface TaskEstimate {
	/** The middle of the range, in dollars. */
	readonly usd: number;
	readonly lowUsd: number;
	readonly highUsd: number;
}

/** The range around one estimate (`relayTaskEstimateUsd`): half of it to one and a half times it. */
export function estimateRange(usd: number): TaskEstimate {
	const round = (amount: number) => Math.round(amount * 100) / 100;
	return { usd: round(usd), lowUsd: round(usd * 0.5), highUsd: round(usd * 1.5) };
}

/** Whether the task asks before it starts: its estimate is over the setting. */
export function asksFirst(estimate: TaskEstimate, setting?: number): boolean {
	return estimate.usd > askOverUsd(setting);
}
