/**
 * THE MAIN-IS-RED CARD (T22; wave 2 of the redesign, C-d, 30 Oct 2026; drawn as the canvas draws it, 30 Oct 2026).
 * Tests fail on the repository's main before any agent ran (E6's `StopView` of kind `red-main`, with `mainRed`), so no
 * change could be shown to work. The task stopped before any agent started, and no plan usage was spent:
 *
 *     ✗ Snapshot      rebuild stopped at test · the lockfile changed in a41e1c → 7c09d2
 *
 *         install    44s   ✓
 *         test       63s   ✗   pnpm test · 7c09d2 · exit 1 · 118 passed · 3 failed   Relay ran it on main in a clean …
 *         build      ·    skipped
 *
 *     ✗ Main is red · cause: 3 tests fail on your main, before any agent ran · not the agents' or Relay's
 *       No agents started, no plan usage spent. Next: allow them, fix main yourself, or make fixing them a task.
 *
 *       tests/auth.spec.ts › refreshes an expired session          TypeError: cookies() is not a function
 *       tests/auth.spec.ts › rejects a revoked token               same error
 *
 *       Allowed failures are written into the blueprint and listed in the proof of every PR that relies on them.
 *       ? needs your answer: "Allow these 3 for scriptonia and continue?"  bell sent · your other tasks keep running
 *
 *     ? Allow these 3 for scriptonia and continue?   y allow   N stop, I'll fix main   t make fixing them a task first
 *
 * y runs the stop's own `next` (`relay snapshot --allow-failing`, D-100's amendment, then `relay retry`), so the
 * blueprint names the tests and every later proof lists them. N (the default) leaves the task stopped. t puts the
 * failing tests in the prompt as a task to send. "bell sent", not "bell + phone sent" (decision 11).
 */

import { taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { pad } from "./card-frame.js";
import { type CardChoice, type CardContext, type CardMenu, ChatCard, cutCells, stepsOfCommand } from "./chat-card.js";

/** The failing tests shown before the rest fold into "… N more" (T00 rule 7: nothing wraps). */
export const RED_MAIN_SHOWN = 5;

/** The error column of the failing tests, as T22 draws it. */
const ERROR_COLUMN = 59;

/** True when a view is a task stopped because main is red. */
export function isRedMain(view: TaskView): boolean {
	return view.state === "stopped" && view.stop?.kind === "red-main";
}

/** "these 3", "this test", "them". */
function these(view: TaskView): string {
	const failing = view.stop?.mainRed?.failing.length ?? 0;
	return failing === 1 ? "this test" : failing > 0 ? `these ${failing}` : "them";
}

export class RedMainCard extends ChatCard {
	protected override fits(view: TaskView): boolean {
		return isRedMain(view);
	}

	protected override endWords(view: TaskView): string | undefined {
		return view.state === "queued" || view.state === "running" ? `${view.name} is back in the queue.` : undefined;
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const ref = taskRef(view);
		const failing = view.stop?.mainRed?.failing ?? [];
		// T22's "y allow" is always offered (spec 1 Nov 2026): the stop's own next step when it is a command chain the
		// chat can run, else the documented one (docs/queue.md "Main is red").
		const allow = `${APP_NAME} snapshot --allow-failing && ${APP_NAME} retry ${ref}`;
		const said = view.stop?.next;
		const ownSteps = said ? stepsOfCommand(said) : undefined;
		const next = ownSteps && said ? said : allow;
		const steps = ownSteps ?? stepsOfCommand(allow);
		const choices: CardChoice[] = [];
		if (steps) choices.push({ label: "allow", key: "y", action: { kind: "verbs", steps }, done: `→ ${next}` });
		choices.push({
			label: "stop, I'll fix main",
			key: "N",
			action: { kind: "later" },
			done: `Left stopped. Once main is green, ${APP_NAME} retry ${ref} runs it again.`,
		});
		choices.push({
			label: "make fixing them a task first",
			key: "t",
			action: {
				kind: "prefill",
				text: `fix the ${failing.length === 1 ? "test" : `${failing.length} tests`} failing on main: ${failing.join(", ")}`,
			},
			done: "Press enter to start it as a task.",
		});
		return { style: "keys", title: `Allow ${these(view)} for ${view.repo} and continue?`, choices };
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const stop = view.stop;
		const red = stop?.mainRed;
		const failing = red?.failing ?? [];
		const width = context.width;
		// The snapshot row goes on from the task's own steps above it (T22), so no blank row before it.
		const lines: string[] = [];
		const steps = stop?.steps ?? [];
		const stopped = steps.find((step) => step.passed === false);
		if (stopped || stop?.changedIn) {
			const words = [stopped ? `rebuild stopped at ${stopped.name}` : undefined, stop?.changedIn]
				.filter((word) => word)
				.join(" · ");
			lines.push(
				cutCells(
					`${theme.fg("error", "✗")} ${theme.fg("muted", pad("Snapshot", 14))}${theme.fg("text", words)}`,
					width,
				),
			);
		}
		if (steps.length > 0) {
			lines.push("");
			for (const step of steps) {
				if (step.passed === null && step.ms === undefined) {
					lines.push(`    ${theme.fg("text", pad(step.name, 11))}${theme.fg("muted", `${pad("·", 5)}skipped`)}`);
					continue;
				}
				const time = step.ms === undefined ? "" : `${Math.round(step.ms / 1000)}s`;
				const glyph = step.passed
					? theme.fg("success", "✓")
					: step.passed === false
						? theme.fg("error", "✗")
						: theme.fg("muted", "·");
				const detail = step.detail
					? `   ${step.detail
							.split(/(\b\d+ failed\b)/u)
							.map((part, index) => theme.fg(index % 2 === 1 ? "error" : "text", part))
							.join("")}${theme.fg("muted", `   Relay ran it on main in a clean copy · ${APP_NAME} log`)}`
					: "";
				lines.push(
					cutCells(`    ${theme.fg("text", `${pad(step.name, 11)}${pad(time, 6)}`)}${glyph}${detail}`, width),
				);
			}
			lines.push("");
		}
		const count =
			failing.length === 0 ? "tests fail" : failing.length === 1 ? "1 test fails" : `${failing.length} tests fail`;
		lines.push(
			cutCells(
				`${theme.fg("error", "✗")} ${theme.fg("text", `Main is red · cause: ${count} on your main, before any agent ran · not the agents' or Relay's`)}`,
				width,
			),
			`  ${theme.fg("muted", "No agents started, no plan usage spent. Next: allow them, fix main yourself, or make fixing them a task.")}`,
			"",
		);
		const errors = stop?.errors ?? [];
		failing.slice(0, RED_MAIN_SHOWN).forEach((test, index) => {
			const error = errors[index];
			const said = error === undefined ? "" : index > 0 && error === errors[index - 1] ? "same error" : error;
			lines.push(
				cutCells(`  ${theme.fg("text", said ? pad(test, ERROR_COLUMN) : test)}${theme.fg("muted", said)}`, width),
			);
		});
		if (failing.length > RED_MAIN_SHOWN) {
			lines.push(
				`  ${theme.fg("muted", `… ${failing.length - RED_MAIN_SHOWN} more · ${APP_NAME} why ${taskRef(view)} lists them all`)}`,
			);
		}
		if ((stop?.notes ?? []).length > 0) {
			lines.push("");
			for (const note of stop?.notes ?? []) lines.push(cutCells(`  ${theme.fg("muted", note)}`, width));
		}
		lines.push(
			"",
			`  ${theme.fg("muted", "Allowed failures are written into the blueprint and listed in the proof of every PR that relies on them.")}`,
			cutCells(
				`  ${theme.inverse("?")} ${theme.fg("text", `needs your answer: "Allow ${these(view)} for ${view.repo} and continue?"`)}  ${theme.fg("muted", "bell sent · your other tasks keep running")}`,
				width,
			),
		);
		return lines.map((line) => cutCells(line, width));
	}
}
