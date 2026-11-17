/**
 * A TASK ON RELAY'S MODELS: ITS SPEND LIMIT, AND ITS ESTIMATE (pricing v5 §2, §3, §7; plan.md phase 4, step 5; D-118).
 *
 * ── THE SPEND LIMIT ──
 *
 * Every task on Relay's models has one, so nobody gets a surprise bill (v5's table, "Spend limit on one task"):
 *
 *     Free         $0.50          fixed: "A Free task reaches $0.50 → the task stops, work is kept, Relay says why"
 *     Pro          $5             adjustable: `credits.taskLimitUsd` in the global settings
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
 * (`credits.askOverUsd`; v5 §3, "Before a task expected to cost more than $1, Relay shows the estimate and asks"). The
 * model is deliberately simple, and the screens call it an estimate. What a task costs is what it READS: every model
 * call sends the whole conversation again, and through Bedrock with no prompt caching that is about 60,000–70,000
 * prompt tokens a call on a long task (a run on qwen3-coder-next, 17 Nov 2026: $3 in 15–20 minutes, $0.15–$0.24 a
 * minute). So:
 *
 *     calls   = by difficulty (easy 6, medium 20, hard 60) × (1 + a quarter for each requirement past the first, at
 *               most 8 counted)
 *     tokens  = calls × 50,000 read (the average as the conversation grows) and calls × 2,500 written
 *     dollars = tokens × the model's price per million (`GET /api/models`, else v5's table)
 *     range   = half of that to one and a half times it
 *
 * An easy task is v5's small task (300,000 read). v5 §8 replaces these guesses with measured calls and prompt tokens per
 * task in week 2; this is the one place to change.
 */

import type { TaskDifficulty } from "../meta/types.js";
import type { RelayPlanName } from "../relay-account/plan.js";
import type { RelayModel, RelayModelTier } from "./models.js";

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
 * The spend limit for a task on this plan: Free's $0.50, or the person's `credits.taskLimitUsd` on a paid plan (between
 * $0.50 and $100), else the plan's own.
 */
export function taskLimitUsd(plan: RelayPlanName, setting?: number): number {
	if (!taskLimitAdjustable(plan) || setting === undefined || !Number.isFinite(setting)) return TASK_LIMIT_USD[plan];
	return Math.min(TASK_LIMIT_MAX_USD, Math.max(TASK_LIMIT_USD.free, Math.round(setting * 100) / 100));
}

/** The default for "ask first when the estimate is over": v5's $1. */
export const ASK_OVER_USD = 1;

/** `credits.askOverUsd` when it is a positive amount, else $1. */
export function askOverUsd(setting?: number): number {
	return setting !== undefined && Number.isFinite(setting) && setting > 0 ? setting : ASK_OVER_USD;
}

/** Prompt tokens a model call sends, on average over a task (no prompt caching through Bedrock), and what it writes. */
export const PROMPT_TOKENS_PER_CALL = 50_000;
export const OUTPUT_TOKENS_PER_CALL = 2_500;

/** Model calls a task of each difficulty takes, before its requirements are counted. */
export const CALLS_BY_DIFFICULTY: Readonly<Record<TaskDifficulty, number>> = { easy: 6, medium: 20, hard: 60 };

export interface TaskEstimate {
	/** The middle of the range, in dollars. */
	readonly usd: number;
	readonly lowUsd: number;
	readonly highUsd: number;
	readonly tokens: { readonly input: number; readonly output: number };
}

/** What a task of this difficulty and this many requirements is likely to cost on `model`. */
export function estimateTask(
	input: { difficulty: TaskDifficulty; requirements: number },
	model: Pick<RelayModel, "inputPerM" | "outputPerM">,
): TaskEstimate {
	const pieces = Math.min(8, Math.max(1, Math.floor(input.requirements)));
	const calls = Math.round(CALLS_BY_DIFFICULTY[input.difficulty] * (1 + 0.25 * (pieces - 1)));
	const tokens = { input: calls * PROMPT_TOKENS_PER_CALL, output: calls * OUTPUT_TOKENS_PER_CALL };
	const usd = (tokens.input * model.inputPerM + tokens.output * model.outputPerM) / 1_000_000;
	const round = (amount: number) => Math.round(amount * 100) / 100;
	return { usd: round(usd), lowUsd: round(usd * 0.5), highUsd: round(usd * 1.5), tokens };
}

/** Whether the task asks before it starts: its estimate is over the setting. */
export function asksFirst(estimate: TaskEstimate, setting?: number): boolean {
	return estimate.usd > askOverUsd(setting);
}

/**
 * The tier a task on Relay's automatic choice is estimated at: small for an easy task, standard otherwise, and large
 * for a hard one where the plan has it (Free has small and standard, v5 §2).
 */
export function autoTier(difficulty: TaskDifficulty, plan: RelayPlanName): RelayModelTier {
	if (difficulty === "easy") return "small";
	if (difficulty === "hard" && plan !== "free") return "large";
	return "standard";
}
