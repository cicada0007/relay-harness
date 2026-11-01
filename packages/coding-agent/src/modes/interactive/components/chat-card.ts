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
import { box, type FrameTone, rule } from "./card-frame.js";
import type { ChatSurfaceHost, KeyContext } from "./chat-surface.js";
import { numberedKeys, type PromptKey } from "./prompt-answers.js";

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
	/** C06 "recommended": said before the detail, and the choice the menu starts on. */
	recommended?: boolean;
	/**
	 * Its key in a flat card's question row (T13 "o open the PR", T15 "Y yes"). A capital key is the default: Enter takes
	 * it. A key that starts with "/" is a command shown as a hint ("/why how this was decided"); typing it runs it.
	 */
	key?: string;
	action: CardAction;
	/** What the card says once it is picked: "Answered: no, use the Redis in the sandbox". */
	done?: string;
}

/**
 * How a card asks: `box` a numbered menu in its own box under the card (C08, C10, P4, P5); `keys` one row of keys between
 * two rules (T13, T15, T21, T22); `inline` numbered rows the card draws inside its own box (C06).
 */
export type CardMenuStyle = "box" | "keys" | "inline";

export interface CardMenu {
	style: CardMenuStyle;
	/** A `box` menu's frame: the rule colour (C08, C10) unless it says otherwise (the accent, P4 and P5). */
	tone?: FrameTone;
	/** "What now?", "Retry #214 with WebKit?", "Add WebKit and retry now?". Unset: no title row. */
	title?: string;
	choices: CardChoice[];
	/** What the status line says while this menu has the keys: "↑↓ choose · enter confirm · l log · esc back". */
	hint?: string;
	/** Keys the menu takes besides its choices, while the prompt is empty: C08's "l log", P4's "d full diff". */
	extra?: Array<{ key: string; action: CardAction }>;
	/** Words after a `keys` row's keys: T13 "or type to start something else". */
	trailer?: string;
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
export abstract class ChatCard implements Component {
	protected view: TaskView;
	protected board: TaskBoard | undefined;
	private selected = 0;
	private frozen = false;
	/** Set once a choice was made, or Esc let the menu go: what to say instead of the menu. */
	private outcome: string | undefined;
	protected tick = 0;
	/** The width the card was last drawn at; its menu's shape (box or keys) follows it. */
	private drawnWidth: number | undefined;
	/** True while the menu is drawn in the prompt's place (`card-prompt.ts`) rather than under the card. */
	private menuInPrompt = false;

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
	 * Added 31 Oct 2026 (canvas round 2, decision 13): what the status line says for this card's task while the card is
	 * the last thing in the chat, in place of "1 running" or "idle" (T12 "upload-limits ⠧ verifying", T15 "#214
	 * stopped"). Undefined for a card the canvas gives no words (T13's proven card: the counts stay).
	 */
	statusWords(): string | undefined {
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

	/**
	 * Whether the menu draws in the prompt's place (C08, C10, P4, P5, T13, T15, T21, T22 draw it there) or under the
	 * card. `card-prompt.ts` sets it while it holds the prompt's place for this card.
	 */
	setMenuInPrompt(on: boolean): void {
		if (this.menuInPrompt === on) return;
		this.menuInPrompt = on;
		this.host.requestRender();
	}

	/**
	 * The menu's rows as the prompt's place draws them: a `box` menu's box, or a `keys` menu's row between its two rules.
	 * Empty when the card is not asking (or its menu is drawn inside the card, C06).
	 */
	promptRows(width: number): string[] {
		const menu = this.menu();
		if (!menu || menu.style === "inline" || menu.choices.length === 0 || !this.asking()) return [];
		const rows = menu.style === "keys" ? this.keyRows(menu, width).slice(1) : this.boxRows(menu, width);
		return rows.map((line) => (visibleWidth(line) <= width ? line : truncateToWidth(line, width, "…")));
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

	/**
	 * Added 1 Nov 2026 (developer-grade round): the keys the menu shows, for typed answers (`prompt-answers.ts`). A row
	 * of keys gives its letters (the capital, or "y", is the yes; "n" the no); a numbered menu its digits, with the yes
	 * and no read from the choices' words ("Yes, add WebKit and retry", "Leave it for later"). Empty while not asking.
	 */
	answerKeys(): PromptKey[] {
		const menu = this.menu();
		if (!menu || !this.isActive()) return [];
		const keys: PromptKey[] = [];
		const lettered = menu.choices.filter((choice) => choice.key && !choice.key.startsWith("/"));
		for (const choice of lettered) {
			const key = choice.key as string;
			const first = choice.label
				.trim()
				.toLowerCase()
				.split(/[\s,.—-]+/u)[0];
			keys.push({
				key,
				...(first && first.length > 1 ? { words: [first] } : {}),
				...(key.toLowerCase() === "y" || (/^[A-Z]$/u.test(key) && !keys.some((each) => each.yes))
					? { yes: true }
					: {}),
				...(key.toLowerCase() === "n" ? { no: true } : {}),
			});
		}
		if (menu.style !== "keys") {
			const numbered = numberedKeys(menu.choices.map((choice) => choice.label));
			const lettersSayYes = keys.some((each) => each.yes);
			const lettersSayNo = keys.some((each) => each.no);
			for (const each of numbered) {
				keys.push({
					key: each.key,
					...(each.words ? { words: each.words } : {}),
					...(each.yes && !lettersSayYes ? { yes: true } : {}),
					...(each.no && !lettersSayNo ? { no: true } : {}),
				});
			}
		}
		for (const extra of menu.extra ?? []) keys.push({ key: extra.key });
		// A question with no "no" of its own ("Retry login-loops-safari with webkit?" offers yes, a branch, close):
		// "no" is Esc, leave it for later, the safe answer (K19). The task stays in Needs you.
		if (!keys.some((each) => each.no)) keys.push({ key: "\x1b", no: true });
		return keys;
	}

	/** The person chose `key`, typed as a word or pressed: a digit picks that choice and confirms it. */
	answer(key: string): void {
		const menu = this.menu();
		if (!menu || !this.isActive()) return;
		if (/^[1-9]$/u.test(key) && menu.style !== "keys") {
			const index = Number(key) - 1;
			if (index < menu.choices.length) void this.choose(index);
			return;
		}
		this.handleKey(key, { editorFocused: true, editorEmpty: true, streaming: false });
	}

	/** Words that change when the card acts on a key: asking, or the choice it settled on. */
	answerState(): string {
		return `${this.isActive()}:${this.outcome ?? ""}`;
	}

	/** The menu's keys, while the card is active and the prompt is empty. True when the card took the key. */
	handleKey(data: string, context: KeyContext): boolean {
		if (!this.isActive() || !context.editorFocused || !context.editorEmpty) return false;
		const menu = this.menu();
		if (!menu) return false;
		const count = menu.choices.length;
		// A flat card's question row has no pointer, so ↑↓ stay the prompt's (its history).
		if (menu.style !== "keys" && matchesKey(data, "up")) {
			this.selected = (this.selected + count - 1) % count;
			this.host.requestRender();
			return true;
		}
		if (menu.style !== "keys" && matchesKey(data, "down")) {
			this.selected = (this.selected + 1) % count;
			this.host.requestRender();
			return true;
		}
		if (menu.style !== "keys" && /^[1-9]$/u.test(data) && Number(data) <= count) {
			this.selected = Number(data) - 1;
			this.host.requestRender();
			return true;
		}
		const keyed = menu.choices.findIndex(
			(choice) => choice.key && !choice.key.startsWith("/") && choice.key.toLowerCase() === data.toLowerCase(),
		);
		if (data.length === 1 && keyed >= 0) {
			void this.choose(keyed);
			return true;
		}
		const extra = data.length === 1 ? menu.extra?.find((each) => each.key === data) : undefined;
		if (extra) {
			void this.act(extra.action);
			return true;
		}
		if (matchesKey(data, "enter")) {
			if (menu.style === "keys") {
				// Enter takes the default (the capital key); a row of keys without one leaves Enter to the prompt.
				const fallback = menu.choices.findIndex((choice) => choice.key && /^[A-Z]$/u.test(choice.key));
				if (fallback < 0) return false;
				void this.choose(fallback);
				return true;
			}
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
		await this.act(choice.action);
	}

	/** Runs one action: verbs into the chat, a command into the prompt, a link in the browser, or nothing. */
	protected async act(action: CardAction): Promise<void> {
		switch (action.kind) {
			case "verbs":
				// A chain (`snapshot … && retry`) stops at the first verb that failed, as `&&` does.
				for (const step of action.steps) {
					if ((await this.host.runTaskVerb(step.verb, step.args)) === false) break;
				}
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

	/** True while the menu shows: no choice made, Esc not pressed, and nothing said after the card. */
	protected asking(): boolean {
		return this.outcome === undefined && !this.frozen;
	}

	/** The words that took the menu's place, if any. */
	protected outcomeWords(): string | undefined {
		return this.outcome;
	}

	/** The width the card is drawn at: the last render's, else the terminal's. */
	protected width(): number {
		return this.drawnWidth ?? this.host.columns();
	}

	render(width: number): string[] {
		this.drawnWidth = width;
		if (!this.frozen && !this.host.isLatestInChat(this)) this.freeze();
		const context: CardContext = {
			board: this.board,
			now: this.host.now(),
			width,
			tick: this.tick,
			live: !this.frozen && this.outcome === undefined,
		};
		const lines = [...this.rows(context)];
		const menu = this.menu();
		if (menu?.style !== "inline") {
			if (this.outcome) lines.push("", ` ${theme.fg("dim", this.outcome)}`);
			else if (this.outcome === undefined && menu && menu.choices.length > 0 && !this.frozen && !this.menuInPrompt) {
				lines.push(...(menu.style === "keys" ? this.keyRows(menu, width) : this.boxRows(menu, width)));
			}
		}
		// T00 rule 7: nothing wraps; a row too long for the terminal ends in "…".
		return lines.map((line) => (visibleWidth(line) <= width ? line : truncateToWidth(line, width, "…")));
	}

	invalidate(): void {}

	/** Lets go of anything the card holds (its clock). */
	dispose(): void {}

	/**
	 * The numbered choices, `width` columns wide: the selected one with ❯ in the accent colour, each detail in a quiet
	 * column three cells after the longest label that has one (P4, P5).
	 */
	protected choiceRows(menu: CardMenu, width: number): string[] {
		const labelOf = (index: number, choice: CardChoice) => `${index + 1}. ${choice.label}`;
		const detailed = menu.choices
			.map((choice, index) => (choice.detail || choice.recommended ? visibleWidth(labelOf(index, choice)) : 0))
			.filter((size) => size > 0);
		const column = detailed.length > 0 ? 2 + Math.max(...detailed) + 3 : 0;
		return menu.choices.map((choice, index) => {
			const on = index === this.selected;
			const label = labelOf(index, choice);
			const head = on ? theme.fg("accent", `❯ ${label}`) : `  ${theme.fg("text", label)}`;
			const words = [choice.recommended ? "recommended" : "", choice.detail ?? ""]
				.filter((word) => word)
				.join(" · ");
			if (!words) return cutCells(head, width);
			const gap = Math.max(2, column - 2 - visibleWidth(label));
			const room = width - (2 + visibleWidth(label) + gap);
			// The detail goes first when the row is short of room.
			return room > 8
				? `${head}${" ".repeat(gap)}${theme.fg("muted", cutCells(words, room))}`
				: cutCells(head, width);
		});
	}

	/** C08, C10, P4, P5: the menu in its own box under the card, its title first when it has one. */
	private boxRows(menu: CardMenu, width: number): string[] {
		const inner = width - 4;
		const rows = [...(menu.title ? [theme.bold(theme.fg("text", menu.title))] : []), ...this.choiceRows(menu, inner)];
		return box(width, menu.tone ?? "rule", undefined, rows);
	}

	/** T13, T15, T21, T22: one row of keys between two rules, the question first. */
	private keyRows(menu: CardMenu, width: number): string[] {
		const parts: string[] = [];
		if (menu.title) parts.push(theme.fg("text", `? ${menu.title}`));
		for (const choice of menu.choices) {
			if (!choice.key) continue;
			parts.push(`${theme.fg("text", choice.key)} ${theme.fg("muted", choice.label)}`);
		}
		if (menu.trailer) parts.push(theme.fg("muted", menu.trailer));
		return ["", rule(width), cutCells(parts.join("   "), width), rule(width)];
	}
}
