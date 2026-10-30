/**
 * THE FULL-SCREEN VIEWS' HOST (decision 12; the canvas match, 30 Oct 2026). Watch (T09), one agent's transcript (C05)
 * and the diff review (T14, C09) are full screen as the canvas draws them; each is a `FullView`:
 *
 * - **Every row of the terminal is the view's**: its top rows, its body, and its bottom rows, which end in the status
 *   line exactly as that screen draws it (`statusRow`: the view's own left words, the plan meter on the right from the
 *   chat's own meter, `ChatSurfaceHost.planMeter`). Nothing of the chat shows through, and closing it gives the chat
 *   back exactly as it was: the view is an overlay, never a mode the chat is left in.
 * - **Esc closes** unless the view takes it (an agent's "esc interrupt claude"). `ctrl+]` is the leader (M06): within
 *   `LEADER_WAIT_MS` the next key is Relay's: `d` back to the chat, `b` the board, `n` the next agent, `s` stop this
 *   agent, `l` the task's log; `ctrl+]` again is a literal one, for the view to pass on. Any other key ends the wait
 *   and is the view's.
 * - Nothing wraps (T00 rule 7): each row is cut at the width and padded to it, so the view covers the chat under it.
 * - Motion (M01): a view's only moving cells are `runningGlyph`'s, on the chat's one clock.
 */

import { basename } from "node:path";
import { type Component, type Focusable, type OverlayHandle, truncateToWidth, visibleWidth } from "@relay/tui";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";

/** M06: the leader waits this long for its second key. */
export const LEADER_WAIT_MS = 1000;
/** M06: ctrl+] (0x1D). */
export const LEADER_KEY = "\x1d";

/** What the second key after the leader does. */
export type LeaderAction = "detach" | "board" | "next" | "stop" | "log" | "literal";

/** The leader's second keys (M06's table). */
export function leaderAction(data: string): LeaderAction | undefined {
	if (data === LEADER_KEY) return "literal";
	switch (data) {
		case "d":
			return "detach";
		case "b":
			return "board";
		case "n":
			return "next";
		case "s":
			return "stop";
		case "l":
			return "log";
		default:
			return undefined;
	}
}

/** Cuts a row at `width` and pads it to `width`. */
export function fitRow(line: string, width: number): string {
	const cut = visibleWidth(line) > width ? truncateToWidth(line, width, "") : line;
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** "scriptonia", "⎇ main": the repository and branch as a view's status line starts. */
export function repoWords(host: Pick<ChatSurfaceHost, "board" | "cwd" | "branch">): { repo: string; branch?: string } {
	const repo = host.board()?.repo ?? basename(host.cwd());
	const branch = host.branch?.();
	return { repo, ...(branch ? { branch } : {}) };
}

/**
 * A view's status line: its own left words, then the plan meter on the right (and `suffix` after it, T09's "? keys"),
 * dropped before the left side is ever cut.
 */
export function statusRow(
	host: Pick<ChatSurfaceHost, "planMeter">,
	left: string,
	width: number,
	options: { suffix?: string; gap?: number } = {},
): string {
	const suffix = options.suffix ?? "";
	const room = width - visibleWidth(left) - (options.gap ?? 2) - visibleWidth(suffix);
	const meter = room > 8 ? (host.planMeter?.(width, room) ?? "") : "";
	const right = `${meter}${suffix}`;
	if (!right) return left;
	const pad = Math.max(options.gap ?? 2, width - visibleWidth(left) - visibleWidth(right));
	return truncateToWidth(`${left}${" ".repeat(pad)}${right}`, width, "");
}

/** "key verb", bright key and quiet verb (T00). */
export function keyHint(key: string, verb: string): string {
	return `${theme.fg("text", key)} ${theme.fg("muted", verb)}`;
}

/** A full-screen view. Subclasses draw `top`, `body` and `bottom`, and take keys in `key`. */
export abstract class FullView implements Component, Focusable {
	focused = false;
	private handle: OverlayHandle | undefined;
	private closed = false;
	private leaderAt: number | undefined;
	private readonly onClosed: Array<() => void> = [];

	constructor(protected readonly host: ChatSurfaceHost) {}

	/** Shows it over the whole terminal and gives it the keyboard. (`_tall` is the Esc overlays' own; a view is always.) */
	open(_tall?: boolean): this {
		this.handle = this.host.showOverlay(this, { width: "100%", maxHeight: "100%", row: 0, col: 0 });
		this.host.focus(this);
		this.opened();
		this.host.requestRender();
		return this;
	}

	/** Closes it and gives the keyboard back to the prompt. Safe to call twice. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.closing();
		this.handle?.hide();
		for (const listener of this.onClosed.splice(0)) listener();
		this.host.focusEditor();
		this.host.requestRender();
	}

	/** Told once, when it closes. */
	whenClosed(listener: () => void): void {
		this.onClosed.push(listener);
	}

	get isClosed(): boolean {
		return this.closed;
	}

	/** Exactly the terminal's rows: top, the body filling what is left, bottom. */
	render(width: number): string[] {
		const height = Math.max(4, this.host.rows());
		const top = this.top(width);
		const bottom = this.bottom(width);
		const room = Math.max(0, height - top.length - bottom.length);
		const body = this.body(width, room).slice(0, room);
		while (body.length < room) body.push("");
		return [...top, ...body, ...bottom].slice(0, height).map((line) => fitRow(line, width));
	}

	handleInput(data: string): void {
		if (this.closed) return;
		const now = this.host.now();
		if (this.leaderAt !== undefined && now - this.leaderAt <= LEADER_WAIT_MS) {
			this.leaderAt = undefined;
			const action = leaderAction(data);
			if (action) {
				this.leader(action);
				this.host.requestRender();
				return;
			}
		} else if (data === LEADER_KEY) {
			this.leaderAt = now;
			this.host.requestRender();
			return;
		}
		this.leaderAt = undefined;
		if (this.key(data)) {
			this.host.requestRender();
			return;
		}
		if (data === "\x1b") this.close();
	}

	/** True while the leader waits for its second key. */
	leaderWaiting(): boolean {
		return this.leaderAt !== undefined && this.host.now() - this.leaderAt <= LEADER_WAIT_MS;
	}

	invalidate(): void {}

	/** The leader's second key. By default `d` and `b` go back to the chat; a view adds the rest. */
	protected leader(action: LeaderAction): void {
		if (action === "detach") this.close();
		else if (action === "board") {
			this.close();
			void this.host.runTaskVerb("status");
		}
	}

	protected abstract top(width: number): string[];
	protected abstract body(width: number, height: number): string[];
	protected abstract bottom(width: number): string[];
	/** Takes a key; false for keys it ignores (Esc then closes). */
	protected abstract key(data: string): boolean;

	protected opened(): void {}
	protected closing(): void {}
}
