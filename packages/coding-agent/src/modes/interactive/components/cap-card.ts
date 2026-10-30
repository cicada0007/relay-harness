/**
 * THE PLAN-LIMIT CARD (T21; wave 2 of the redesign, C-d, 30 Oct 2026). A task's agents ran into their plan's limit (the
 * 5-hour window is full, or the task used its 25% of it, D-107), so the task waits for the reset with its work saved
 * (E3, `TaskView.state` `waiting` with `resumesAt`), and goes on by itself then:
 *
 *     ◷ Plan limit reached on claude · next: resumes at 21:00
 *       cause: your Claude Max 5-hour window is full, not an error
 *
 *       claude   ◷ waiting for the 21:00 reset · 3 files changed · work kept on relay/stream-exports
 *                picks up from that commit after the reset · nothing is lost, nothing is redone
 *
 *       If you don't answer, Relay simply waits for 21:00. Your other tasks keep running.
 *       Nothing was bought and nothing was swapped. claude stays on opus-5.5. Relay never buys extra usage
 *       or falls back to a weaker model.
 *       claude 5h 100% ↻21:00 · wk 64% · Relay keeps 20% of your week for you.
 *
 *     While claude waits
 *     ❯ 1. Wait, resume at 21:00      recommended
 *       2. Why it waits
 *       3. Stop the task               its branch is kept
 *
 * Waiting is the default and needs nothing: Esc or "Wait" leaves it. Stopping puts `/stop <task>` in the prompt, as
 * Home's stop key does. Relay never offers to buy usage here (decision 4: plan %, never dollars, for subscriptions).
 */

import { taskRef } from "../../../cli/task-words.js";
import type { ArmView, PlanProvider, PlanUsage, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { type CardContext, type CardMenu, clockWords, cutCells, PLAN_WORDS, padCells, TaskCard } from "./task-card.js";

/** The agents that wait: those on a plan that have not ended. */
export function waitingArms(view: TaskView): ArmView[] {
	return view.arms.filter(
		(arm) => arm.plan && !arm.ended && (view.waitingFor === undefined || arm.plan.provider === view.waitingFor),
	);
}

/** The plan the task waits for: as the runner said, else its first waiting agent's. */
function waitingProvider(view: TaskView): PlanProvider | undefined {
	return view.waitingFor ?? waitingArms(view)[0]?.plan?.provider;
}

/** "claude waits", "codex and claude wait". */
function whoWaits(view: TaskView): string {
	const names = waitingArms(view).map((arm) => arm.name);
	if (names.length === 0) return `${view.name} waits`;
	return `${names.join(" and ")} ${names.length === 1 ? "waits" : "wait"}`;
}

export class CapCard extends TaskCard {
	/** The reset this card is about: a later wait on the same task gets a card of its own. */
	readonly resumesAt: number | undefined;

	constructor(...args: ConstructorParameters<typeof TaskCard>) {
		super(...args);
		this.resumesAt = this.view.resumesAt;
	}

	protected override fits(view: TaskView): boolean {
		return view.state === "waiting" && view.resumesAt === this.resumesAt;
	}

	protected override endWords(view: TaskView): string | undefined {
		if (view.state === "running") return `${view.name} picked up again after the reset.`;
		return undefined;
	}

	private resetWords(): string {
		return this.view.resumesAt === undefined ? "the reset" : clockWords(this.view.resumesAt);
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const ref = taskRef(view);
		const at = this.resetWords();
		return {
			title: `While ${whoWaits(view)}`,
			choices: [
				{
					label: at === "the reset" ? "Wait for the reset" : `Wait, resume at ${at}`,
					recommended: true,
					action: { kind: "later" },
					done: `Waiting. ${view.name} goes on by itself at ${at}.`,
				},
				{ label: "Why it waits", action: { kind: "verbs", steps: [{ verb: "why", args: ref }] } },
				{
					label: "Stop the task",
					detail: "its branch is kept",
					action: { kind: "prefill", text: `/stop ${ref}` },
					done: `Press enter to stop ${view.name}; its branch is kept.`,
				},
			],
			escWord: "keep waiting",
		};
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const provider = waitingProvider(view);
		const usage: PlanUsage | undefined = provider
			? context.board?.planUsage?.find((each) => each.provider === provider)
			: undefined;
		const planName = usage?.plan ?? (provider ? PLAN_WORDS[provider] : "plan");
		const arms = waitingArms(view);
		const who = arms.map((arm) => arm.name).join(" and ") || view.name;
		const at = this.resetWords();
		const full = usage?.fiveHourPct !== undefined && usage.fiveHourPct >= 99.5;
		const cause = full
			? `your ${planName} 5-hour window is full, not an error`
			: `the task used its 25% of your ${planName} 5-hour window, not an error`;
		const width = context.width;
		const lines = [
			` ${theme.fg("dim", "◷")} ${theme.bold(theme.fg("text", `Plan limit reached on ${who}`))}${theme.fg("text", ` · next: resumes at ${at}`)}`,
			`   ${theme.fg("text", `cause: ${cause}`)}`,
			"",
		];
		for (const arm of arms) {
			const change = arm.change ? `${arm.change.files} files changed` : undefined;
			const kept = `work kept on ${arm.branch ?? view.branch}`;
			const words = [`waiting for the ${at} reset`, change, kept].filter((word) => word).join(" · ");
			lines.push(
				cutCells(
					`   ${theme.fg("text", padCells(arm.name, 9))}${theme.fg("dim", "◷")} ${theme.fg("muted", words)}`,
					width,
				),
			);
			lines.push(
				`   ${" ".repeat(9)}${theme.fg("dim", "picks up from that commit after the reset · nothing is lost, nothing is redone")}`,
			);
		}
		const models = arms.map((arm) => `${arm.name} stays on ${arm.model}`).join(", ");
		lines.push(
			"",
			`   ${theme.fg("muted", `If you don't answer, Relay simply waits for ${at}. Your other tasks keep running.`)}`,
			`   ${theme.fg("muted", `Nothing was bought and nothing was swapped.${models ? ` ${models}.` : ""}`)}`,
			`   ${theme.fg("muted", "Relay never buys extra usage or falls back to a weaker model.")}`,
		);
		if (usage) {
			const meter = [
				usage.fiveHourPct === undefined ? undefined : `5h ${Math.round(usage.fiveHourPct)}%`,
				usage.resetsAt === undefined ? undefined : `↻${clockWords(usage.resetsAt)}`,
				usage.weekPct === undefined ? undefined : `wk ${Math.round(usage.weekPct)}%`,
			]
				.filter((word) => word)
				.join(" · ");
			if (meter) {
				lines.push(`   ${theme.fg("muted", `${usage.provider} ${meter} · Relay keeps 20% of your week for you.`)}`);
			}
		}
		return lines;
	}
}
