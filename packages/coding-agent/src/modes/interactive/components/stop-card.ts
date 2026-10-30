/**
 * THE HONEST STOP CARD (C10, T15, P5; wave 2 of the redesign, C-e, 30 Oct 2026). When a task stops, the person reads
 * why in one sentence, whose side that is on, what each agent tried and where its work is kept, and the one command
 * that gets it proven (E6's `StopView`, D-98's amendment):
 *
 *     ✗ Stopped #214 · 14m · used claude 8% · codex 7% of 5h (task budget 25%)
 *     Cause         Relay's sandbox has no WebKit, so R1 couldn't be reproduced
 *     Whose         Relay's setup, not your code, the agents or the providers
 *     Level         none · nothing reached L1, so neither attempt became a pull request
 *     Tests         0 existing tests changed, skipped or deleted
 *     Not verified  the Safari login loop itself
 *     Log           every command, by the agents and by Relay: relay log 214
 *
 *     What each agent tried
 *     codex    proof failed ✗ · 1 failed: reproduce R1        relay/214-codex
 *     claude   proof failed ✗ · 1 failed: reproduce R1        relay/214-claude
 *
 *     To get this proven
 *     relay sandbox --add webkit && relay retry 214
 *     Nothing was merged or pushed to main.
 *
 *     Retry #214?
 *     ❯ 1. Yes, run relay snapshot --add webkit && relay retry 214
 *       2. See the closest branch's change (relay/214-codex)
 *       3. Why it stopped
 *       4. Leave it for later
 *
 * The retry runs the stop's own `next` command, step by step, as its task verbs (`/snapshot`, `/retry`); a stop with
 * no `next` retries as it is. A task the person took off the queue (`whose` you, no `next`) offers no retry, as
 * `relay retry` refuses it. Tests fail on main before any agent ran is its own card (`red-main-card.ts`, T22).
 */

import { visibleWidth } from "@relay/tui";
import { durationWords, taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import type { ArmView, StopWhose, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import {
	type CardChoice,
	type CardContext,
	type CardMenu,
	ChatCard,
	cutCells,
	fieldRow,
	padCells,
	stepsOfCommand,
} from "./chat-card.js";

/** T15 "Whose": the side the stop is on, in the canvas's words. */
export const WHOSE_WORDS: Readonly<Record<StopWhose, string>> = {
	relay: "Relay's setup, not your code, the agents or the providers",
	agents: "the agents' changes, which didn't pass Relay's checks · not Relay or a provider",
	provider: "the model provider's, not yours or the agents'",
	repo: "your repository's main, before any agent ran · not the agents' or Relay's",
	you: "your rules or your choice · not an agent or Relay error",
};

/** "used claude 8% · codex 7% of 5h (task budget 25%)": what the task used of each plan. Empty when nothing is known. */
export function usedWords(arms: readonly ArmView[]): string {
	const used = arms.filter((arm) => arm.usage5hPct !== undefined).map((arm) => `${arm.name} ${arm.usage5hPct}%`);
	return used.length > 0 ? `used ${used.join(" · ")} of 5h (task budget 25%)` : "";
}

/** How long a task took, from its first agent to its end. */
export function tookWords(view: TaskView): string | undefined {
	const { startedAt, finishedAt, updatedAt } = view.times;
	if (startedAt === undefined) return undefined;
	return durationWords((finishedAt ?? updatedAt) - startedAt);
}

/** One agent's end, as a stop card's row says it: "proof failed ✗ · 1 failed: reproduce R1". */
function triedWords(arm: ArmView): string {
	const ended = arm.ended;
	// A stopped task's agent with no end of its own was stopped with it, before Relay checked it.
	if (!ended) return "not verified · stopped with the task";
	const verdict =
		ended.proven === true
			? "proven ✓"
			: ended.proven === false
				? "proof failed ✗"
				: ended.ending === "superseded"
					? "stopped"
					: `${ended.ending} · not verified`;
	return ended.why ? `${verdict} · ${ended.why}` : verdict;
}

export class StopCard extends ChatCard {
	protected override fits(view: TaskView): boolean {
		return view.state === "stopped";
	}

	protected override endWords(view: TaskView): string | undefined {
		return view.state === "queued" || view.state === "running" ? `${view.name} is back in the queue.` : undefined;
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const stop = view.stop;
		const ref = taskRef(view);
		const choices: CardChoice[] = [];
		const steps = stop?.next ? stepsOfCommand(stop.next) : undefined;
		if (steps) {
			choices.push({
				label: stop?.missing ? `Yes, add ${stop.missing} and retry` : "Yes, do that and retry",
				detail: "up to 25% of a 5-hour window again",
				recommended: true,
				action: { kind: "verbs", steps },
				done: `→ ${stop?.next}`,
			});
		} else if (stop?.whose !== "you") {
			choices.push({
				label: `Retry ${view.name}`,
				detail: "same requirements",
				action: { kind: "verbs", steps: [{ verb: "retry", args: ref }] },
				done: `→ ${APP_NAME} retry ${ref}`,
			});
		}
		const closest = stop?.branch ?? view.arms.find((arm) => arm.branch)?.branch;
		if (closest) {
			choices.push({
				label: `See the closest branch's change (${closest})`,
				action: { kind: "verbs", steps: [{ verb: "diff", args: ref }] },
			});
		}
		choices.push({ label: "Why it stopped", action: { kind: "verbs", steps: [{ verb: "why", args: ref }] } });
		choices.push({
			label: "Leave it for later",
			action: { kind: "later" },
			done: "Left for later. It stays in Needs you.",
		});
		const title = steps && stop?.missing ? `Retry ${view.name} with ${stop.missing}?` : `What now with ${view.name}?`;
		return { title, choices, escWord: "back to chat" };
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const stop = view.stop;
		const width = context.width;
		const head = [`Stopped ${view.name}`, tookWords(view), usedWords(view.arms)].filter((word) => word).join(" · ");
		const lines = [` ${theme.fg("error", "✗")} ${theme.bold(theme.fg("text", head))}`];
		const field = (label: string, value: string) => lines.push(` ${fieldRow(label, value, width)}`);
		field("Cause", stop?.cause ?? "Relay did not say why");
		if (stop?.whose) field("Whose", WHOSE_WORDS[stop.whose]);
		const proof = view.proof;
		if (!proof?.level) {
			// Nothing reached L1, so no attempt became a pull request, however many there were (fits 80 columns).
			const became =
				view.arms.length === 1
					? "no pull request was opened"
					: view.arms.length === 2
						? "neither attempt became a pull request"
						: "no attempt became a pull request";
			field("Level", `none · nothing reached L1, so ${became}`);
		}
		const how = proof?.checks.find((check) => check.kind === "project");
		if (how) field("How", `Relay ran ${how.name} on a clean copy${how.detail ? ` · ${how.detail}` : ""}`);
		if (proof?.testsTouched !== undefined) {
			field("Tests", `${proof.testsTouched} existing tests changed, skipped or deleted`);
		}
		if (proof && proof.notVerified.length > 0) field("Not verified", proof.notVerified.join(" · "));
		field("Log", `every command, by the agents and by Relay: ${APP_NAME} log ${taskRef(view)}`);

		const tried = view.arms.filter((arm) => arm.ended || arm.branch);
		if (tried.length > 0) {
			lines.push("", ` ${theme.bold(theme.fg("text", "What each agent tried"))}`);
			// What it tried in one column, its branch in the next, so the branches line up (C10).
			const column = Math.min(52, Math.max(...tried.map((arm) => visibleWidth(triedWords(arm)))));
			for (const arm of tried) {
				const branch = arm.branch ?? stop?.branches?.find((each) => each.arm === arm.name)?.branch;
				const name = theme.fg("text", padCells(arm.name, 9));
				const what = theme.fg("muted", padCells(cutCells(triedWords(arm), column), column));
				lines.push(cutCells(` ${name}${what}${branch ? `   ${theme.fg("dim", branch)}` : ""}`, width));
			}
		}
		if (stop?.next) {
			lines.push("", ` ${theme.bold(theme.fg("text", "To get this proven"))}`, ` ${theme.fg("accent", stop.next)}`);
		}
		lines.push(` ${theme.fg("muted", "Nothing was merged or pushed to main.")}`);
		return lines;
	}
}
