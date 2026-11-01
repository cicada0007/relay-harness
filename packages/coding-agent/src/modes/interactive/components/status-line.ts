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
 * **Amendment, 31 Oct 2026 (canvas round 2b).** Measured against the canvas, a card's or menu's keys after the meter
 * lowered every screen that draws one: C03, C06, C08, C10, C11, C12, P1, P3, P4 and P5 all draw them on the LEFT, after
 * the needs-you count and in place of the counts and the task's own words ("scriptonia ⎇ main ·  3  need you · ↑↓ or
 * 1–4 choose · enter answer · esc answer later", P1 "scriptonia · main · enter go · esc cancel"), with the meter whole
 * on the right. So from 100 columns a hint is drawn there; the meter still narrows by M03's steps first, and the hint's
 * items go, last first, before the meter would drop. Only the prompt's own keys while something is typed (T05) stay
 * between the meter and "? keys". And when the counts are too long for even the compact meter (T16's lessons beside a
 * busy board), the counts take their under-100 form ("1 running ·  3  need you") before the meter drops.
 *
 * Every value is read when it is drawn, from the latest board the chat read (`ChatSurfaceHost.board`); nothing here
 * reads a file.
 */

import { existsSync } from "node:fs";
import { basename } from "node:path";
import { truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import type { TaskState, TaskView } from "../../../core/tasks/view.js";
import { displayFolder, findGitPaths } from "../../../utils/git.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, StatusSegmentContext } from "./chat-surface.js";

/** Columns between the left side and the right. */
const GAP = 2;
const SEP = " · ";
/** From this width the meter sits on the right with "? keys" after it (T03, T04); below, T23's narrow line. */
export const STATUS_WIDE = 100;
/** Between the meter and "? keys" (T03). */
const KEYS_GAP = 4;

/**
 * The states that need the person (M02's Needs you section): an answer, a stop to look at, a proof to merge.
 *
 * **Amendment, 1 Nov 2026 (the written design spec): the one rule for the needs-you COUNT, everywhere it is shown**
 * (status line, window title, `relay status`, the watch view, the agent transcript): the rows of the Needs you section,
 * these three states. Foundations §3 makes all three the states that notify; decision 13 puts the T-pages status line
 * on every screen, and the T and C boards count the section (T04 "3 need you" over ?, ✗, ✓; T23 and C01 "2 need you"
 * over ✗ and ✓; T13 "1 needs you" over a proven task; T15 over a stopped one). M03's Data table ("counts of needs
 * your answer"), M01, M02 and P3 count only the open question; they are the exceptions. The recap's "? 1 needs you · ✗ 1
 * stopped · ✓ 1 proven" is a breakdown by state, not this count.
 */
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
		let hints = this.hintItems(context);
		// Round 2b: from 100 columns a card's keys are on the left, after the needs-you count (C03, C06, P1, P4, P5).
		const hinted = wide && hints.length > 0;
		let left = hinted ? this.hintedLeft(context, hints) : this.left(context);
		const leftWidth = () => visibleWidth(left);
		if (leftWidth() >= width && !hinted) return [truncateToWidth(left, width, "…")];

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
		// While a card or menu has the keys, "?" is not the keys help, and none of those screens draws it (C03, C06, P1–P5).
		const keys = hinted ? "" : theme.fg("muted", "? keys");
		const keysWidth = keys ? visibleWidth(keys) + KEYS_GAP : 0;
		// The left hint (round 2b): its items go, last first, until the compact meter fits beside it; the right side then
		// carries only the typing keys.
		const meterAt = (room: number) => (room > 0 ? (this.data.planMeter(width, room) ?? "") : "");
		if (hinted) {
			const rightRoom = () => width - leftWidth() - GAP - keysWidth;
			const meterShown = meterAt(Number.MAX_SAFE_INTEGER) !== "";
			while (hints.length > 1 && (leftWidth() + GAP >= width || (meterShown && meterAt(rightRoom()) === ""))) {
				hints = hints.slice(0, -1);
				left = this.hintedLeft(context, hints);
			}
			if (leftWidth() >= width) return [truncateToWidth(left, width, "…")];
			hints = [];
		} else if (this.data.planMeter(width, Number.MAX_SAFE_INTEGER)) {
			// T16: counts too long for even the compact meter take their under-100 form before the meter drops.
			const room = width - leftWidth() - GAP - keysWidth;
			if (meterAt(room) === "") left = this.left(context, true);
		}
		// T05: while something is typed, the prompt's own keys are a hint, between the meter and "? keys".
		if (typing) hints = [...hints, ...TYPING_KEYS.split(HINT_SPLIT).map((item) => theme.fg("muted", item))];
		// Round 2 (decision 13, M03): the meter narrows by M03's own steps (resets, then "34%·52") before a hint item
		// goes, but it never drops out while a hint is shown: the hint's items go, last first, before that. The registered
		// right segments go after the hint, last first; only then does the meter take M03's last step.
		const roomFor = (hintItems: readonly string[], kept: readonly string[]) =>
			width -
			leftWidth() -
			GAP -
			keysWidth -
			kept.reduce((sum, text) => sum + visibleWidth(text) + GAP, 0) -
			(hintItems.length > 0 ? visibleWidth(hintText(hintItems)) + HINT_GAP : 0);
		const meterIn = meterAt;
		const anyMeter = meterIn(Number.MAX_SAFE_INTEGER) !== "";
		let kept = [...extras];
		while (hints.length > 0 && anyMeter && meterIn(roomFor(hints, kept)) === "") hints = hints.slice(0, -1);
		while (kept.length > 0 && anyMeter && meterIn(roomFor(hints, kept)) === "") kept = kept.slice(0, -1);
		const meter = meterIn(roomFor(hints, kept));
		const right = [meter, ...kept].filter((text) => text !== "").join(" ".repeat(GAP));
		const hint = hints.length > 0 ? `${hintText(hints)}${" ".repeat(HINT_GAP)}` : "";
		const tail = right ? `${right}${keys || hint ? " ".repeat(KEYS_GAP) : ""}${hint}${keys}` : `${hint}${keys}`;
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

	/**
	 * Round 2b: the left side while a card or menu shows its keys: the repository and branch, what needs the person (no
	 * "0 need you"), then the keys (C06 "scriptonia main ·  3  need you · ↑↓ or 1–4 choose · enter answer · esc answer
	 * later", P1 "scriptonia main · enter go · esc cancel"). The counts and the task's own words give way to them.
	 */
	private hintedLeft(context: StatusSegmentContext, hints: readonly string[]): string {
		const needs = needYouWords(context.board, false);
		return [this.where(context), ...(needs ? [needs] : []), hintText(hints)].join(theme.fg("muted", SEP));
	}

	private project: { cwd: string; at: number; root: string | null | undefined } | undefined;

	/**
	 * The repository folder `cwd` is in; null for a folder that exists and is in none (the home folder, a plain folder);
	 * undefined when it cannot be told (a folder that does not exist here). Read again every few seconds, so a folder
	 * made a repository while the chat is open shows as one.
	 */
	private projectOf(cwd: string): string | null | undefined {
		const now = Date.now();
		if (this.project && this.project.cwd === cwd && now - this.project.at < 5_000) return this.project.root;
		const root = existsSync(cwd) ? (findGitPaths(cwd)?.repoDir ?? null) : undefined;
		this.project = { cwd, at: now, root };
		return root;
	}

	/**
	 * "scriptonia main": the repository bright, the branch after one space (T03). **Amendment, 1 Nov 2026
	 * (developer-grade round).** Outside a repository it names the folder as T01 does, "~ · not a repo", never the
	 * folder's last name: in ~ that was the person's own name ("scriptonia main" in the founder's home folder, which is
	 * a git repository with no commits and so was read as one; `findGitPaths` no longer takes the home folder for one).
	 */
	private where(context: StatusSegmentContext): string {
		const cwd = this.data.cwd();
		const project = context.board ? undefined : this.projectOf(cwd);
		if (!context.board && project === null) {
			return `${theme.bold(theme.fg("text", displayFolder(cwd)))}${theme.fg("muted", `${SEP}not a repo`)}`;
		}
		const head = theme.bold(theme.fg("text", context.board?.repo ?? basename(project ?? cwd)));
		const branch = this.data.branch();
		return branch
			? `${head} ${branch === "detached" ? theme.fg("warning", branch) : theme.fg("muted", branch)}`
			: head;
	}

	/** `compact`: the counts in their under-100 form (T16, when the full form leaves no room for the meter). */
	private left(context: StatusSegmentContext, compact = false): string {
		const board = context.board;
		const columns = compact ? Math.min(context.columns, COUNTS_FULL_WIDTH - 1) : context.columns;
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
			const needs = needYouWords(board, zeroNeedYou || (going && columns >= COUNTS_FULL_WIDTH));
			if (needs) parts.push(needs);
		} else {
			const words = countWords(board, columns, others.length > 0, zeroNeedYou);
			if (words) parts.push(words);
		}
		parts.push(...others);
		// T03: "scriptonia main · idle": the repository bright, the branch after one space, the rest quiet.
		return [this.where(context), ...parts].join(theme.fg("muted", SEP));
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
 * The needs-you count: its number inverse (T00: inverse means "waiting for you"), "1 needs you", "3 need you"; "" when
 * nothing needs the person.
 *
 * **Amendment, 1 Nov 2026 (design spec K17, decision 14).** The count is hidden at 0, on every screen: "0 need you" is
 * never drawn, though T09–T12, T16, T19–T21 and C07–C10 draw it. `zero` is kept for the callers that still pass it
 * and no longer changes anything.
 */
export function needYouWords(board: TaskBoard | undefined, _zero = false): string {
	const needing = board ? board.views.filter((view) => NEEDS_YOU_STATES.includes(view.state)) : [];
	const count = needing.length;
	if (count === 0) return "";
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
