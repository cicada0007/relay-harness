/**
 * THE STATUS LINE (simplified 9 Nov 2026 at the founder's request; tui-craft-spec §1.7 and §6, 25 Nov 2026). The one
 * row under the prompt's lower rule, the same shape at every width:
 *
 *     shop · main ·  1  needs you · 1 ready for review               $1.80 of $5 this task · $9.55 credits
 *
 * - **Left, never cut:** where you are, the repository (bright) and the branch, then what waits for the person: the
 *   tasks with a question or a stop, "1 needs you" (its number drawn inverse; T00: inverse means "waiting for you" and
 *   nothing else), and the done ones waiting for their review, "1 ready for review". Nothing is said when nothing
 *   waits; what runs is the task card's and the money's to say. A card's or menu's keys sit here too, in place of the
 *   counts; their items go, last first, before the right side would drop.
 * - **Right:** money in one fixed phrase (the money segment interactive-mode registers: "$9.55 credits", "$1.80 of $5
 *   this task · $9.55 credits", "$0.42 at list price"; on a plan the meter, "Claude 12% of 5h"), then any other right
 *   segment ("4h 55m of cloud time left" while it matters), joined by " · ". What does not fit goes, the last segment
 *   first, then the meter narrows.
 * - Nothing wraps: on a line too narrow even for the left side, the left side is cut as a last resort.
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
 *
 * **Amendment, 25 Nov 2026 (tui-craft-spec §6).** Where the count is said in words (`needYouWords`: the status line,
 * the watch and review overlays), the proven rows are said apart, "1 ready for review", never as "needs you".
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
}

export class StatusLineComponent {
	constructor(
		private readonly surface: ChatSurface,
		private readonly data: StatusLineData,
	) {}

	render(width: number): string[] {
		if (width < 8) return [];
		const context: StatusSegmentContext = { columns: width, board: this.data.board() };
		let hints = this.hintItems(context);
		const drawLeft = () => (hints.length > 0 ? this.hintedLeft(context, hints) : this.left(context));
		let left = drawLeft();
		const meterAt = (room: number) => (room > 0 ? (this.data.planMeter(width, room) ?? "") : "");
		const meterShown = meterAt(Number.MAX_SAFE_INTEGER) !== "";
		// A card's keys give way, last first, so the meter stays on the line.
		while (
			hints.length > 1 &&
			(visibleWidth(left) + GAP >= width || (meterShown && meterAt(width - visibleWidth(left) - GAP) === ""))
		) {
			hints = hints.slice(0, -1);
			left = drawLeft();
		}
		if (visibleWidth(left) >= width) return [truncateToWidth(left, width, "…")];

		let kept = this.surface
			.statusSegments("right")
			.map((segment) => safeRender(() => segment.render(context)))
			.filter((text): text is string => !!text);
		const roomFor = (segments: readonly string[]) =>
			width - visibleWidth(left) - GAP - segments.reduce((sum, text) => sum + visibleWidth(text) + SEP.length, 0);
		while (kept.length > 0 && (roomFor(kept) <= 0 || (meterShown && meterAt(roomFor(kept)) === ""))) {
			kept = kept.slice(0, -1);
		}
		const right = [meterAt(roomFor(kept)), ...kept].filter((text) => text !== "").join(theme.fg("muted", SEP));
		const pad = width - visibleWidth(left) - visibleWidth(right);
		return [right && pad >= GAP ? `${left}${" ".repeat(pad)}${right}` : left];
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
		const needs = needYouWords(context.board);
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
			? `${head}${theme.fg("muted", SEP)}${branch === "detached" ? theme.fg("warning", branch) : theme.fg("muted", branch)}`
			: head;
	}

	private left(context: StatusSegmentContext): string {
		const board = context.board;
		// A `focus` segment (the task in front of the person) speaks where the counts would be.
		const focused: string[] = [];
		const others: string[] = [];
		for (const segment of this.surface.statusSegments("left")) {
			const text = safeRender(() => segment.render(context));
			if (!text) continue;
			(segment.focus === true ? focused : others).push(text);
		}
		const parts: string[] = [];
		if (focused.length > 0) {
			parts.push(...focused);
			const needs = needYouWords(board);
			if (needs) parts.push(needs);
		} else {
			// §1.7: the left side is where you are and what waits for you; "1 running" is not said here.
			const needs = needYouWords(board);
			if (needs) parts.push(needs);
		}
		parts.push(...others);
		return [this.where(context), ...parts].join(theme.fg("muted", SEP));
	}
}

/** A hint's items: "↑↓ choose", "enter confirm", … (the parts' own " · "). */
const HINT_SPLIT = / · /u;
// The colour codes a part may have put on its hint.
const SGR = /\x1b\[[0-9;]*m/gu;

function hintText(items: readonly string[]): string {
	return items.join(theme.fg("muted", SEP));
}

/** "1 running ·  3  need you"; only what is true, so "" when nothing runs and nothing needs the person. */
export function countWords(board: TaskBoard | undefined): string {
	if (!board) return "";
	const counts = taskCounts(board.views);
	const words: string[] = [];
	if (counts.working > 0) words.push(theme.fg("muted", `${counts.working} running`));
	const needs = needYouWords(board);
	if (needs) words.push(needs);
	return words.join(theme.fg("muted", SEP));
}

/**
 * What waits for the person: the tasks with a question or a stop, their count inverse (T00: inverse means "waiting for
 * you"), "1 needs you", "3 need you"; then the done ones waiting for their review, "1 ready for review". "" when nothing
 * waits.
 *
 * **Amendment, 25 Nov 2026 (tui-craft-spec §6).** A done task is no longer counted as one that needs you: it is said
 * truthfully, "ready for review", beside the count (decision 28 over the canvas's T04 "3 need you" across ?, ✗ and ✓).
 * **Amendment, 1 Nov 2026 (design spec K17, decision 14).** A count of 0 is never drawn. `zero` is kept for the callers
 * that still pass it and no longer changes anything.
 */
export function needYouWords(board: TaskBoard | undefined, _zero = false): string {
	const views = board?.views ?? [];
	const needing = views.filter((view) => view.state === "needs-answer" || view.state === "stopped");
	const review = views.filter((view) => view.state === "proven").length;
	const parts: string[] = [];
	const count = needing.length;
	if (count > 0) {
		// T22: one task, stopped on main's red tests, waiting for the answer to "allow these and continue?".
		const asks = count === 1 && needing[0]!.stop?.kind === "red-main";
		const words = asks ? "needs your answer" : count === 1 ? "needs you" : "need you";
		parts.push(`${theme.inverse(` ${count} `)}${theme.fg("muted", ` ${words}`)}`);
	}
	if (review > 0) parts.push(theme.fg("muted", `${review} ready for review`));
	return parts.join(theme.fg("muted", SEP));
}

function safeRender(render: () => string | undefined): string | undefined {
	try {
		return render();
	} catch {
		return undefined;
	}
}
