/**
 * THE PLAN-LIMIT CARD (T21; wave 2 of the redesign, C-d, 30 Oct 2026; drawn as the canvas draws it, 30 Oct 2026). A
 * task's agents ran into their plan's limit (the 5-hour window is full, or the task used its 25% of it, D-107), so they
 * wait for the reset with their work saved (E3, `TaskView.state` `waiting` with `resumesAt`), and go on by themselves:
 *
 *     ◷ Plan limit reached on claude after 14m · cause: your Claude Max 5-hour window is full, not an error · next: …
 *
 *       claude         ◷ waiting for the 21:00 reset · window at 100% · 3 files changed · checkpointed on relay/…
 *                      picks up from that commit after the reset · nothing is lost, nothing is redone
 *       codex          ⠸ Verifying 1m 04s · said done · not verified yet · Relay runs the tests on a clean copy · …
 *
 *       If codex is proven, claude isn't needed: its checkpoint stays on the branch and it won't resume.
 *       If you don't answer, Relay simply waits for 21:00. Other tasks keep running on codex. bell sent
 *
 *       Nothing was bought and nothing was swapped. claude stays on opus-5.5. Relay never buys extra usage
 *       or falls back to a weaker model unless you turn it on here, for this task only.
 *
 *       Why it ran out: the window was already at 83% when the task started, …
 *
 *     ? While claude waits   Y wait, resume at 21:00   c let codex finish alone   x stop the task   e opt in: buy …
 *
 * Waiting is the default and needs nothing: Y, Enter or Esc leaves it. x puts `/stop <task>` in the prompt, as Home's
 * stop key does. e only says where extra usage is bought: Relay never buys it (decision 4). "bell sent", not "bell +
 * phone sent" (decision 11).
 */

import { runningGlyph } from "@relay/tui";
import { taskRef } from "../../../cli/task-words.js";
import type { ArmView, PlanProvider, PlanUsage, TaskView } from "../../../core/tasks/view.js";
import { shortModelName } from "../onboarding-agents.js";
import { theme } from "../theme/theme.js";
import { took } from "./card-frame.js";
import { type CardContext, type CardMenu, ChatCard, clockWords, cutCells, PLAN_WORDS, padCells } from "./chat-card.js";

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

export class CapCard extends ChatCard {
	/** The reset this card is about: a later wait on the same task gets a card of its own. */
	readonly resumesAt: number | undefined;

	constructor(...args: ConstructorParameters<typeof ChatCard>) {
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

	/** The agents still going while the others wait. */
	private going(): ArmView[] {
		const waiting = waitingArms(this.view);
		return this.view.arms.filter((arm) => !waiting.includes(arm) && !arm.ended);
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const ref = taskRef(view);
		const at = this.resetWords();
		const provider = waitingProvider(view);
		const others = this.going().map((arm) => arm.name);
		const branch = waitingArms(view)[0]?.branch ?? view.branch;
		return {
			style: "keys",
			title: `While ${whoWaits(view)}`,
			choices: [
				{
					label: at === "the reset" ? "wait for the reset" : `wait, resume at ${at}`,
					key: "Y",
					action: { kind: "later" },
					done: `Waiting. ${view.name} goes on by itself at ${at}.`,
				},
				...(others.length > 0
					? [
							{
								label: `let ${others.join(" and ")} finish alone`,
								key: "c",
								action: { kind: "later" as const },
								done: `${others.join(" and ")} goes on; the work waiting is kept on ${branch}, and is not needed if ${others[0]} is proven.`,
							},
						]
					: []),
				{
					label: "stop the task",
					key: "x",
					action: { kind: "prefill", text: `/stop ${ref}` },
					done: `Press enter to stop ${view.name}; its branch is kept.`,
				},
				{
					label: `opt in: buy extra ${provider ? PLAN_WORDS[provider] : "plan"} usage now`,
					key: "e",
					action: { kind: "later" },
					done: `Extra usage is bought in your ${provider ? PLAN_WORDS[provider] : "plan"} account; Relay never buys it for you.`,
				},
			],
		};
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const provider = waitingProvider(view);
		const usage: PlanUsage | undefined = provider
			? context.board?.planUsage?.find((each) => each.provider === provider)
			: undefined;
		const planName = view.limit?.plan ?? usage?.plan ?? (provider ? PLAN_WORDS[provider] : "plan");
		const arms = waitingArms(view);
		const who = arms.map((arm) => arm.name).join(" and ") || view.name;
		const at = this.resetWords();
		const full = usage?.fiveHourPct !== undefined && usage.fiveHourPct >= 99.5;
		const cause = full
			? `your ${planName} 5-hour window is full, not an error`
			: `the task used its 25% of your ${planName} 5-hour window, not an error`;
		const width = context.width;
		const after = view.limit?.afterMs === undefined ? "" : ` after ${took(view.limit.afterMs)}`;
		const lines = [
			"",
			cutCells(
				`${theme.fg("muted", "◷")} ${theme.fg("text", `Plan limit reached on ${who}${after} · cause: ${cause} · next: resumes at ${at}`)}`,
				width,
			),
			"",
		];
		const window = usage?.fiveHourPct === undefined ? undefined : `window at ${Math.round(usage.fiveHourPct)}%`;
		for (const arm of arms) {
			const words = [window, arm.change ? `${arm.change.files} files changed` : undefined, "checkpointed on "]
				.filter((word) => word)
				.join(" · ");
			lines.push(
				cutCells(
					`  ${theme.fg("text", padCells(arm.name, 15))}${theme.fg("muted", "◷")} ${theme.fg("text", "waiting")}${theme.fg("muted", ` for the ${at} reset · ${words}`)}${theme.fg("text", arm.branch ?? view.branch)}`,
					width,
				),
				`${" ".repeat(17)}${theme.fg("muted", "picks up from that commit after the reset · nothing is lost, nothing is redone")}`,
			);
		}
		const going = this.going();
		for (const arm of going) {
			const verifyingFor = view.verifyingSince === undefined ? "" : ` ${took(context.now - view.verifyingSince)}`;
			const glyph = context.live ? runningGlyph(context.tick) : "●";
			const plan = arm.plan ? ` · used ${arm.usage5hPct ?? 0}% of ${PLAN_WORDS[arm.plan.provider]} 5h` : "";
			const doing =
				arm.phase === "verifying" || arm.phase === "said-done"
					? [
							`Verifying${verifyingFor}`,
							` · said done · not verified yet · Relay runs the tests on a clean copy${plan}`,
						]
					: ["Working", plan];
			lines.push(
				cutCells(
					`  ${theme.fg("text", padCells(arm.name, 15))}${theme.fg("muted", glyph)} ${theme.fg("text", doing[0] ?? "")}${theme.fg("muted", doing[1] ?? "")}`,
					width,
				),
			);
		}
		lines.push("");
		const first = going[0]?.name;
		if (first) {
			lines.push(
				`  ${theme.fg("muted", `If ${first} is proven, ${who} isn't needed: its checkpoint stays on the branch and it won't resume.`)}`,
			);
		}
		lines.push(
			`  ${theme.fg("muted", `If you don't answer, Relay simply waits for ${at}. Other tasks keep running${first ? ` on ${first}` : ""}. bell sent`)}`,
			"",
		);
		const models = arms.map((arm) => `${arm.name} stays on ${shortModelName(arm.model)}.`).join(" ");
		lines.push(
			`  ${theme.fg("text", "Nothing was bought and nothing was swapped.")}${theme.fg("muted", `${models ? ` ${models}` : ""} Relay never buys extra usage`)}`,
			`  ${theme.fg("muted", "or falls back to a weaker model unless you turn it on here, for this task only.")}`,
		);
		const limit = view.limit;
		if (limit?.atStartPct !== undefined) {
			const reason = [
				`Why it ran out: the window was already at ${limit.atStartPct}% when the task started${limit.before ? `, from ${limit.before}` : ""}.`,
			];
			const second: string[] = [];
			if (limit.taskPct !== undefined) {
				second.push(
					`The task itself used ${limit.taskPct}%, ${limit.taskPct <= 25 ? "under" : "over"} its 25% budget.`,
				);
			}
			const week = limit.weekPct ?? usage?.weekPct;
			if (week !== undefined) {
				second.push(
					`Weekly: ${who} ${Math.round(week)}%, ${100 - week >= 20 ? "still above" : "below"} the 20% you keep.`,
				);
			}
			lines.push("", `  ${theme.fg("muted", reason.join(" "))}`);
			if (second.length > 0) lines.push(`  ${theme.fg("muted", second.join(" "))}`);
			const other = view.arms.find((arm) => arm.plan && arm.plan.provider !== provider)?.name;
			lines.push(
				`  ${theme.fg("muted", `This is recorded, so next time Relay starts ${who} only when the window has room${other ? `, or routes to ${other}` : ""}.`)}`,
			);
		}
		return lines.map((line) => cutCells(line, width));
	}
}
