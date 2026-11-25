/**
 * THE ACTIVE LOOP'S SHARED WORDS (TUI craft spec §6, 25 Nov 2026). One fact, one wording, on the board, the done and
 * stopped cards and the agents' rows: a task's state is one glyph and one word at every width, a result says what was
 * checked (never a level), the checking phase is "Checking the work…", and a plan's share is said in one of two forms.
 * Helpers here are used by home-render.ts, proven-card.ts, stop-card.ts, arm-blocks.ts and task-card-views.ts only.
 */

import type { ArmEnding } from "../../../core/meta/types.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "../../../core/plan-usage/budget.js";
import type { PlanProvider, TaskView } from "../../../core/tasks/view.js";

/** §6 task states, glyph and word: ● working · ✓ done · ? needs you · ✗ stopped · ○ waiting. */
export const STATE_WORDS = {
	working: { glyph: "●", word: "working" },
	done: { glyph: "✓", word: "done" },
	needsYou: { glyph: "?", word: "needs you" },
	stopped: { glyph: "✗", word: "stopped" },
	waiting: { glyph: "○", word: "waiting" },
} as const;

/** §6: the one wording for an agent that said it is done while Relay checks its work. */
export const CHECKING_WORK = "Checking the work…";

/** "Claude", "ChatGPT": a plan as the person knows it. Relay's own agent and others keep their own name. */
export function planName(provider: PlanProvider | string): string {
	if (provider === "claude") return "Claude";
	if (provider === "codex") return "ChatGPT";
	return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** §6 short form, one plan: "Claude 12% of 5h". */
export function shareShort(provider: PlanProvider | string, pct: number): string {
	return `${planName(provider)} ${Math.round(pct)}% of 5h`;
}

/** §6 short form, several plans, "of 5h" said once: "Claude 8% · ChatGPT 5% of 5h". Empty when none is known. */
export function sharesShort(shares: ReadonlyArray<readonly [provider: PlanProvider | string, pct: number]>): string {
	if (shares.length === 0) return "";
	return `${shares.map(([provider, pct]) => `${planName(provider)} ${Math.round(pct)}%`).join(" · ")} of 5h`;
}

/** §6 long form: "12% of your Claude 5-hour window". */
export function shareLong(provider: PlanProvider | string, pct: number): string {
	return `${Math.round(pct)}% of your ${planName(provider)} 5-hour window`;
}

/** §6 the rule: "a task pauses at 25% of a 5-hour window". */
export const PAUSE_RULE = `a task pauses at ${PLAN_TASK_SHARE_PCT}% of a 5-hour window`;
/** §6 the rule, short: "pauses at 25% of 5h". */
export const PAUSE_RULE_SHORT = `pauses at ${PLAN_TASK_SHARE_PCT}% of 5h`;
/** §6 the weekly reserve: "keeps 20% of each week for you". */
export const WEEK_RESERVE = `keeps ${PLAN_WEEK_RESERVE_PCT}% of each week for you`;

/**
 * §6 results, what was checked and never a level: "tests pass", then "your CI passed" once it has. The person's own
 * review is never a gap: it is the next step.
 */
export function checkedWords(view: TaskView): string[] {
	const proof = view.proof;
	const ciPassed = proof?.ci?.state === "passed" || proof?.level === "L2" || proof?.level === "L3";
	return ["tests pass", ...(ciPassed ? ["your CI passed"] : [])];
}

/** "Done · tests pass · ready for your review" (or "· your CI passed · …" once it has): a done task, as every place says it. */
export function doneWords(view: TaskView): string {
	return ["Done", ...checkedWords(view), "ready for your review"].join(" · ");
}

/**
 * How one agent's run ended, in plain words (never the engine's enum): "stopped when codex passed" for a try another
 * one beat, "ran out of time", "paused at 25% of 5h".
 */
export function endingWords(ending: ArmEnding, passedBy?: string): string {
	switch (ending) {
		case "finished":
			return "finished";
		case "stopped-at-budget":
			return `paused at ${PLAN_TASK_SHARE_PCT}% of 5h`;
		case "timed-out":
			return "ran out of time";
		case "failed":
			return "failed";
		case "cancelled":
			return "stopped";
		case "paused":
			return "paused";
		case "superseded":
			return passedBy ? `stopped when ${passedBy} passed` : "stopped when another try passed";
	}
}
