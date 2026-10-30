/**
 * A TASK CARD IN THE CHAT (wave 2 of the redesign, C-d and C-e; 30 Oct 2026). What every card the chat puts in the
 * transcript for one task shares: the question card (C06), the plan-limit card (T21), the main-is-red card (T22), the
 * verifying card (C07, T12), the proven card (C08, T13) and the honest stop card (C10, T15, P5).
 *
 * A card is the task's facts (its `TaskView`, D-104) in labelled rows, then, for the cards that ask something, a short
 * numbered menu ("What now?", C08; "Retry #214 with WebKit?", C10):
 *
 *     What now?
 *     ❯ 1. Review the diff here          4 files, about 2 minutes
 *       2. Open PR #231 in the browser
 *       3. Merge PR #231
 *       4. Leave it for later
 *     ↑↓ or 1–4 choose · enter confirm · esc later
 *
 * - **Nothing blocks the chat** (T00 rule 3). The menu takes only ↑↓, the digits, Enter and Esc, and only while the
 *   prompt is empty; anything typed goes to the prompt as always. Esc ("later") lets the menu go: the task stays in
 *   Home's Needs you, and every choice is also a slash command.
 * - **Every choice is a verb the chat already has** (`/answer`, `/diff`, `/why`, `/retry`, `/stop`, `/merge`, the
 *   pull request's link, and the honest stop's own `next` command). Picking one and pressing Enter is the person's
 *   deliberate act, so it runs; only a merge is put in the prompt for the person to send, since it cannot be undone.
 * - **Live, then still** (M07). While nothing has been said after it, a card follows its task. Once anything comes
 *   after it, or a choice is made, it keeps what it showed, its menu goes, and it stops taking keys.
 * - **80×24** (T00 rule 7): label columns narrow, long rows are cut with "…", nothing wraps.
 *
 * A card reads its task only from the chat surface's board; `task-cards.ts` decides which card a task gets and when.
 */

import { type Component, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard, TaskVerb } from "../../../cli/task-verbs.js";
import { TASK_VERBS } from "../../../cli/task-verbs.js";
import type { PlanProvider, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost, KeyContext } from "./chat-surface.js";

/** At this width and above a card uses its wide label column and shows every detail beside a choice. */
export const CARD_WIDE = 100;

/** What a choice does when it is confirmed. */
export type CardAction =
	/** Runs task verbs, in order, as their slash commands do (`/retry 214`); output prints into the chat. */
	| { kind: "verbs"; steps: Array<{ verb: TaskVerb; args?: string }> }
	/** Puts a command in the prompt for the person to send (a merge, or an answer in their own words). */
	| { kind: "prefill"; text: string }
	/** Opens a link in the browser (the pull request). */
	| { kind: "open"; url: string }
	/** Nothing now: "Leave it for later", "Wait, resume at 21:00". */
	| { kind: "later" };

export interface CardChoice {
	label: string;
	/** Quiet words beside it: "4 files, about 2 minutes". Dropped first at narrow widths. */
	detail?: string;
	recommended?: boolean;
	action: CardAction;
	/** What the card says once it is picked: "Answered: no, use the Redis in the sandbox". */
	done?: string;
}

export interface CardMenu {
	/** "What now?", "Retry #214 with WebKit?". */
	title: string;
	choices: CardChoice[];
	/** The Enter word in the hint: "answer", "confirm". */
	enterWord?: string;
	/** The Esc word in the hint: "answer later", "back to chat". */
	escWord?: string;
}

/** Everything a card's rows need besides the task. */
export interface CardContext {
	board: TaskBoard | undefined;
	now: number;
	width: number;
	/** A moving cell's frame index (M01); cards with nothing running ignore it. */
	tick: number;
	/** False once the card is still: a running glyph draws as ● and timers stop. */
	live: boolean;
}

/** The plan's name for a provider, as the person knows it: "Claude", "ChatGPT" (D-107). */
export const PLAN_WORDS: Readonly<Record<PlanProvider, string>> = { claude: "Claude", codex: "ChatGPT" };

/** "21:00": a time of day, on this machine's clock. */
export function clockWords(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Cuts coloured text to `width` cells with "…" when it was longer. */
export function cutCells(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

export function padCells(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

/** The width of a card's label column ("Not verified", "Cause"): the longest label and two spaces. */
export function labelWidth(_width: number): number {
	return 14;
}

/** One labelled row: "Cause         Relay's sandbox has no WebKit …". The label is quiet, the value text. */
export function fieldRow(label: string, value: string, width: number): string {
	return `${theme.fg("muted", padCells(label, labelWidth(width)))}${theme.fg("text", value)}`;
}

/**
 * Splits an honest stop's `next` ("relay snapshot --add webkit && relay retry 214") into the task verbs it runs.
 * Undefined when any step is not a task verb, so the card never runs half of a command.
 */
export function stepsOfCommand(command: string): Array<{ verb: TaskVerb; args?: string }> | undefined {
	const steps: Array<{ verb: TaskVerb; args?: string }> = [];
	for (const part of command.split("&&")) {
		const words = part.trim().split(/\s+/u);
		// The first word is the command's own name, whatever the binary is called here.
		const [, verb, ...rest] = words;
		if (!verb || !(TASK_VERBS as readonly string[]).includes(verb)) return undefined;
		steps.push({ verb: verb as TaskVerb, ...(rest.length > 0 ? { args: rest.join(" ") } : {}) });
	}
	return steps.length > 0 ? steps : undefined;
}

/** The base of every task card: the rows, the menu, still once something follows it, and its keys. */
export abstract class TaskCard implements Component {
	protected view: TaskView;
	protected board: TaskBoard | undefined;
	private selected = 0;
	private frozen = false;
	/** Set once a choice was made, or Esc let the menu go: what to say instead of the menu. */
	private outcome: string | undefined;
	protected tick = 0;

	constructor(
		protected readonly host: ChatSurfaceHost,
		view: TaskView,
		board: TaskBoard | undefined,
	) {
		this.view = view;
		this.board = board;
		this.selected = Math.max(0, this.menu()?.choices.findIndex((choice) => choice.recommended) ?? 0);
	}

	/** The task this card is for. */
	taskId(): string {
		return this.view.id;
	}

	/** The card's labelled rows, without the menu. */
	protected abstract rows(context: CardContext): string[];

	/** The card's question, when it asks one. */
	menu(): CardMenu | undefined {
		return undefined;
	}

	/**
	 * A newer view of the task. A still card ignores it. Returns false when the card no longer fits the task (a question
	 * answered, verifying over): the card then keeps what it showed and lets its menu go.
	 */
	update(view: TaskView, board: TaskBoard | undefined): boolean {
		if (this.frozen) return true;
		if (view.id !== this.view.id) return true;
		if (!this.fits(view)) {
			this.settle(this.endWords(view));
			return false;
		}
		this.view = view;
		this.board = board;
		const choices = this.menu()?.choices.length ?? 0;
		if (this.selected >= choices) this.selected = Math.max(0, choices - 1);
		return true;
	}

	/** Whether the card still fits this view of its task; a card that always fits leaves it as true. */
	protected fits(_view: TaskView): boolean {
		return true;
	}

	/** What a card says when its task moved on without a choice; nothing by default. */
	protected endWords(_view: TaskView): string | undefined {
		return undefined;
	}

	/** True while the card is the last thing in the chat, has a menu, and no choice was made. */
	isActive(): boolean {
		if (this.frozen || this.outcome !== undefined) return false;
		if (!this.host.isLatestInChat(this)) return false;
		return (this.menu()?.choices.length ?? 0) > 0;
	}

	/** Keeps what it shows and stops taking keys. */
	freeze(): void {
		this.frozen = true;
	}

	isFrozen(): boolean {
		return this.frozen;
	}

	/** Ends the menu with a sentence in its place (or none). */
	protected settle(words: string | undefined): void {
		this.outcome = words ?? "";
		this.host.requestRender();
	}

	/** The menu's keys, while the card is active and the prompt is empty. True when the card took the key. */
	handleKey(data: string, context: KeyContext): boolean {
		if (!this.isActive() || !context.editorFocused || !context.editorEmpty) return false;
		const menu = this.menu();
		if (!menu) return false;
		const count = menu.choices.length;
		if (matchesKey(data, "up")) {
			this.selected = (this.selected + count - 1) % count;
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "down")) {
			this.selected = (this.selected + 1) % count;
			this.host.requestRender();
			return true;
		}
		if (/^[1-9]$/u.test(data) && Number(data) <= count) {
			this.selected = Number(data) - 1;
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "enter")) {
			void this.choose(this.selected);
			return true;
		}
		// Esc lets the menu go only when the chat has nothing of its own to interrupt (M04's first rung stays its own).
		if (matchesKey(data, "escape") && !context.streaming) {
			this.settle(undefined);
			return true;
		}
		return false;
	}

	/** Does what the choice says. Its words take the menu's place first, so a second Enter does nothing. */
	async choose(index: number): Promise<void> {
		const choice = this.menu()?.choices[index];
		if (!choice || this.outcome !== undefined) return;
		this.settle(choice.done ?? `→ ${choice.label}`);
		const action = choice.action;
		switch (action.kind) {
			case "verbs":
				for (const step of action.steps) await this.host.runTaskVerb(step.verb, step.args);
				// A retry or a snapshot change moves the task: read the board now rather than at the next refresh.
				void this.host.refreshBoard().catch(() => undefined);
				return;
			case "prefill":
				this.host.setEditorText(action.text);
				return;
			case "open":
				this.host.openUrl(action.url);
				return;
			case "later":
				return;
		}
	}

	render(width: number): string[] {
		if (!this.frozen && !this.host.isLatestInChat(this)) this.freeze();
		const context: CardContext = {
			board: this.board,
			now: this.host.now(),
			width,
			tick: this.tick,
			live: !this.frozen && this.outcome === undefined,
		};
		const lines = ["", ...this.rows(context)];
		const menu = this.menu();
		if (this.outcome !== undefined) {
			if (this.outcome) lines.push("", ` ${theme.fg("dim", this.outcome)}`);
		} else if (menu && menu.choices.length > 0 && !this.frozen) {
			lines.push("", ...this.menuLines(menu, width));
		}
		// T00 rule 7: nothing wraps; a row too long for the terminal ends in "…".
		return lines.map((line) => (visibleWidth(line) <= width ? line : truncateToWidth(line, width, "…")));
	}

	invalidate(): void {}

	/** Lets go of anything the card holds (its clock). */
	dispose(): void {}

	private menuLines(menu: CardMenu, width: number): string[] {
		const wide = width >= CARD_WIDE;
		const labelColumn = Math.min(
			wide ? 56 : 40,
			Math.max(...menu.choices.map((choice, index) => visibleWidth(`${index + 1}. ${choice.label}`))) + 3,
		);
		const lines = [` ${theme.bold(theme.fg("text", menu.title))}`];
		for (const [index, choice] of menu.choices.entries()) {
			const on = index === this.selected;
			const marker = on ? theme.fg("accent", "❯") : " ";
			const label = `${index + 1}. ${choice.label}`;
			const detailWords = [choice.recommended ? "recommended" : "", choice.detail ?? ""]
				.filter((word) => word)
				.join(" · ");
			const head = ` ${marker} ${theme.fg(on ? "accent" : "text", detailWords ? padCells(label, Math.max(labelColumn, visibleWidth(label) + 2)) : label)}`;
			const room = width - visibleWidth(head) - 1;
			const detail = detailWords && room > 8 ? theme.fg("dim", cutCells(detailWords, room)) : "";
			lines.push(cutCells(`${head}${detail}`, width));
		}
		const count = menu.choices.length;
		lines.push(
			` ${theme.fg("dim", `↑↓ or 1–${count} choose · enter ${menu.enterWord ?? "confirm"} · esc ${menu.escWord ?? "later"}`)}`,
		);
		return lines;
	}
}
