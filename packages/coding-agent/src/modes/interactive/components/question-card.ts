/**
 * THE QUESTION CARD (C06; wave 2 of the redesign, C-d, 30 Oct 2026). An agent parked a question (E7, D-108) and
 * nothing waits on it: the other agents keep going, and the question closes itself if another attempt is proven first.
 *
 *     ? Needs your answer · claude · upload-limits · parked 09:21
 *     claude wants to run this before it goes on:
 *
 *     pnpm add -D ioredis-mock          blocked by your rule  never: add packages
 *
 *     Reason given: "mock Redis in the limit tests".
 *     Nothing waits on you: codex keeps going, and if codex is proven first this question closes itself.
 *     Answer now, or whenever you're back
 *     ❯ 1. No, find another way without it      recommended
 *       2. Allow pnpm add -D ioredis-mock for this task only
 *       3. No, and tell it what to do instead…
 *       4. Stop claude and let codex finish alone
 *     ↑↓ or 1–4 choose · enter answer · esc answer later
 *
 * Answering goes through the existing `/answer` path (`relay answer <task> <n>`, `core/tasks/answers.ts`), exactly as
 * typing `/answer 230 1` would. A choice that asks for the person's own words ("…") puts `/answer <task> ` in the
 * prompt instead, for them to finish. Typing anything else stays a chat message: the chat never blocks on a question.
 */

import type { TaskBoard } from "../../../cli/task-verbs.js";
import { taskRef } from "../../../cli/task-words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { type CardChoice, type CardContext, type CardMenu, ChatCard, clockWords, padCells } from "./chat-card.js";
import type { ChatSurfaceHost } from "./chat-surface.js";

/** A choice that wants the person's own words ends in an ellipsis: "No, and tell it what to do instead…". */
function wantsWords(label: string): boolean {
	return /(…|\.\.\.)\s*$/u.test(label);
}

export class QuestionCard extends ChatCard {
	/** The question this card asks: a new question on the same task gets a card of its own. */
	readonly asked: string;

	constructor(host: ChatSurfaceHost, view: TaskView, board: TaskBoard | undefined) {
		super(host, view, board);
		this.asked = questionKey(view);
	}

	protected override fits(view: TaskView): boolean {
		return view.state === "needs-answer" && questionKey(view) === this.asked;
	}

	protected override endWords(view: TaskView): string | undefined {
		if (view.state === "proven") {
			const by = view.proof?.by ?? view.arms.find((arm) => arm.ended?.picked)?.name;
			return `This question closed itself: ${by ? `${by} was` : "another attempt was"} proven first.`;
		}
		if (view.state === "stopped") return "This question closed: the task stopped.";
		if (view.state === "needs-answer") return "That question closed; a new one is below.";
		return `No longer waiting on you: ${this.view.question?.arm ?? "the agent"} goes on.`;
	}

	override menu(): CardMenu | undefined {
		const question = this.view.question;
		if (!question) return undefined;
		const ref = taskRef(this.view);
		const choices: CardChoice[] = question.choices.map((choice, index) => {
			const words = wantsWords(choice.label);
			return {
				label: choice.label,
				...(choice.detail ? { detail: choice.detail } : {}),
				...(question.recommended === index ? { recommended: true } : {}),
				action: words
					? { kind: "prefill", text: `/answer ${ref} ` }
					: { kind: "verbs", steps: [{ verb: "answer", args: `${ref} ${index + 1}` }] },
				done: words ? "Type what it should do instead, then enter." : `Answered: ${choice.label}`,
			} satisfies CardChoice;
		});
		if (!choices.some((choice) => choice.action.kind === "prefill")) {
			choices.push({
				label: "Answer in your own words…",
				action: { kind: "prefill", text: `/answer ${ref} ` },
				done: "Type your answer, then enter.",
			});
		}
		return { title: "Answer now, or whenever you're back", choices, enterWord: "answer", escWord: "answer later" };
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const question = view.question;
		if (!question) return [];
		const asker = question.arm ?? "An agent";
		const head = [
			"Needs your answer",
			question.arm,
			view.name,
			question.askedAt === undefined ? undefined : `parked ${clockWords(question.askedAt)}`,
		]
			.filter((word): word is string => !!word)
			.join(" · ");
		const lines = [` ${theme.inverse("?")} ${theme.bold(theme.fg("text", head))}`];
		if (question.command) {
			lines.push(` ${theme.fg("text", `${asker} wants to run this before it goes on:`)}`, "");
			const rule = question.blockedBy
				? `${theme.fg("muted", "blocked by your rule")}  ${theme.fg("warning", question.blockedBy)}`
				: "";
			const command = theme.fg("accent", question.command);
			lines.push(rule ? ` ${padCells(command, Math.min(34, context.width - 30))}${rule}` : ` ${command}`);
			lines.push("");
		} else {
			lines.push(` ${theme.fg("text", question.text)}`);
			if (question.blockedBy) {
				lines.push(` ${theme.fg("muted", "blocked by your rule")}  ${theme.fg("warning", question.blockedBy)}`);
			}
			lines.push("");
		}
		if (question.reason) lines.push(` ${theme.fg("muted", `Reason given: "${question.reason}".`)}`);
		const others = view.arms.filter((arm) => arm.name !== question.arm && !arm.ended).map((arm) => arm.name);
		lines.push(` ${theme.fg("muted", nothingWaits(others))}`);
		return lines;
	}
}

/** What makes a question new: its text and when it was asked. */
export function questionKey(view: TaskView): string {
	return `${view.question?.arm ?? ""}|${view.question?.askedAt ?? ""}|${view.question?.text ?? ""}`;
}

/** C06's promise, with the agents that really keep going. */
function nothingWaits(others: readonly string[]): string {
	if (others.length === 0) return "Nothing else waits on you: your other tasks keep running, and so does the chat.";
	if (others.length === 1) {
		return `Nothing waits on you: ${others[0]} keeps going, and if ${others[0]} is proven first this question closes itself.`;
	}
	return `Nothing waits on you: ${others.join(" and ")} keep going, and if either is proven first this question closes itself.`;
}
