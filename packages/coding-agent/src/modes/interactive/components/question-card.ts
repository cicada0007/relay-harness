/**
 * THE QUESTION CARD (C06; wave 2 of the redesign, C-d, 30 Oct 2026; drawn as the canvas draws it, 30 Oct 2026). An agent
 * parked a question (E7, D-108) and nothing waits on it: the other agents keep going, and the question closes itself if
 * another attempt is proven first. The card is an amber box:
 *
 *     ╭─? Needs your answer · claude · upload-limits · parked 09:21 · bell sent──────────────────────╮
 *     │ claude wants to run this before it writes the limit tests:                                  │
 *     │                                                                                             │
 *     │   pnpm add -D ioredis-mock          blocked by your rule  never: add packages                │
 *     │                                                                                             │
 *     │ Dev dependency only. Would change package.json and pnpm-lock.yaml. Reason given: "…".       │
 *     │ codex wrote the same tests against the Redis already in its sandbox, without a new package. │
 *     │ Nothing waits on you: codex keeps going, and if codex is proven first this question closes … │
 *     │ Answer now, or whenever you're back                                                         │
 *     │ ❯ 1. No, use the Redis that's already in the sandbox   recommended · it picks up in ~1 minute │
 *     │   2. Allow ioredis-mock for this task only                                                  │
 *     │   3. No, and tell it what to do instead…               or just type below                   │
 *     │   4. Stop claude and let codex finish alone                                                 │
 *     ╰─────────────────────────────────────────────────────────────────────────────────────────────╯
 *
 * "bell sent", not the canvas's "bell + phone sent": the bell is the only notification until phone push exists
 * (decision 11). The keys ("↑↓ or 1–4 choose · enter answer · esc answer later") are on the status line.
 *
 * Answering goes through the existing `/answer` path (`relay answer <task> <n>`, `core/tasks/answers.ts`), exactly as
 * typing `/answer 230 1` would. A choice that asks for the person's own words ("…") puts `/answer <task> ` in the
 * prompt instead, for them to finish. Typing anything else stays a chat message: the chat never blocks on a question.
 */

import { matchesKey } from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { taskRef } from "../../../cli/task-words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { box, pad } from "./card-frame.js";
import { type CardChoice, type CardContext, type CardMenu, ChatCard, clockWords } from "./chat-card.js";
import type { ChatSurfaceHost, KeyContext } from "./chat-surface.js";

/** A choice that wants the person's own words ends in an ellipsis: "No, and tell it what to do instead…". */
function wantsWords(label: string): boolean {
	return /(…|\.\.\.)\s*$/u.test(label);
}

/** The command row's tint reaches this many cells, as drawn (C06, C10). */
const COMMAND_TINT = 100;

/** File names in a sentence stand out from the quiet words around them: "package.json", "pnpm-lock.yaml". */
function withFiles(sentence: string): string {
	return sentence
		.split(/(\b[\w.-]+\.(?:json|yaml|yml|lock|toml|ts|tsx|js|mjs|md)\b)/u)
		.map((part, index) => theme.fg(index % 2 === 1 ? "text" : "muted", part))
		.join("");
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

	/**
	 * C06: "Typing in the composer = tell claude what to do instead" ("or just type below"). While this card asks, a
	 * sentence sent from the prompt is the answer in the person's own words, through the same `/answer` path; a slash
	 * command stays a command. Spec 1 Nov 2026.
	 */
	override handleKey(data: string, context: KeyContext): boolean {
		if (
			context.editorFocused &&
			!context.editorEmpty &&
			matchesKey(data, "enter") &&
			this.isActive() &&
			this.asking()
		) {
			const text = this.host.editorText().trim();
			if (text && !text.startsWith("/")) {
				this.host.setEditorText(`/answer ${taskRef(this.view)} ${text}`);
				this.settle(`Answered in your words: ${text}`);
			}
			return false;
		}
		return super.handleKey(data, context);
	}

	override menu(): CardMenu | undefined {
		const question = this.view.question;
		if (!question) return undefined;
		const ref = taskRef(this.view);
		const choices: CardChoice[] = question.choices.map((choice, index) => {
			const words = wantsWords(choice.label);
			const detail = choice.detail ?? (words ? "or just type below" : undefined);
			return {
				label: choice.label,
				...(detail ? { detail } : {}),
				...(question.recommended === index ? { recommended: true } : {}),
				action: words
					? { kind: "prefill", text: `/answer ${ref} ` }
					: { kind: "verbs", steps: [{ verb: "answer", args: `${ref} ${index + 1}` }] },
				done: words ? "Type what it should do instead, then enter." : `Answered: ${choice.label}`,
			} satisfies CardChoice;
		});
		if (!choices.some((choice) => choice.action.kind === "prefill")) {
			choices.push({
				label: "Write my own…", // K22 (spec 1 Nov 2026): the agent's options plus "Write my own…"
				detail: "or just type below",
				action: { kind: "prefill", text: `/answer ${ref} ` },
				done: "Type your answer, then enter.",
			});
		}
		return {
			style: "inline",
			title: "Answer now, or whenever you're back",
			choices,
			hint: `↑↓ or 1–${choices.length} choose · enter answer · esc answer later`,
		};
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const question = view.question;
		if (!question) return [];
		const width = context.width;
		const asker = question.arm ?? "An agent";
		const rest = [
			question.arm,
			view.name,
			question.askedAt === undefined ? undefined : `parked ${clockWords(question.askedAt)}`,
			// Decision 11: the bell is the only notification until phone push exists.
			"bell sent",
		].filter((word): word is string => !!word);
		const title = `${theme.bold(theme.fg("warning", "? Needs your answer"))}${theme.fg("muted", ` · ${rest.join(" · ")}`)}`;
		const rows: string[] = [];
		if (question.command) {
			rows.push(
				theme.bold(theme.fg("text", `${asker} wants to run this before ${question.before ?? "it goes on"}:`)),
				"",
			);
			const rule = question.blockedBy
				? `${theme.fg("muted", "blocked by your rule")}  ${theme.fg("warning", question.blockedBy)}`
				: "";
			const line = `  ${theme.fg("text", pad(question.command, 34))}${rule}`;
			rows.push(theme.getSelectionBackgroundColor()(pad(line, Math.min(COMMAND_TINT, width - 4))), "");
		} else {
			rows.push(theme.bold(theme.fg("text", question.text)));
			if (question.blockedBy) {
				rows.push(`${theme.fg("muted", "blocked by your rule")}  ${theme.fg("warning", question.blockedBy)}`);
			}
			rows.push("");
		}
		const because = [question.effect, question.reason ? `Reason given: "${question.reason}".` : undefined]
			.filter((word): word is string => !!word)
			.join(" ");
		if (because) rows.push(withFiles(because));
		if (question.meanwhile) rows.push(theme.fg("muted", question.meanwhile));
		const others = view.arms.filter((arm) => arm.name !== question.arm && !arm.ended).map((arm) => arm.name);
		rows.push(theme.fg("muted", nothingWaits(others)));
		const menu = this.menu();
		const outcome = this.outcomeWords();
		if (outcome) rows.push("", theme.fg("dim", outcome));
		else if (menu && this.asking()) {
			rows.push(theme.bold(theme.fg("text", menu.title ?? "")), ...this.choiceRows(menu, width - 4));
		}
		return box(width, "ask", title, rows);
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
