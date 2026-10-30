/**
 * RT04, "Where should it run?", as the canvas draws it (30 Oct 2026), under a task's requirements card:
 *
 *     ╭────────────────────────────────────────────────────────────────────────────────────────╮
 *     │ Where should it run?                                                                   │
 *     │                                                                                        │
 *     │ ❯ 1. Cloud · ~24 min of your 10h 0m · laptop can close   2 agents × ~10 min + ~4 for … │
 *     │   2. This laptop · free · keep it plugged in             on your Claude Max and …      │
 *     │   3. Ask me each time                                                                  │
 *     │                                                                                        │
 *     │ Cloud runs use your API keys (Anthropic, OpenAI), billed by them, not Relay · …        │
 *     │ ANTHROPIC_API_KEY ✓ · OPENAI_API_KEY ✓ · read from your keychain, never stored by Relay │
 *     ╰────────────────────────────────────────────────────────────────────────────────────────╯
 *     scriptonia · main · enter go · esc cancel                 claude 5h 44% · wk 54%  │  …  │  cloud 10h 0m
 *
 * NOT SHOWN TODAY. Choosing "Cloud" means the task's agents run in Relay's cloud on the account's cloud minutes, and
 * nothing runs agents there yet: the account's minutes pay for checks in Relay's sandboxes (`sandboxChecks`), and
 * `RELAY_E2B_TASKS` runs queue tasks in the person's own E2B account, not on Relay's minutes (D-89). So
 * `whereToRunOffer` answers "not offered" until cloud agent runs exist (wave 3), and says why; nothing in the chat asks
 * the question before then. The drawing and the estimate (R03: agents × expected minutes + 4 for Relay's proof run) are
 * here so the task card can show it the day it can be true.
 */

import type { PlanState } from "../../core/relay-account/plan.js";
import { type BoxChoice, box, choiceLines, type Line, run, statusLine, trimEnd } from "./paint.js";

/** "10h 0m", "48m": cloud time left, as RT04 says it. */
export function hoursAndMinutes(minutes: number): string {
	const safe = Math.max(0, Math.round(minutes));
	return safe < 60 ? `${safe}m` : `${Math.floor(safe / 60)}h ${safe % 60}m`;
}

/** R03's estimate: each agent's expected minutes, plus about four for Relay's own proof run. */
export function cloudEstimate(agents: number, expectedMinutes: number): number {
	return Math.max(1, agents) * Math.max(1, Math.round(expectedMinutes)) + 4;
}

export interface WhereToRun {
	agents: number;
	/** About how long one agent takes: "about 10 minutes" on the card. */
	expectedMinutes: number;
	/** Cloud time left this month. */
	cloudLeftMinutes: number;
	/** "Claude Max and ChatGPT Pro": the subscriptions this laptop runs on. */
	laptopPlans: string;
	/** "~12% and ~8% of 5h": what the laptop run would take of them. */
	laptopShare: string;
	/** Which API keys a cloud run would use, and whether each is there. */
	keys: { name: string; present: boolean }[];
	/** Where the keys are read from: "read from your keychain, never stored by Relay". */
	keysFrom: string;
	where: string[];
	usage: string[];
}

export function whereToRunChoices(input: WhereToRun): BoxChoice[] {
	const estimate = cloudEstimate(input.agents, input.expectedMinutes);
	return [
		{
			label: `Cloud · ~${estimate} min of your ${hoursAndMinutes(input.cloudLeftMinutes)} · laptop can close`,
			detail: `${input.agents} agents × ~${input.expectedMinutes} min + ~4 for Relay's proof run`,
		},
		{
			label: "This laptop · free · keep it plugged in",
			detail: `on your ${input.laptopPlans} · ${input.laptopShare}`,
		},
		{ label: "Ask me each time" },
	];
}

/** The question in its box and the status line under it. */
export function whereToRunLines(input: WhereToRun, columns: number, selected = 0): Line[] {
	const inner: Line[] = [
		[run("white", "Where should it run?")],
		[],
		...choiceLines(whereToRunChoices(input), selected, columns - 4),
		[],
		[
			run(
				"dim",
				`Cloud runs use your API keys (Anthropic, OpenAI), billed by them, not Relay · ${input.laptopPlans} run on this laptop`,
			),
		],
		[
			...input.keys.flatMap((key, index) => [
				run("text", `${index === 0 ? "" : " · "}${key.name} `),
				run(key.present ? "green" : "red", key.present ? "✓" : "✗"),
			]),
			run("dim", ` · ${input.keysFrom}`),
		],
	];
	return [
		...box(inner, columns, "green").map(trimEnd),
		statusLine([...input.where, "enter go", "esc cancel"], input.usage, columns),
	];
}

/** Whether the question may be asked for this task, and if not, why not. */
export type WhereToRunOffer = { offered: true } | { offered: false; why: string };

/**
 * Asked only when choosing Cloud would do what it says: the account has cloud minutes left AND Relay can run a
 * task's agents in its cloud. The second is not built (wave 3), so today this always answers no.
 */
export function whereToRunOffer(state: PlanState, cloudAgentRuns = false): WhereToRunOffer {
	const left = state.plan.sandbox?.availableMinutes ?? 0;
	if (left <= 0) return { offered: false, why: "this account has no cloud minutes left this month" };
	if (!cloudAgentRuns) return { offered: false, why: "Relay does not run a task's agents in its cloud yet" };
	return { offered: true };
}
