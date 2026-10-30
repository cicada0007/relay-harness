/**
 * A CARD'S MENU IN THE PROMPT'S PLACE (the canvas stack's wiring, 30 Oct 2026). The canvas draws the asking card's menu
 * where the prompt would be: C08's and C10's "What now?" box, P4's and P5's accent box, and the row of keys between two
 * rules on T13, T15, T21 and T22 ("o open the PR   d review the diff here   …   or type to start something else").
 *
 * - The newest asking card (`TaskCards.activeCard`) with a `box` or `keys` menu takes the prompt's place through the
 *   chat's `replacePrompt` hook, while the prompt is empty and no other part holds the place (P3's choices, T10's
 *   question). C06's numbered rows stay inside its own card.
 * - Its keys are the card's (↑↓, digits, the letter keys, Enter, Esc). Any other key is typing: the prompt comes back
 *   with that key in it ("or type to start something else"), and that card's menu goes back under the card, where it
 *   still answers while the prompt is empty, as before.
 * - When the card stops asking (a choice made, Esc, something said after it), the prompt comes back.
 */

import type { Component } from "@relay/tui";
import type { ChatCard } from "./chat-card.js";
import type { ChatSurface, ChatSurfaceHost, KeyContext } from "./chat-surface.js";

/** The component that stands in the prompt's place for one card. */
export class CardMenuPrompt implements Component {
	focused = false;

	constructor(
		readonly card: ChatCard,
		private readonly slot: CardPromptSlot,
	) {}

	render(width: number): string[] {
		const rows = this.card.isActive() ? this.card.promptRows(width) : [];
		// The card stopped asking since the last frame: give the prompt back once this frame is drawn.
		if (rows.length === 0) queueMicrotask(() => this.slot.sync());
		return rows;
	}

	handleInput(data: string): void {
		this.slot.key(this, data);
	}

	invalidate(): void {}
}

/** Decides when an asking card's menu holds the prompt's place, and gives it back. One per chat. */
export class CardPromptSlot {
	private holding: CardMenuPrompt | undefined;
	/** Cards whose menu went back under the card because the person started typing. */
	private readonly letGo = new WeakSet<ChatCard>();

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly surface: Pick<ChatSurface, "dispatchKey">,
		private readonly activeCard: () => ChatCard | undefined,
	) {}

	/** The card whose menu is in the prompt's place now, if any. */
	held(): ChatCard | undefined {
		return this.holding?.card;
	}

	/** Takes the prompt's place for the asking card, or gives it back when no card asks there any more. */
	sync(): void {
		if (!this.host.replacePrompt) return;
		const card = this.activeCard();
		const wanted = card && this.fitsPrompt(card) ? card : undefined;
		if (this.holding && this.holding.card === wanted) return;
		if (this.holding) this.release();
		if (!wanted) return;
		// Someone else holds the place, or the person is typing: the menu stays under the card.
		if (this.host.promptReplacement?.() !== undefined) return;
		if (this.host.editorText() !== "") return;
		const prompt = new CardMenuPrompt(wanted, this);
		this.holding = prompt;
		wanted.setMenuInPrompt(true);
		this.host.replacePrompt(prompt);
	}

	/** A key while the menu holds the prompt's place. */
	key(prompt: CardMenuPrompt, data: string): void {
		if (prompt !== this.holding) return;
		const context: KeyContext = { editorFocused: true, editorEmpty: true, streaming: this.host.isStreaming() };
		if (prompt.card.handleKey(data, context)) {
			this.sync();
			return;
		}
		// Typing: the prompt comes back with the key, and this card's menu goes back under it.
		this.letGo.add(prompt.card);
		this.release();
		if (!this.surface.dispatchKey(data, context)) this.host.typeIntoEditor(data);
	}

	dispose(): void {
		if (this.holding) this.release();
	}

	private fitsPrompt(card: ChatCard): boolean {
		if (this.letGo.has(card)) return false;
		const style = card.menu()?.style;
		return style === "box" || style === "keys";
	}

	private release(): void {
		const prompt = this.holding;
		if (!prompt) return;
		this.holding = undefined;
		prompt.card.setMenuInPrompt(false);
		// Only give back what this slot put there.
		if (this.host.promptReplacement === undefined || this.host.promptReplacement() === prompt) {
			this.host.replacePrompt?.(undefined);
		}
	}
}
