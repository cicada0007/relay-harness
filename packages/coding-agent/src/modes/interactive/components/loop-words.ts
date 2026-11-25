/**
 * THE ACTIVE LOOP'S SHARED WORDS (TUI craft spec §6, 25 Nov 2026). One fact, one wording, on the board, the done and
 * stopped cards and the agents' rows: a task's state is one glyph and one word at every width, a result says what was
 * checked (never a level), and the checking phase is "Checking the work…". Money, a plan's share, the plan's task rule,
 * the weekly reserve and cloud time are core/plan-usage/words.ts's: this file never says them in its own words.
 */

import type { ArmEnding } from "../../../core/meta/types.js";
import { PLAN_TASK_SHARE_PCT } from "../../../core/plan-usage/budget.js";
import type { TaskView } from "../../../core/tasks/view.js";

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
 * Rewrite 8's first sentence, "Not done: 2 tests still fail after the changes (test_punctuation, test_spaces).", from a
 * stopped task's cause. It reads on after the colon, so a sentence's capital goes (not a name's).
 */
export function notDoneWords(view: TaskView): string {
	const cause = (view.stop?.cause ?? "Relay did not say why").replace(/[.\s]+$/u, "");
	const lead = /^(?:The|A|An|Every|Each|Both|Neither|No|None|Nothing|It|Its|This|All)\b/u.test(cause)
		? `${cause.charAt(0).toLowerCase()}${cause.slice(1)}`
		: cause;
	return `Not done: ${lead}.`;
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
