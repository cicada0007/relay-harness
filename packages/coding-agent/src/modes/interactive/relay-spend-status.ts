/**
 * THE STATUS LINE'S MONEY (tui-craft-spec §1.7 and §6, 25 Nov 2026): the right side says what the chat costs in one
 * fixed phrase, chosen by what the chat runs on (`statusMoneyMode`, onboarding-steps.ts):
 *
 *     Relay's models, idle          "$9.55 credits"
 *     Relay's models, a task runs   "$1.80 of $5 this task · $9.55 credits"   ("$1.80 this task, no limit" with none)
 *     a Claude or ChatGPT plan      the plan meter, "Claude 12% of 5h" (core/plan-usage/status.ts), not this segment
 *     an API key                    "$0.42 at list price", once the chat has cost something
 *
 * Before the chat's model is known nothing is said: never a phrase that changes once it loads. The task's spend is the
 * latest attempt's, as each turn's requests settle (`TaskView.relaySpend`); the chat itself has no per-task limit, so a
 * chat turn on Relay's models shows the credits alone.
 */

import { listPriceWords, relayMoneyWords } from "../../core/plan-usage/words.js";
import type { TaskView } from "../../core/tasks/view.js";
import type { MoneyMode } from "./onboarding-steps.js";

/** The first task of the board running on Relay's models, with what it spent and its limit. */
export function runningRelaySpend(
	views: readonly TaskView[] | undefined,
): { usd: number; limitUsd: number } | undefined {
	const running = (views ?? []).find(
		(view) => (view.state === "running" || view.state === "needs-answer") && view.relaySpend !== undefined,
	);
	return running?.relaySpend;
}

/** The money segment's words for the chat's mode; undefined when there is nothing true to say yet. */
export function statusMoneyWords(input: {
	mode: MoneyMode | undefined;
	views: readonly TaskView[] | undefined;
	/** The credits balance on Relay's models, when the site has sent one. */
	balance: number | undefined;
	/** What the chat has cost so far, at the model's list price. */
	sessionCostUsd: number | undefined;
}): string | undefined {
	switch (input.mode) {
		case "relay":
			return relayMoneyWords({ task: runningRelaySpend(input.views), balance: input.balance });
		case "key": {
			const cost = input.sessionCostUsd;
			// Never beside a credits figure: on an API key the credits are not what the chat spends.
			return cost !== undefined && cost > 0 ? listPriceWords(cost) : undefined;
		}
		case "plan":
		case undefined:
			return undefined;
	}
}
