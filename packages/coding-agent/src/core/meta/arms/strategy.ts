/**
 * HOW AN ARM GOES ABOUT ITS TASK (D-98, amended 25 Oct 2026): the words each strategy the router chooses adds to what
 * the arm is told. The same words reach every harness: Claude Code and Codex in the arm's prompt (`armPrompt`), and
 * Relay's own worker in its brief (`armTask`). relay.arch lists them as prompts (`meta.reproduceFirst`,
 * `meta.planFirst`), so a change to them is a change to Relay that `relay arch` shows.
 *
 * - `reproduce-first`: a failing test that shows the problem, confirmed failing, then the fix, and the test stays in
 *   the change. The verifier (D-99) runs that test on every attempt once it fails on the base commit for the bug.
 * - `plan-first`: a short plan of the change in the arm's own notes (`ARM_NOTES_FILE`), then the work, following it.
 *   The notes are the arm's, not the person's: they are left out of the arm's change, so they never reach the task's
 *   branch or its pull request.
 * - `direct`: nothing added; the arm goes straight to the change.
 */

import type { ArmStrategy } from "../types.js";

/**
 * The arm's own notes, at the root of its copy of the repository. Left out of its change (`worktrees.ts`): what an arm
 * plans is not part of what it hands over.
 */
export const ARM_NOTES_FILE = ".relay/arm-notes.md";

/** What an arm that works test first is told, before it starts (`meta.reproduceFirst` in relay.arch). */
export const REPRODUCE_FIRST_INSTRUCTIONS = `Work test first. Before you change any code, write a test that shows the problem: it must fail now, for the reason this task describes. Run it and confirm that it fails that way. Then make the change, run the test again to see it pass, and run the project's other checks. Leave the test in your change: it is part of the work.`;

/** What an arm that plans first is told, before it starts (`meta.planFirst` in relay.arch). */
export const PLAN_FIRST_INSTRUCTIONS = `Plan first. Before you change any code, write a short plan of the change in your own notes, the file .relay/arm-notes.md at the root of your copy of the repository: what you will change, in which files, and how you will check it, in a few lines. That file is left out of your change. Then follow the plan, and if you change course, write down why in the same file.`;

/** What an arm is told to do first, by its strategy: nothing for `direct`. */
export function strategyText(strategy: ArmStrategy): string {
	switch (strategy) {
		case "reproduce-first":
			return REPRODUCE_FIRST_INSTRUCTIONS;
		case "plan-first":
			return PLAN_FIRST_INSTRUCTIONS;
		default:
			return "";
	}
}
