/**
 * P2 · WHAT RELAY EXPECTS BY WHEN (the canvas match, round 2, 31 Oct 2026). The walk-away card's projections, from
 * what the board already holds; each is said only when there is enough to say it:
 *
 *     4 tasks                                   done by ~21:30, with one wait for a limit
 *       claude  5h 34% → ~78% by 21:00 · weekly stays above the 20% you kept
 *       codex   5h 18% → ~30%
 *
 * - **Done by**: how long tasks took here (the median of the finished ones, at least `MIN_FINISHED`), the running ones
 *   less what they have already run, then each queued one after the other, and a task waiting for a limit from its
 *   reset. Rounded up to five minutes and marked "~": it is an estimate.
 * - **Each plan**: its 5-hour reading now, and where it will be at its reset at the rate this repository's running
 *   agents use it (their share of the window over the time they have run). A plan a task waits for says when ("by
 *   21:00") and whether the week keeps the reserve Relay holds back (`PLAN_WEEK_RESERVE_PCT`).
 */

import type { TaskBoard } from "../../../cli/task-verbs.js";
import { PLAN_WEEK_RESERVE_PCT } from "../../../core/plan-usage/budget.js";
import type { PlanProvider, PlanUsage, TaskView } from "../../../core/tasks/view.js";
import { clockAt } from "./race-block.js";
import type { WalkAwayProjection } from "./walk-away.js";

/** Fewer finished tasks than this and Relay does not guess when the board is done. */
export const MIN_FINISHED = 3;
/** A running task is never expected to need less than this. */
const LEAST_LEFT_MS = 5 * 60_000;
/** A rate is only read once the agents have run this long. */
const LEAST_RUN_MS = 2 * 60_000;
const FIVE_MINUTES = 5 * 60_000;

function median(values: number[]): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** "~21:30": rounded up to five minutes. */
function about(at: number): string {
	return `~${clockAt(Math.ceil(at / FIVE_MINUTES) * FIVE_MINUTES)}`;
}

/** When the board is done, from how long tasks took here; undefined without enough finished ones. */
export function doneByWords(views: readonly TaskView[], now: number): string | undefined {
	const took = views.flatMap((view) =>
		(view.state === "proven" || view.state === "stopped") &&
		view.times.startedAt !== undefined &&
		view.times.finishedAt !== undefined &&
		view.times.finishedAt > view.times.startedAt
			? [view.times.finishedAt - view.times.startedAt]
			: [],
	);
	const typical = took.length >= MIN_FINISHED ? median(took) : undefined;
	if (typical === undefined) return undefined;
	let end = now;
	for (const view of views.filter((each) => each.state === "running")) {
		const ran = view.times.startedAt === undefined ? 0 : now - view.times.startedAt;
		end = Math.max(end, now + Math.max(LEAST_LEFT_MS, typical - ran));
	}
	end += views.filter((each) => each.state === "queued").length * typical;
	const waiting = views.filter((view) => view.state === "waiting");
	for (const view of waiting) end = Math.max(end, (view.resumesAt ?? end) + typical);
	if (end === now) return undefined;
	const waits =
		waiting.length === 0 ? "" : `, with ${waiting.length === 1 ? "one wait" : `${waiting.length} waits`} for a limit`;
	return `done by ${about(end)}${waits}`;
}

/** Each plan's 5-hour reading now and at its reset, at the rate the running agents use it. */
export function planWords(
	views: readonly TaskView[],
	usage: readonly PlanUsage[],
	now: number,
): WalkAwayProjection["plans"] {
	const rows: Array<{ provider: string; words: string }> = [];
	for (const reading of usage) {
		const provider = reading.provider as PlanProvider;
		if (reading.fiveHourPct === undefined || reading.resetsAt === undefined || reading.resetsAt <= now) continue;
		let rate = 0;
		let measured = false;
		for (const view of views.filter((each) => each.state === "running")) {
			const ran = view.times.startedAt === undefined ? 0 : now - view.times.startedAt;
			if (ran < LEAST_RUN_MS) continue;
			for (const arm of view.arms) {
				if (arm.ended || arm.plan?.provider !== provider || arm.usage5hPct === undefined) continue;
				rate += arm.usage5hPct / ran;
				measured = true;
			}
		}
		if (!measured) continue;
		const current = Math.round(reading.fiveHourPct);
		const projected = Math.min(100, Math.round(reading.fiveHourPct + rate * (reading.resetsAt - now)));
		const waitedFor = views.some((view) => view.state === "waiting" && view.waitingFor === provider);
		const words = [`5h ${current}% → ~${projected}%${waitedFor ? ` by ${clockAt(reading.resetsAt)}` : ""}`];
		if (waitedFor && reading.weekPct !== undefined) {
			// The week's rise is at most the window's (the week is the larger limit), so this never says it too early.
			const week = reading.weekPct + (projected - reading.fiveHourPct);
			if (week <= 100 - PLAN_WEEK_RESERVE_PCT)
				words.push(`weekly stays above the ${PLAN_WEEK_RESERVE_PCT}% you kept`);
		}
		rows.push({ provider, words: words.join(" · ") });
	}
	return rows.length > 0 ? rows : undefined;
}

/** The card's projections for this board now; undefined when there is nothing it can say. */
export function walkAwayProjection(board: TaskBoard | undefined, now: number): WalkAwayProjection | undefined {
	if (!board) return undefined;
	const doneBy = doneByWords(board.views, now);
	const plans = planWords(board.views, board.planUsage ?? [], now);
	if (!doneBy && !plans) return undefined;
	return { ...(doneBy ? { doneBy } : {}), ...(plans ? { plans } : {}) };
}
