/**
 * A QUEUE TASK ON RELAY'S MODELS, AT ITS LIMIT (pricing v5 §7's first switch, "A Free task reaches $0.50: the task
 * stops, work is kept, Relay says why"; D-118).
 *
 * The queue's runner asks `relayTaskLimit` once its session knows its model. For one of Relay's models the attempt's
 * spend limit becomes the plan's (Free $0.50, Pro $5, Team and Enterprise $10, or the person's `credits.taskLimitUsd`),
 * or the task's own when it is lower, and every request says it to the gateway (`x-relay-task-limit-usd`).
 *
 * At the limit, or when the gateway says `task_limit` or `out_of_credits`, the attempt ends WITHOUT an error and with a
 * final stop (`RunResult.stop`, `stopNow`): the supervisor commits what the session did on the task's own branch and
 * checks it like any attempt, so a change that already passes is proven, and one that does not is parked with this stop
 * instead of being tried again on more money. The chat's stop card shows the stop: what was spent, where the work is,
 * and the one command that goes on with a higher limit.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskStop } from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../../config.js";
import { cachedPlan, PLAN_LABELS, type RelayPlanName } from "../relay-account/plan.js";
import { isRelayModelProvider, usd } from "./gateway.js";
import {
	isNoTaskLimit,
	oneTaskLimitUsd,
	readTaskLimitSetting,
	TASK_LIMIT_MAX_USD,
	type TaskLimitSetting,
	taskLimitAdjustable,
	taskLimitUsd,
	taskLimitWords,
} from "./limits.js";

/**
 * The spend limit of a task whose session runs on `provider`: undefined unless it is one of Relay's models, else the
 * task's own limit from its stop (`taskLimit`, `Task.relayLimitUsd`, a paid plan only), else the plan's limit (`setting`
 * is `credits.taskLimitUsd`); or `taskBudget` when that is lower.
 */
export function relayTaskLimit(input: {
	provider: string | undefined;
	taskBudget: number | undefined;
	setting?: TaskLimitSetting;
	/** The task's own limit, given from its stop (23 Nov 2026). Free's $0.50 holds whatever it says. */
	taskLimit?: number;
	plan?: RelayPlanName;
	agentDir?: string;
}): number | undefined {
	if (!isRelayModelProvider(input.provider)) return undefined;
	const plan = input.plan ?? cachedPlan(input.agentDir ?? getAgentDir()).plan.plan;
	const own =
		input.taskLimit !== undefined && Number.isFinite(input.taskLimit) && taskLimitAdjustable(plan)
			? oneTaskLimitUsd(input.taskLimit)
			: undefined;
	const limit = own ?? taskLimitUsd(plan, input.setting);
	return input.taskBudget !== undefined && Number.isFinite(input.taskBudget) && input.taskBudget < limit
		? input.taskBudget
		: limit;
}

/**
 * The plan's spend limit on one task for the calls this machine makes (D-118): the plan as last read and the person's
 * `credits.taskLimitUsd` from the global settings. Read from files, at most every 30 s, since every call asks.
 */
export function planTaskLimitUsd(agentDir: string = getAgentDir(), now: number = Date.now()): number {
	const kept = planLimitMemo.get(agentDir);
	if (kept && now - kept.at < 30_000) return kept.limit;
	let setting: TaskLimitSetting | undefined;
	try {
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
			credits?: { taskLimitUsd?: unknown };
		};
		setting = readTaskLimitSetting(settings.credits?.taskLimitUsd);
	} catch {
		setting = undefined;
	}
	const limit = taskLimitUsd(cachedPlan(agentDir, now).plan.plan, setting);
	planLimitMemo.set(agentDir, { at: now, limit });
	return limit;
}

const planLimitMemo = new Map<string, { at: number; limit: number }>();

/** The limit to go on with: twice this one on a plan whose limit is the person's, another $0.50 on Free; at most $100. */
export function higherLimit(limit: number, plan: RelayPlanName): number {
	if (!taskLimitAdjustable(plan) || isNoTaskLimit(limit)) return limit;
	return Math.min(TASK_LIMIT_MAX_USD, Math.max(limit * 2, limit + 1));
}

/**
 * The stop for a task that reached its limit: what was spent, where the work is, and how to go on (23 Nov 2026): on a
 * paid plan, go on with the same limit, raise this task's (twice it, `next`), or take this task's limit off; on Free,
 * go on for another $0.50, which stays Free's limit. Every plan may also run it on the person's own plan.
 */
export function spendLimitStop(input: {
	taskId: string;
	branch: string;
	spent: number;
	limit: number;
	plan: RelayPlanName;
}): TaskStop {
	const { taskId, limit, plan } = input;
	const more = higherLimit(limit, plan);
	const onFree = !taskLimitAdjustable(plan);
	const spent = Math.max(input.spent, 0);
	const own = `run it on your own Claude or ChatGPT plan for nothing (${APP_NAME} agents connects one)`;
	const goOn = onFree
		? `Go on for another ${usd(limit)}, or ${own}. ${PLAN_LABELS.free} stops each task at ${usd(limit)}; Pro and Team can raise it or take it off.`
		: more > limit
			? `Go on with the same limit, raise this task's to ${usd(more)}, or take its limit off; or ${own}.`
			: `Go on with the same limit, or take its limit off; or ${own}.`;
	return {
		cause: `It reached its ${taskLimitWords(limit)} spend limit on Relay's models${onFree ? ` (${PLAN_LABELS.free})` : ""} after ${usd(spent)}. Nothing past the limit was charged, and its work is kept on ${input.branch}. ${goOn}`,
		whose: "you",
		kind: "spend-limit",
		// `relay retry --limit` gives this task its own limit (23 Nov 2026; it set every task's before). `relay queue budget`
		// cannot: a task's budget above the plan's limit is never used on Relay's models.
		next:
			onFree || more <= limit
				? `${APP_NAME} retry ${taskId}`
				: `${APP_NAME} retry ${taskId} --limit ${more.toFixed(2)}`,
		branch: input.branch,
		limit: { usd: limit, adjustable: !onFree },
	};
}

/**
 * The stop for a try that used what this run of the queue let it spend (`relay queue run --spend-cap`), when that is lower
 * than the task's own limit (25 Nov 2026: it was told as "It reached its $5.00 spend limit … after $0.47", naming the
 * task's limit while the run's cap was what stopped it). No spend-limit keys: raising the task's limit would not help.
 */
export function runCapStop(input: { taskId: string; branch: string; spent: number; limit: number }): TaskStop {
	const spent = Math.max(input.spent, 0);
	return {
		cause: `It used the ${usd(input.limit)} this run of the queue could spend on it (${usd(spent)} spent; ${APP_NAME} queue run --spend-cap). Nothing past that was charged, and its work is kept on ${input.branch}. Run the queue again with a higher --spend-cap to go on.`,
		whose: "you",
		next: `${APP_NAME} retry ${input.taskId}`,
		branch: input.branch,
	};
}

/**
 * Which limit stopped a try on Relay's models, and its stop: the gateway's task limit or the task's own limit when it was
 * reached, else this run's cap when that is lower (`runCapStop`).
 */
export function limitStopFor(input: {
	taskId: string;
	branch: string;
	plan: RelayPlanName;
	spent: number;
	/** The limit this try was held to: the task's, or less when the run's cap left less. */
	tryLimit: number;
	/** The task's own limit (the plan's, or the person's for this task). */
	taskLimit: number;
	/** The gateway said the task reached its limit. */
	gatewaySaid: boolean;
}): TaskStop {
	const taskWide = Math.max(input.tryLimit, input.taskLimit);
	const byThisRun = !input.gatewaySaid && input.tryLimit < taskWide && input.spent < taskWide;
	return byThisRun
		? runCapStop({ taskId: input.taskId, branch: input.branch, spent: input.spent, limit: input.tryLimit })
		: spendLimitStop({
				taskId: input.taskId,
				branch: input.branch,
				spent: input.spent,
				limit: taskWide,
				plan: input.plan,
			});
}

/** The stop for a task whose credits ran out while it worked: nothing charged past zero, the work kept. */
export function outOfCreditsStop(input: {
	taskId: string;
	branch: string;
	/** When the month's credits refill, when the gateway said. */
	refillsOn?: string;
}): TaskStop {
	return {
		cause: `You're out of credits, so Relay's models paused. Nothing was charged past zero, and its work is kept on ${input.branch}.${input.refillsOn ? ` Credits refill on ${input.refillsOn}.` : ""} Top up and go on, or run it on your own Claude or ChatGPT plan for nothing (${APP_NAME} agents connects one).`,
		whose: "you",
		kind: "out-of-credits",
		next: `${APP_NAME} topup && ${APP_NAME} retry ${input.taskId}`,
		branch: input.branch,
	};
}
