/**
 * THE STATUS LINE (C01, T03, T04, T23, M03; wave 2 C-a, 30 Oct 2026; drawn as the canvas draws it since the
 * "match the canvas" pass of the same day). The one row under the prompt's lower rule (T00, the bottom three rows):
 *
 *     scriptonia main · 1 running · 1 queued ·  3  need you          claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%    ? keys
 *
 * - **Left, never cut:** the repository (bright), the branch, then this repository's task counts: "N running", and from
 *   100 columns "N waiting" and "N queued"; "idle" when nothing runs; then the needs-you count, its number drawn inverse
 *   (T00: inverse means "waiting for you" and nothing else), "1 needs you", "3 need you". Then the left segments parts
 *   register (a mode word, a key hint).
 * - **Right:** the plan meter (`core/plan-usage/status.ts`, M03's tiers and truncation order), the right segments parts
 *   register (dollars only when the chat runs on an API key, decision 4), then "? keys". What does not fit goes, the
 *   last segment first, then the meter narrows by M03's own order.
 * - **Narrow** (under 100 columns, T23): the meter joins the left side after a "·", in its compact form, and "?" sits at
 *   the right edge alone.
 * - Nothing wraps: on a line too narrow even for the left side, the left side is cut as a last resort.
 *
 * **Amendment, 31 Oct 2026 (canvas round 2, decision 13: this form on every screen, the C screens too).** A card's or
 * menu's key hint ("↑↓ or 1–4 choose · enter answer · esc answer later", C06) is no longer on the left, where it pushed
 * the meter off the line: it sits after the meter and before "? keys", as T05 draws "enter send · ctrl+j newline", and
 * the meter makes room for it by M03's own steps first ("5h 34% · wk 52%" → "34%·52"); when that is not enough, the
 * hint's items go, last first, so the meter never drops off the line while a hint shows. The task in focus can speak where "1 running" or "idle" would be (T12 "upload-limits ⠧
 * verifying · 0 need you", T15 "#214 stopped ·  1  needs you").
 *
 * Every value is read when it is drawn, from the latest board the chat read (`ChatSurfaceHost.board`); nothing here
 * reads a file.
 */

import { basename } from "node:path";
import { truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import type { TaskState, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, StatusSegmentContext } from "./chat-surface.js";

/** Columns between the left side and the right. */
const GAP = 2;
const SEP = " · ";
/** From this width the meter sits on the right with "? keys" after it (T03, T04); below, T23's narrow line. */
export const STATUS_WIDE = 100;
/** Between the meter and "? keys" (T03). */
const KEYS_GAP = 4;

/** The states that need the person (M02's Needs you section): an answer, a stop to look at, a proof to merge. */
export const NEEDS_YOU_STATES: readonly TaskState[] = ["needs-answer", "stopped", "proven"];

/**
 * What the status line counts. **Amendment, 30 Oct 2026 (first-run fixes).** A proven task was counted on its own,
 * "1 proven", not in "need you". **Amendment, 30 Oct 2026 (match the canvas).** Back to the canvas: every row of the
 * Needs you section counts, proven ones too (T04 "3 need you" over a ?, a ✗ and a ✓ row; T23 "2 need you" over a ✗ and
 * a ✓), since a proven task waits for the person's merge. `proven` is still counted for the screens that say it.
 */
export interface TaskCounts {
	needYou: number;
	working: number;
	waiting: number;
	queued: number;
	proven: number;
	/** Of the running ones, those Relay is checking now (T21's "1 verifying"). */
	verifying: number;
}

export function taskCounts(views: readonly TaskView[]): TaskCounts {
	const count = (states: readonly TaskState[]) => views.filter((view) => states.includes(view.state)).length;
	return {
		needYou: count(NEEDS_YOU_STATES),
		working: count(["running"]),
		waiting: count(["waiting"]),
		queued: count(["queued"]),
		proven: count(["proven"]),
		verifying: views.filter((view) => view.state === "running" && view.phase === "verifying").length,
	};
}

export interface StatusLineData {
	/** The folder the chat works in: its name stands for the repository before the first board is read. */
	cwd: () => string;
	branch: () => string | undefined;
	board: () => TaskBoard | undefined;
	/** The plan meter, at most `room` columns wide on a line `columns` wide, coloured; "" or undefined when none. */
	planMeter: (columns: number, room: number) => string | undefined;
	/** Whether the prompt has something typed in it (T05: the prompt's keys move to the status line). */
	typing?: () => boolean;
}

/** T05: while something is typed, the prompt's keys, between the meter and "? keys". */
export const TYPING_KEYS = "enter send · ctrl+j newline";

export class StatusLineComponent {
	constructor(
		private readonly surface: ChatSurface,
		private readonly data: StatusLineData,
	) {}

	render(width: number): string[] {
		if (width < 8) return [];
		const board = this.data.board();
		const context: StatusSegmentContext = { columns: width, board };
		const wide = width >= STATUS_WIDE;
		let left = this.left(context);
		const leftWidth = () => visibleWidth(left);
		if (leftWidth() >= width) return [truncateToWidth(left, width, "…")];
		let hints = this.hintItems(context);

		if (!wide) {
			// T23: "scriptonia main · 1 running ·  2  need you · claude 34%·52 │ codex 18%·30         ?"
			const keys = theme.fg("muted", "?");
			const room = width - leftWidth() - visibleWidth(SEP) - GAP - 1;
			const meter = room > 0 ? (this.data.planMeter(width, room) ?? "") : "";
			if (meter) left = `${left}${theme.fg("muted", SEP)}${meter}`;
			// A hint only where the line has room left after the meter; it is the first thing to go.
			const hintRoom = width - leftWidth() - 1 - KEYS_GAP - HINT_GAP;
			while (hints.length > 0 && visibleWidth(hintText(hints)) > hintRoom) hints = hints.slice(0, -1);
			if (hints.length > 0) left = `${left}${" ".repeat(KEYS_GAP)}${hintText(hints)}`;
			const pad = width - leftWidth() - 1;
			return [pad >= 1 ? `${left}${" ".repeat(pad)}${keys}` : left];
		}

		const extras = this.surface
			.statusSegments("right")
			.map((segment) => safeRender(() => segment.render(context)))
			.filter((text): text is string => !!text);
		const typing = this.data.typing?.() === true;
		const keys = theme.fg("muted", "? keys");
		// T05: while something is typed, the prompt's own keys are a hint like any card's, after the others.
		if (typing) hints = [...hints, ...TYPING_KEYS.split(HINT_SPLIT).map((item) => theme.fg("muted", item))];
		// Round 2 (decision 13, M03): the meter narrows by M03's own steps (resets, then "34%·52") before a hint item
		// goes, but it never drops out while a hint is shown: the hint's items go, last first, before that. The registered
		// right segments go after the hint, last first; only then does the meter take M03's last step.
		const roomFor = (hintItems: readonly string[], kept: readonly string[]) =>
			width -
			leftWidth() -
			GAP -
			visibleWidth(keys) -
			KEYS_GAP -
			kept.reduce((sum, text) => sum + visibleWidth(text) + GAP, 0) -
			(hintItems.length > 0 ? visibleWidth(hintText(hintItems)) + HINT_GAP : 0);
		const meterIn = (room: number) => (room > 0 ? (this.data.planMeter(width, room) ?? "") : "");
		const anyMeter = meterIn(Number.MAX_SAFE_INTEGER) !== "";
		let kept = [...extras];
		while (hints.length > 0 && anyMeter && meterIn(roomFor(hints, kept)) === "") hints = hints.slice(0, -1);
		while (kept.length > 0 && anyMeter && meterIn(roomFor(hints, kept)) === "") kept = kept.slice(0, -1);
		const meter = meterIn(roomFor(hints, kept));
		const right = [meter, ...kept].filter((text) => text !== "").join(" ".repeat(GAP));
		const hint = hints.length > 0 ? `${hintText(hints)}${" ".repeat(HINT_GAP)}` : "";
		const tail = right ? `${right}${" ".repeat(KEYS_GAP)}${hint}${keys}` : `${hint}${keys}`;
		const pad = width - leftWidth() - visibleWidth(tail);
		if (pad < GAP) return [left];
		return [truncateToWidth(`${left}${" ".repeat(pad)}${tail}`, width, "")];
	}

	invalidate(): void {
		// Read fresh on every render.
	}

	/** The key hints parts registered, as their " · " items in reading order, each still coloured. */
	private hintItems(context: StatusSegmentContext): string[] {
		const items: string[] = [];
		for (const segment of this.surface.statusSegments("keys")) {
			const text = safeRender(() => segment.render(context));
			if (!text) continue;
			for (const item of text.replace(SGR, "").split(HINT_SPLIT))
				if (item.trim()) items.push(theme.fg("muted", item));
		}
		return items;
	}

	private left(context: StatusSegmentContext): string {
		const board = context.board;
		const head = theme.bold(theme.fg("text", board?.repo ?? basename(this.data.cwd())));
		const branch = this.data.branch();
		// One rule (canvas round 2, #280 + #281): a `focus` segment (the task in front of the person) speaks where the
		// counts would be; then the needs-you count; then the other left segments. "0 need you" is said, plain, when a
		// segment asks for it (`zeroNeedYou`) or, from 100 columns, while something is going on or another segment follows.
		const focused: string[] = [];
		const others: string[] = [];
		let zeroNeedYou = false;
		for (const segment of this.surface.statusSegments("left")) {
			const text = safeRender(() => segment.render(context));
			if (!text) continue;
			(segment.focus === true ? focused : others).push(text);
			if (segment.zeroNeedYou) zeroNeedYou = true;
		}
		const parts: string[] = [];
		if (focused.length > 0) {
			// T12, T15: the task in front of the person instead of the counts, then what needs the person ("0 need you"
			// only while something runs, T12; a card not started yet says nothing more, T06).
			parts.push(...focused);
			const counts = board ? taskCounts(board.views) : undefined;
			const going = !!counts && counts.working + counts.waiting > 0;
			const needs = needYouWords(board, zeroNeedYou || (going && context.columns >= COUNTS_FULL_WIDTH));
			if (needs) parts.push(needs);
		} else {
			const words = countWords(board, context.columns, others.length > 0, zeroNeedYou);
			if (words) parts.push(words);
		}
		parts.push(...others);
		// T03: "scriptonia main · idle": the repository bright, the branch after one space, the rest quiet.
		const where = branch
			? `${head} ${branch === "detached" ? theme.fg("warning", branch) : theme.fg("muted", branch)}`
			: head;
		return [where, ...parts].join(theme.fg("muted", SEP));
	}
}

/** Between a key hint and "? keys" (T05: "enter send · ctrl+j newline   ? keys"). */
const HINT_GAP = 3;
/** A hint's items: "↑↓ choose", "enter confirm", … (the parts' own " · "). */
const HINT_SPLIT = / · /u;
// The colour codes a part may have put on its hint.
const SGR = /\x1b\[[0-9;]*m/gu;

function hintText(items: readonly string[]): string {
	return items.join(theme.fg("muted", SEP));
}

/** Below this width the left side counts only what is running and what needs you (T23, M03). */
export const COUNTS_FULL_WIDTH = 100;

/**
 * "1 running · 1 queued ·  3  need you", "idle", "idle ·  1  needs you"; "" before the first board (or outside a
 * repository). Under `COUNTS_FULL_WIDTH` columns, waiting and queued are left out (T23: the needs-you count first).
 *
 * **Amendment, 31 Oct 2026 (canvas round 2).** When nothing needs the person, "0 need you" is said in plain words
 * while something is going on (T12, T19, T21: a task running, waiting or queued) or another segment follows (T16's
 * lessons), from 100 columns, or wherever `zero` asks for it (T09); a quiet repository is just "idle" (T03).
 */
export function countWords(
	board: TaskBoard | undefined,
	columns = COUNTS_FULL_WIDTH,
	more = false,
	zero = false,
): string {
	if (!board) return "";
	const counts = taskCounts(board.views);
	const full = columns >= COUNTS_FULL_WIDTH;
	const words: string[] = [];
	// T21: a task Relay is checking is "verifying", not "running", from 100 columns.
	const running = full ? counts.working - counts.verifying : counts.working;
	if (running > 0) words.push(theme.fg("muted", `${running} running`));
	if (full && counts.waiting > 0) words.push(theme.fg("muted", `${counts.waiting} waiting`));
	if (full && counts.verifying > 0) words.push(theme.fg("muted", `${counts.verifying} verifying`));
	if (full && counts.queued > 0) words.push(theme.fg("muted", `${counts.queued} queued`));
	const busy = words.length > 0;
	if (!busy) words.push(theme.fg("muted", "idle"));
	const needs = needYouWords(board, zero || (full && (busy || more)));
	if (needs) words.push(needs);
	return words.join(theme.fg("muted", SEP));
}

/**
 * The needs-you count: its number inverse (T00: inverse means "waiting for you"), "1 needs you", "3 need you"; with
 * `zero`, "0 need you" in plain words when nothing does (nothing is waiting, so nothing is inverse); else "".
 */
export function needYouWords(board: TaskBoard | undefined, zero = false): string {
	const needing = board ? board.views.filter((view) => NEEDS_YOU_STATES.includes(view.state)) : [];
	const count = needing.length;
	if (count === 0) return zero && board ? theme.fg("muted", "0 need you") : "";
	// T22: one task, stopped on main's red tests, waiting for the answer to "allow these and continue?".
	const asks = count === 1 && needing[0]!.stop?.kind === "red-main";
	const words = asks ? "needs your answer" : count === 1 ? "needs you" : "need you";
	return `${theme.inverse(` ${count} `)}${theme.fg("muted", ` ${words}`)}`;
}

function safeRender(render: () => string | undefined): string | undefined {
	try {
		return render();
	} catch {
		return undefined;
	}
}
