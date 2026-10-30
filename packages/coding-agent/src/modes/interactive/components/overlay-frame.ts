/**
 * THE FRAME EVERY ESC OVERLAY SHARES (wave 2 of the redesign, C-f; 30 Oct 2026). T09 watch, T14/C09 diff review, T16
 * lessons, T17 why, T18/C11 the command palette, T19 keys and T24 config each draw inside one of these:
 *
 *     watch claude · upload-limits  ⠹ Working 7m 03s                                  ← the title row
 *     ────────────────────────────────────────────────────────────────────────────
 *     …the body, cut at the width, scrolled to keep the selection in view…
 *     ────────────────────────────────────────────────────────────────────────────
 *     ↑↓ move   enter choose   esc close                                             ← the keys, "key then verb"
 *
 * The rules all of them keep (decision 2, T00, M01):
 * - **Esc closes**, always, and gives the keyboard back to the prompt. Nothing here is a full-screen mode: an overlay
 *   sits over the chat for as long as the person wants it, and the chat and its scrollback are untouched under it.
 * - **Nothing wraps** (T00 rule 7): every line is cut at the width, so 80×24 drops what does not fit from the right.
 * - **Reduced motion is respected**: the only moving cell an overlay may draw is `runningGlyph`'s, which is a still ●
 *   under reduced or off motion. Nothing fades, slides or blinks; opening and closing are one frame.
 *
 * `LineDraft` is the one-line composer several of them use (watch's steer, review's comment, the palette's filter,
 * lessons' rewording): typed text, ⌫, ctrl+u, a paste kept on one line. Nothing typed is lost on Esc; the overlay that
 * owns the draft decides where it goes.
 */

import {
	type Component,
	decodeKittyPrintable,
	type Focusable,
	matchesKey,
	type OverlayHandle,
	type OverlayOptions,
	truncateToWidth,
	visibleWidth,
} from "@relay/tui";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";

/** Cuts a line at `width` and pads it to exactly `width`, so the overlay covers the chat under it. */
export function fitLine(line: string, width: number): string {
	const cut = truncateToWidth(line, width, "…");
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** A rule row, in the rule colour (T00: rules are lines only). */
export function rule(width: number): string {
	return theme.fg("borderMuted", "─".repeat(Math.max(0, width)));
}

/** "key then verb", the T00 key-hint form: `↑↓ move`. */
export function hint(key: string, verb: string): string {
	return `${theme.fg("text", key)} ${theme.fg("dim", verb)}`;
}

export function hints(pairs: ReadonlyArray<readonly [string, string]>): string {
	return pairs.map(([key, verb]) => hint(key, verb)).join("   ");
}

/** The rows a body may use: the overlay's height less its title, two rules and key row. */
export function bodyRows(height: number, extra = 0): number {
	return Math.max(1, height - 4 - extra);
}

/** The first row to draw so `selected` stays in view, given the last `top`. */
export function scrollTop(top: number, selected: number, rows: number, total: number): number {
	let next = Math.min(top, Math.max(0, total - rows));
	if (selected < next) next = selected;
	if (selected >= next + rows) next = selected - rows + 1;
	return Math.max(0, next);
}

/** Draws title, rule, body, rule, keys: the frame every overlay here shares. */
export function frame(input: {
	width: number;
	title: string;
	body: readonly string[];
	keys: string;
	/** Rows between the body and the keys: a composer, a question. Under the second rule. */
	footer?: readonly string[];
}): string[] {
	const { width } = input;
	return [
		fitLine(input.title, width),
		rule(width),
		...input.body.map((line) => fitLine(line, width)),
		rule(width),
		...(input.footer ?? []).map((line) => fitLine(line, width)),
		fitLine(input.keys, width),
	];
}

/**
 * Where an overlay sits: over the whole width, against the bottom of the terminal, never taller than it. The chat's
 * scrollback above is not touched, so closing it leaves the screen exactly as it was.
 */
export function overlayOptions(host: Pick<ChatSurfaceHost, "rows">, tall: boolean): OverlayOptions {
	return {
		width: "100%",
		anchor: "bottom-left",
		maxHeight: tall ? "100%" : Math.max(8, host.rows()),
	};
}

/** The height an overlay draws at: all the rows for watch and review, else what it needs, at most every row. */
export function overlayHeight(host: Pick<ChatSurfaceHost, "rows">, wanted?: number): number {
	const rows = Math.max(8, host.rows());
	return wanted === undefined ? rows : Math.min(rows, Math.max(6, wanted));
}

/** An Esc overlay's component: drawn by `render`, keys by `handleKey`, which returns false for keys it ignores. */
export abstract class EscOverlay implements Component, Focusable {
	focused = false;
	private handle: OverlayHandle | undefined;
	private closed = false;

	constructor(protected readonly host: ChatSurfaceHost) {}

	/** Shows it over the chat and gives it the keyboard. */
	open(tall: boolean): this {
		this.handle = this.host.showOverlay(this, overlayOptions(this.host, tall));
		this.onOpen();
		return this;
	}

	/** Closes it and gives the keyboard back to the prompt. Safe to call twice. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.onClose();
		this.handle?.hide();
		this.host.focusEditor();
		this.host.requestRender();
	}

	get isClosed(): boolean {
		return this.closed;
	}

	handleInput(data: string): void {
		if (this.closed) return;
		if (this.handleKey(data)) {
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			this.close();
			return;
		}
	}

	invalidate(): void {}

	abstract render(width: number): string[];

	/** Takes a key before Esc does; Esc closes unless this took it. */
	protected abstract handleKey(data: string): boolean;

	protected onOpen(): void {}
	protected onClose(): void {}
}

/** One line of text being typed. */
export class LineDraft {
	private value = "";
	private pasting = false;

	constructor(initial = "") {
		this.value = initial;
	}

	get text(): string {
		return this.value;
	}

	set(text: string): void {
		this.value = text;
	}

	clear(): void {
		this.value = "";
	}

	/**
	 * Takes a key that edits the line: printable text, ⌫, ctrl+u, ctrl+w, and a bracketed paste (its newlines become
	 * spaces, so a paste never sends). False for any other key, which the overlay handles.
	 */
	handle(data: string): boolean {
		if (data.includes("\x1b[200~") || this.pasting) {
			const start = data.includes("\x1b[200~");
			const end = data.includes("\x1b[201~");
			const text = data.replace("\x1b[200~", "").replace("\x1b[201~", "");
			this.value += text.replace(/[\r\n\t]+/gu, " ");
			this.pasting = start ? !end : !end && this.pasting;
			return true;
		}
		if (matchesKey(data, "backspace")) {
			this.value = [...this.value].slice(0, -1).join("");
			return true;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.value = "";
			return true;
		}
		if (matchesKey(data, "ctrl+w")) {
			this.value = this.value.replace(/\S+\s*$/u, "");
			return true;
		}
		const printable = printableOf(data);
		if (printable === undefined) return false;
		this.value += printable;
		return true;
	}

	/** The line as the composer draws it: the prompt, the text, then a block cursor. */
	render(prompt: string, placeholder: string, width: number, focused: boolean): string {
		const cursor = focused ? theme.inverse(" ") : "";
		const shown = this.value
			? theme.fg("text", tail(this.value, Math.max(1, width - visibleWidth(prompt) - 2)))
			: theme.fg("dim", placeholder);
		return `${prompt}${this.value ? shown : ""}${cursor}${this.value ? "" : shown}`;
	}
}

/** The visible end of a long line, so the cursor end is what shows. */
function tail(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	const chars = [...text];
	let out = "";
	for (let index = chars.length - 1; index >= 0; index--) {
		const next = chars[index] + out;
		if (visibleWidth(next) > width - 1) break;
		out = next;
	}
	return `…${out}`;
}

/** The text a key types, or undefined for a key that types nothing (arrows, enter, ctrl+…). */
export function printableOf(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return kitty;
	if (data.length === 0 || data.startsWith("\x1b")) return undefined;
	for (const char of data) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return undefined;
	}
	return data;
}

/** A plain single key the person pressed: "j", "]", "?" (kitty-encoded or not). */
export function keyChar(data: string): string | undefined {
	const printable = printableOf(data);
	return printable !== undefined && [...printable].length === 1 ? printable : undefined;
}
