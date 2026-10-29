/**
 * THE MAIN-IS-RED CARD (T22; wave 2 of the redesign, C-d, 30 Oct 2026). Tests fail on the repository's main before any
 * agent ran (E6's `StopView` of kind `red-main`, with `mainRed`), so no change could be shown to work. The task stopped
 * before any agent started, and no plan usage was spent:
 *
 *     ✗ Main is red · cause: 3 tests fail on your main, before any agent ran · not the agents' or Relay's
 *       No agents started, no plan usage spent. Next: allow them, fix main yourself, or make fixing them a task.
 *
 *       command   pnpm test · 7c09d2 · Relay ran it on main in a clean copy · relay log 219
 *       tests/auth.spec.ts › refreshes an expired session
 *       tests/auth.spec.ts › rejects a revoked token
 *       tests/auth.spec.ts › signs out on every device
 *
 *       Allowed failures are written into the blueprint and listed in the proof of every PR that relies on them.
 *
 *     Allow these 3 for scriptonia and continue?
 *     ❯ 1. Allow them and retry       relay snapshot --allow-failing && relay retry 219
 *       2. No, I'll fix main first
 *       3. Why it stopped
 *
 * Allowing runs the stop's own `next` (`relay snapshot --allow-failing`, D-100's amendment, then `relay retry`), so the
 * blueprint names the tests and every later proof lists them. Saying no leaves the task stopped; nothing else changes.
 */

import { taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import {
	type CardChoice,
	type CardContext,
	type CardMenu,
	cutCells,
	fieldRow,
	stepsOfCommand,
	TaskCard,
} from "./task-card.js";

/** The failing tests shown before the rest fold into "… N more" (T00 rule 7: nothing wraps). */
export const RED_MAIN_SHOWN = 5;

/** True when a view is a task stopped because main is red. */
export function isRedMain(view: TaskView): boolean {
	return view.state === "stopped" && view.stop?.kind === "red-main";
}

export class RedMainCard extends TaskCard {
	protected override fits(view: TaskView): boolean {
		return isRedMain(view);
	}

	protected override endWords(view: TaskView): string | undefined {
		return view.state === "queued" || view.state === "running" ? `${view.name} is back in the queue.` : undefined;
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const ref = taskRef(view);
		const failing = view.stop?.mainRed?.failing.length ?? 0;
		const these = failing === 1 ? "this test" : failing > 0 ? `these ${failing}` : "them";
		const next = view.stop?.next ?? `${APP_NAME} snapshot --allow-failing && ${APP_NAME} retry ${ref}`;
		const steps = stepsOfCommand(next);
		const choices: CardChoice[] = [];
		if (steps) {
			choices.push({
				label: "Allow them and retry",
				detail: next,
				action: { kind: "verbs", steps },
				done: `→ ${next}`,
			});
		}
		choices.push({
			label: "No, I'll fix main first",
			recommended: true,
			action: { kind: "later" },
			done: `Left stopped. Once main is green, ${APP_NAME} retry ${ref} runs it again.`,
		});
		choices.push({ label: "Why it stopped", action: { kind: "verbs", steps: [{ verb: "why", args: ref }] } });
		return { title: `Allow ${these} for ${view.repo} and continue?`, choices, escWord: "decide later" };
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const red = view.stop?.mainRed;
		const failing = red?.failing ?? [];
		const count =
			failing.length === 0 ? "tests fail" : failing.length === 1 ? "1 test fails" : `${failing.length} tests fail`;
		const width = context.width;
		const lines = [
			` ${theme.fg("error", "✗")} ${theme.bold(theme.fg("text", "Main is red"))}${theme.fg("text", ` · cause: ${count} on your main, before any agent ran · not the agents' or Relay's`)}`,
			`   ${theme.fg("muted", "No agents started, no plan usage spent. Next: allow them, or fix main yourself.")}`,
			"",
		];
		if (red) {
			const where = [
				red.command,
				red.commit?.slice(0, 7),
				"Relay ran it on main in a clean copy",
				`${APP_NAME} log ${taskRef(view)}`,
			]
				.filter((word) => word)
				.join(" · ");
			lines.push(`   ${fieldRow("command", where, Math.min(width, 99))}`);
		}
		for (const test of failing.slice(0, RED_MAIN_SHOWN))
			lines.push(`   ${theme.fg("text", cutCells(test, width - 4))}`);
		if (failing.length > RED_MAIN_SHOWN) {
			lines.push(
				`   ${theme.fg("dim", `… ${failing.length - RED_MAIN_SHOWN} more · ${APP_NAME} why ${taskRef(view)} lists them all`)}`,
			);
		}
		lines.push(
			"",
			`   ${theme.fg("muted", "Allowed failures are written into the blueprint and listed in the proof of every PR that relies on them.")}`,
		);
		return lines;
	}
}
