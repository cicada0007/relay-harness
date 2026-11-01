/**
 * THE TASK CARDS PART (wave 2 of the redesign, C-d and C-e; 30 Oct 2026). Puts one card into the chat each time a task
 * reaches a moment the person should see, read from the chat surface's board (D-104's `TaskView`s, the board
 * `relay status` prints):
 *
 *   - a parked question → the question card (C06, `question-card.ts`);
 *   - waiting at a plan limit → the plan-limit card (T21, `cap-card.ts`);
 *   - stopped because main is red → the main-is-red card (T22, `red-main-card.ts`);
 *   - any other stop → the honest stop card (C10, T15, P5, `stop-card.ts`);
 *   - Relay verifying an attempt → the verifying card (C07, T12, `verify-card.ts`), live while it runs;
 *   - proven → the proven card (C08, T13, `proven-card.ts`).
 *
 * Each moment shows once (M03: once per transition). What was already so when the chat opened is not shown again:
 * Home's Needs you has it, and every card's choice is also a slash command. The newest card that asks something takes
 * the menu keys (↑↓, digits, its letter keys, Enter, Esc) while the prompt is empty, and its key hint goes on the status
 * line ("↑↓ or 1–4 choose · enter answer · esc answer later", C06); nothing else changes how the chat types or sends.
 *
 * Match the canvas (30 Oct 2026): `/merge <task>` on a proven task shows the proof once more first (P4,
 * `merge-check-card.ts`); its "Fine as is" runs the merge verb itself.
 *
 * The canvas stack's wiring (30 Oct 2026): the asking card's box or row of keys stands in the prompt's place
 * (`card-prompt.ts`), and a card put in the chat turns the chat to its task (`ChatSurface.noteTask`), so the / palette
 * shows C11's ON THIS TASK.
 */

import { matchesKey, motionClock, runningGlyph } from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { taskRef } from "../../../cli/task-words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { CapCard } from "./cap-card.js";
import { CardPromptSlot } from "./card-prompt.js";
import type { ChatCard } from "./chat-card.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import { MergeCheckCard } from "./merge-check-card.js";
import { withOverlayVerbs } from "./overlays-part.js";
import { ProvenCard } from "./proven-card.js";
import { QuestionCard, questionKey } from "./question-card.js";
import { isRedMain, RedMainCard } from "./red-main-card.js";
import { StopCard } from "./stop-card.js";
import { VerifyCard, verifying } from "./verify-card.js";

export type TaskCardKind = "question" | "cap" | "red-main" | "stop" | "verify" | "proven";

/** Which card a task's view calls for now, if any. A parked question comes first: it is the one that needs the person. */
export function cardKindOf(view: TaskView): TaskCardKind | undefined {
	if (view.state === "needs-answer" && view.question) return "question";
	if (view.state === "waiting") return "cap";
	if (isRedMain(view)) return "red-main";
	if (view.state === "stopped") return "stop";
	if (view.state === "proven") return "proven";
	if (verifying(view)) return "verify";
	return undefined;
}

/**
 * The status line's words for the task a card is about while that card is the last thing in the chat (decision 13, the
 * T-pages form): T12 "upload-limits ⠧ verifying", T15 "#214 stopped", T22 "tests failing on main". A proven task, a
 * question and a plan-limit wait leave the counts as they are (T13, T21). `tick` is the shared motion clock's.
 */
export function cardFocusWords(view: TaskView, tick: number): string | undefined {
	if (isRedMain(view)) return "tests failing on main";
	if (view.state === "stopped") return `${view.name} stopped`;
	if (verifying(view)) return `${view.name} ${runningGlyph(tick)} verifying`;
	return undefined;
}

/** What makes a moment new: the same task stopping twice (after a retry) gets two cards; one stop gets one. */
export function cardKeyOf(view: TaskView, kind: TaskCardKind): string {
	switch (kind) {
		case "question":
			return `question:${view.id}:${questionKey(view)}`;
		case "cap":
			return `cap:${view.id}:${view.resumesAt ?? ""}`;
		case "verify":
			return `verify:${view.id}:${view.times.startedAt ?? ""}`;
		case "red-main":
		case "stop":
		case "proven":
			// A proven task moving from L1 to L2 is the same moment; a stop after a retry is a new one.
			return `${kind}:${view.id}:${view.times.finishedAt ?? view.times.startedAt ?? view.times.createdAt}`;
	}
}

/** The card for a view, of the kind it calls for. */
export function cardOf(
	kind: TaskCardKind,
	host: ChatSurfaceHost,
	view: TaskView,
	board: TaskBoard | undefined,
): ChatCard {
	switch (kind) {
		case "question":
			return new QuestionCard(host, view, board);
		case "cap":
			return new CapCard(host, view, board);
		case "red-main":
			return new RedMainCard(host, view, board);
		case "stop":
			return new StopCard(host, view, board);
		case "verify":
			return new VerifyCard(host, view, board);
		case "proven":
			return new ProvenCard(host, view, board);
	}
}

/** Watches the board and puts the cards into the chat. One per chat; `taskCardsPart` installs it. */
export class TaskCards {
	private readonly seen = new Set<string>();
	private readonly cards: ChatCard[] = [];
	private started = false;

	constructor(
		private readonly host: ChatSurfaceHost,
		/** Told each card put into the chat (the part notes its task for the / palette). */
		private readonly onCard?: (card: ChatCard) => void,
	) {}

	/** A new board: cards already in the chat follow their tasks, then each new moment gets its card. */
	setBoard(board: TaskBoard | undefined): void {
		if (!board) return;
		const byId = new Map(board.views.map((view) => [view.id, view]));
		for (const card of this.cards) {
			if (card.isFrozen()) continue;
			const view = byId.get(card.taskId());
			if (view) card.update(view, board);
		}
		const first = !this.started;
		this.started = true;
		for (const view of board.views) {
			const kind = cardKindOf(view);
			if (!kind) continue;
			const key = cardKeyOf(view, kind);
			if (this.seen.has(key)) continue;
			this.seen.add(key);
			// What was already so when the chat opened is Home's to show.
			if (first) continue;
			const card = cardOf(kind, this.host, view, board);
			this.cards.push(card);
			this.host.appendToChat(card);
			this.onCard?.(card);
		}
		// Cards that can never move again let go of their clocks.
		for (const card of this.cards) if (card.isFrozen()) card.dispose();
	}

	/** P4: the proof of a proven task once more, with the merge as a choice. */
	showProofCheck(view: TaskView, board: TaskBoard | undefined): void {
		const card = new MergeCheckCard(this.host, view, board);
		this.cards.push(card);
		this.host.appendToChat(card);
		this.onCard?.(card);
	}

	/** The newest card still asking, which takes the menu keys. */
	activeCard(): ChatCard | undefined {
		for (let index = this.cards.length - 1; index >= 0; index--) {
			const card = this.cards[index];
			if (card?.isActive()) return card;
		}
		return undefined;
	}

	/** Every card put into the chat, oldest first. */
	all(): readonly ChatCard[] {
		return this.cards;
	}

	dispose(): void {
		for (const card of this.cards) card.dispose();
	}
}

/**
 * P3 → P4: "Read the proof for PR #231" shows P4's card for that task. The cards part registers, per chat host, how to
 * show it; the recap's choices (another part, the same host) ask here. False when no proven task with a pull request
 * matches, or no chat installed the cards.
 */
const proofChecks = new WeakMap<ChatSurfaceHost, (ref: string) => boolean>();

export function showProofCheckFor(host: ChatSurfaceHost, ref: string): boolean {
	return proofChecks.get(host)?.(ref) ?? false;
}

/** The proven task with a pull request that `/merge <ref>` names: its id, name, number or issue ref. */
function provenWithPullRequest(board: TaskBoard | undefined, asked: string): TaskView | undefined {
	const view = board?.views.find(
		(each) =>
			[each.id, each.name, taskRef(each), each.pullRequest ? String(each.pullRequest.number) : ""].includes(
				asked.replace(/^#/u, ""),
			) || each.name === asked,
	);
	return view && view.state === "proven" && view.pullRequest ? view : undefined;
}

/** The part: the cards fed each board, and the newest asking card given the menu keys while the prompt is empty. */
export const taskCardsPart: ChatSurfacePart = {
	id: "task-cards",
	install(surface: ChatSurface, host: ChatSurfaceHost) {
		// "Review the diff here" and the other watch, diff and why choices open their overlay (C-f).
		const cardHost = withOverlayVerbs(host);
		let slot: CardPromptSlot | undefined;
		const cards = new TaskCards(cardHost, (card) => surface.noteTask(card.taskId()));
		// The asking card's menu stands in the prompt's place (C08, C10, P4, P5, T13, T15, T21, T22).
		slot = new CardPromptSlot(cardHost, surface, () => cards.activeCard());
		const stopBoard = surface.onBoard((board) => {
			cards.setBoard(board);
			slot?.sync();
		});
		const stopKeys = surface.addKeyHandler({
			id: "task-cards.menu",
			handle: (data, context) => cards.activeCard()?.handleKey(data, context) ?? false,
		});
		// Typed answers ("yes", "no", "2", "retry") reach the asking card, and the rest of a word after its key is not
		// typed into the prompt (`prompt-answers.ts`, 1 Nov 2026).
		const askedAt = new WeakMap<ChatCard, number>();
		const stopPrompt = surface.addPrompt({
			id: "task-cards",
			asking: () => cards.activeCard() !== undefined,
			askedAt: () => {
				const card = cards.activeCard();
				if (!card) return 0;
				if (!askedAt.has(card)) askedAt.set(card, host.now());
				return askedAt.get(card) ?? 0;
			},
			keys: () => cards.activeCard()?.answerKeys() ?? [],
			answer: (key) => {
				cards.activeCard()?.answer(key);
				slot?.sync();
			},
			state: () => {
				const card = cards.all().at(-1);
				return card ? card.answerState() : "none";
			},
		});
		// P4: Enter on `/merge <task>` for a proven task with a pull request shows the proof first.
		const stopMerge = surface.addKeyHandler({
			id: "task-cards.merge",
			handle: (data, context) => {
				if (!context.editorFocused || !matchesKey(data, "enter")) return false;
				const asked = /^\/merge\s+(\S+)\s*$/u.exec(host.editorText().trim())?.[1];
				if (!asked) return false;
				const board = host.board();
				const view = provenWithPullRequest(board, asked);
				if (!view) return false;
				host.setEditorText("");
				cards.showProofCheck(view, board);
				slot?.sync();
				return true;
			},
		});
		proofChecks.set(host, (ref) => {
			const board = host.board();
			const view = provenWithPullRequest(board, ref);
			if (!view) return false;
			cards.showProofCheck(view, board);
			slot?.sync();
			return true;
		});
		// The asking card's keys, on the status line (C06, C08, C10, P4, P5).
		const stopHint = surface.addStatusSegment({
			id: "task-cards.keys",
			side: "keys",
			order: 40,
			render: () => {
				const hint = cards.activeCard()?.menu()?.hint;
				return hint ? theme.fg("muted", hint) : undefined;
			},
		});
		// The task in focus, in the activity's place (T12 "upload-limits ⠧ verifying", T15 "#214 stopped", T22 "tests
		// failing on main"): the newest card, while it is the last thing in the chat. The card's own words first; else the
		// task's, read from the board (canvas round 2: #281's card words and #280's board words, one segment).
		const stopFocus = surface.addStatusSegment({
			id: "task-cards.focus",
			side: "left",
			order: 10,
			focus: true,
			zeroNeedYou: true,
			render: () => {
				const card = cards.all().at(-1);
				if (!card || !host.isLatestInChat(card)) return undefined;
				const view = host.board()?.views.find((each) => each.id === card.taskId());
				const words = card.statusWords() ?? (view ? cardFocusWords(view, motionClock.tick) : undefined);
				return words ? theme.fg("muted", words) : undefined;
			},
		});
		return () => {
			proofChecks.delete(host);
			stopFocus();
			stopHint();
			stopMerge();
			stopPrompt();
			stopKeys();
			stopBoard();
			slot?.dispose();
			slot = undefined;
			cards.dispose();
		};
	},
};
