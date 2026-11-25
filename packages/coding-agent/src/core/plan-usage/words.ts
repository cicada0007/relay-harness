/**
 * THE ACTIVE LOOP'S SHARED WORDS FOR MONEY, PLAN SHARE AND CLOUD TIME (tui-craft-spec §6, 25 Nov 2026).
 *
 * One fact, one wording, everywhere: the status line, the board, the cards, the chat and the morning report call these,
 * never a template of their own. Each function returns plain text; the caller colours it.
 *
 *     Money on Relay's models    "$9.55 credits" · "$1.80 of $5 this task" · "$1.80 this task, no limit"
 *     An API key's cost          "$0.42 at list price"
 *     Plan share                 "12% of your Claude 5-hour window" · short "Claude 12% of 5h"
 *     The plan's task rule       "a task pauses at 25% of a 5-hour window" · short "pauses at 25% of 5h"
 *     The weekly reserve         "keeps 20% of each week for you"
 *     Cloud time                 "4h 55m of cloud time left", shown only while a cloud run goes or under an hour is left
 *
 * Never "cap", never "no limit a task", never "wk kept", never "task budget 25%", never "+9%".
 */

import { NO_TASK_LIMIT_USD } from "../relay-credits/limits.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "./budget.js";

/* ── money ────────────────────────────────────────────────────────────────── */

/** "$1.80": an amount spent or held, always with cents. */
export function usdWords(usd: number): string {
	return `$${Math.max(0, usd).toFixed(2)}`;
}

/** "$5", or "$0.50" when there are cents: a limit as the plan names it. */
export function limitUsdWords(usd: number): string {
	const safe = Math.max(0, usd);
	return Number.isInteger(safe) ? `$${safe}` : `$${safe.toFixed(2)}`;
}

/** "$9.55 credits": the balance on Relay's models. */
export function creditsWords(balance: number): string {
	return `${usdWords(balance)} credits`;
}

/** "$1.80 of $5 this task", or "$1.80 this task, no limit" when the person took the limit off. */
export function taskSpendWords(spentUsd: number, limitUsd: number): string {
	const spent = usdWords(spentUsd);
	if (limitUsd >= NO_TASK_LIMIT_USD) return `${spent} this task, no limit`;
	return `${spent} of ${limitUsdWords(limitUsd)} this task`;
}

/**
 * The status line's money on Relay's models: idle "$9.55 credits"; while a task runs, "$1.80 of $5 this task · $9.55
 * credits". Either half alone when only it is known; undefined when neither is.
 */
export function relayMoneyWords(input: {
	task?: { usd: number; limitUsd: number } | undefined;
	balance?: number | undefined;
}): string | undefined {
	const parts = [
		...(input.task ? [taskSpendWords(input.task.usd, input.task.limitUsd)] : []),
		...(input.balance !== undefined ? [creditsWords(input.balance)] : []),
	];
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** "$0.42 at list price": what a chat on an API key cost, priced from the model's list price. */
export function listPriceWords(usd: number): string {
	return `${usd < 10 ? usdWords(usd) : `$${Math.round(usd)}`} at list price`;
}

/* ── plan share (Claude and ChatGPT plans) ────────────────────────────────── */

/**
 * "Claude" or "ChatGPT": the plan's own name for a plan provider ("claude", "codex"); any other agent keeps its own name,
 * capitalised ("gemini" → "Gemini").
 */
export function planName(provider: string): string {
	if (provider === "claude" || provider === "claude-plan") return "Claude";
	if (provider === "codex" || provider === "openai-codex") return "ChatGPT";
	return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/**
 * How a share is said: `about` for an estimate before the work ("~10%"), `underOne` to say a share under 1% as
 * "under 1%" rather than "0%" (a read that used a little).
 */
export interface ShareOptions {
	about?: boolean;
	underOne?: boolean;
}

function pctWords(pct: number, options: ShareOptions = {}): string {
	if (options.underOne && pct < 1) return "under 1%";
	const words = `${Math.round(Math.max(0, pct))}%`;
	return options.about ? `~${words}` : words;
}

/** "12% of your Claude 5-hour window"; an estimate "~10% of your Claude 5-hour window". */
export function planShareWords(provider: string, pct: number, options?: ShareOptions): string {
	return `${pctWords(pct, options)} of your ${planName(provider)} 5-hour window`;
}

/** "Claude 12% of 5h": the short form, for the status line and rows; an estimate "Claude ~10% of 5h". */
export function planShareShortWords(provider: string, pct: number, options?: ShareOptions): string {
	return `${planName(provider)} ${pctWords(pct, options)} of 5h`;
}

/** "~15% of 5h": the short form where the row already names the plan, or before one is chosen. */
export function windowShareShortWords(pct: number, options?: ShareOptions): string {
	return `${pctWords(pct, options)} of 5h`;
}

/** "Claude 8% · ChatGPT 5% of 5h": the short form for several plans, "of 5h" said once. Empty when none is known. */
export function planSharesShortWords(
	shares: ReadonlyArray<readonly [provider: string, pct: number]>,
	options?: ShareOptions,
): string {
	if (shares.length === 0) return "";
	return `${shares.map(([provider, pct]) => `${planName(provider)} ${pctWords(pct, options)}`).join(" · ")} of 5h`;
}

/**
 * "Claude 86% of the week": said in the 5-hour form's place only when the week is what is running out (80% or more
 * and above the 5-hour window's), so the short form never hides a week about to close.
 */
export function planWeekShortWords(provider: string, pct: number): string {
	return `${planName(provider)} ${pctWords(pct)} of the week`;
}

/** Whether the week is what is running out: 80% or more, and above the 5-hour window's share. */
export function weekRunsOut(fiveHourPct: number | undefined, weekPct: number | undefined): boolean {
	return weekPct !== undefined && weekPct >= 80 && (fiveHourPct === undefined || weekPct > fiveHourPct);
}

/**
 * One plan's reading in the short form, as the status line says it: "Claude 12% of 5h", or "Claude 86% of the week"
 * when the week is what is running out. Undefined with no reading.
 */
export function planUsageShortWords(
	provider: string,
	fiveHourPct: number | undefined,
	weekPct: number | undefined,
): string | undefined {
	if (weekRunsOut(fiveHourPct, weekPct)) return planWeekShortWords(provider, weekPct ?? 0);
	if (fiveHourPct !== undefined) return planShareShortWords(provider, fiveHourPct);
	return weekPct === undefined ? undefined : planWeekShortWords(provider, weekPct);
}

/** "a task pauses at 25% of a 5-hour window". */
export function planTaskRuleWords(sharePct: number = PLAN_TASK_SHARE_PCT): string {
	return `a task pauses at ${sharePct}% of a 5-hour window`;
}

/** "pauses at 25% of 5h". */
export function planTaskRuleShortWords(sharePct: number = PLAN_TASK_SHARE_PCT): string {
	return `pauses at ${sharePct}% of 5h`;
}

/** "keeps 20% of each week for you". */
export function weeklyReserveWords(reservePct: number = PLAN_WEEK_RESERVE_PCT): string {
	return `keeps ${reservePct}% of each week for you`;
}

/* ── cloud time ───────────────────────────────────────────────────────────── */

/** "4h 55m", "4h", "42m". */
export function durationWords(minutes: number): string {
	const safe = Math.max(0, Math.round(minutes));
	if (safe < 60) return `${safe}m`;
	const hours = Math.floor(safe / 60);
	const rest = safe % 60;
	return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

/** "4h 55m of cloud time left". */
export function cloudTimeLeftWords(minutes: number): string {
	return `${durationWords(minutes)} of cloud time left`;
}

/** "2h of cloud time": a month's allowance, as the bonus and the plan screens say it. */
export function cloudTimeWords(minutes: number): string {
	return `${durationWords(minutes)} of cloud time`;
}

/** Under this many minutes left, the cloud time shows even with no cloud run going. */
export const CLOUD_TIME_LOW_MINUTES = 60;

/**
 * Whether the cloud time is worth a place on screen: only while a cloud run is going, or when there is some left but
 * less than an hour. A plan with no cloud time, or none left and nothing running there, shows nothing.
 */
export function cloudTimeShown(input: { leftMinutes: number | undefined; cloudRunGoing: boolean }): boolean {
	const left = input.leftMinutes;
	if (left === undefined || !Number.isFinite(left)) return false;
	if (input.cloudRunGoing) return true;
	return left > 0 && left < CLOUD_TIME_LOW_MINUTES;
}
