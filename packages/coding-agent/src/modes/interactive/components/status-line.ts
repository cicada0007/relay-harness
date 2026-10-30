/**
 * THE STATUS LINE (C01, T03, T04, T23, M03; wave 2 C-a, 30 Oct 2026). The one row under the prompt, in place of the
 * session strip:
 *
 *     scriptonia · main · 1 working · 1 queued ·  2  need you          claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%
 *
 * - **Left, never cut:** the repository, the branch, this repository's task counts (zero counts left out, "idle" when
 *   there are none, waiting and queued only from 100 columns; "need you" is drawn inverse, the colour that means "waiting for you" and nothing else), then the
 *   left segments parts register (a mode word, for example).
 * - **Right:** the plan meter (`core/plan-usage/status.ts`, M03's tiers and truncation order), then the right
 *   segments parts register, such as dollars when the chat runs on an API key (decision 4: never on a plan). What does
 *   not fit goes, the last segment first, then the meter narrows by M03's own order.
 * - Nothing wraps: on a line too narrow even for the left side, the left side is cut as a last resort.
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

/** The states that need the person (M02's Needs you section): an answer, a stop to look at, a proof to merge. */
export const NEEDS_YOU_STATES: readonly TaskState[] = ["needs-answer", "stopped", "proven"];

/**
 * What the status line counts. **Amendment, 30 Oct 2026 (first-run fixes).** A proven task is counted on its own,
 * "1 proven" (from 100 columns), not in "need you": right after a first task succeeds, "1 need you" read as if something had gone
 * wrong. "need you" is a question to answer or a stop to look at; the Needs you section still lists proven tasks.
 */
export interface TaskCounts {
	needYou: number;
	working: number;
	waiting: number;
	queued: number;
	proven: number;
}

export function taskCounts(views: readonly TaskView[]): TaskCounts {
	const count = (states: readonly TaskState[]) => views.filter((view) => states.includes(view.state)).length;
	return {
		needYou: count(NEEDS_YOU_STATES.filter((state) => state !== "proven")),
		working: count(["running"]),
		waiting: count(["waiting"]),
		queued: count(["queued"]),
		proven: count(["proven"]),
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
		const board = this.data.board();
		const context: StatusSegmentContext = { columns: width, board };
		const left = this.left(context);
		const leftWidth = visibleWidth(left);
		if (leftWidth >= width) return [truncateToWidth(left, width, "…")];

		const extras = this.surface
			.statusSegments("right")
			.map((segment) => safeRender(() => segment.render(context)))
			.filter((text): text is string => !!text);
		// The meter first; registered segments after it, dropped last first until the meter has its compact room.
		let room = width - leftWidth - GAP;
		let kept = [...extras];
		const extrasWidth = () => kept.reduce((sum, text) => sum + visibleWidth(text) + GAP, 0);
		while (kept.length > 0 && extrasWidth() > room) kept = kept.slice(0, -1);
		room -= extrasWidth();
		const meter = room > 0 ? (this.data.planMeter(width, room) ?? "") : "";
		const right = [meter, ...kept].filter((text) => text !== "").join(" ".repeat(GAP));
		if (!right) return [left];
		const pad = Math.max(GAP, width - leftWidth - visibleWidth(right));
		return [truncateToWidth(`${left}${" ".repeat(pad)}${right}`, width, "")];
	}

	invalidate(): void {
		// Read fresh on every render.
	}

	private left(context: StatusSegmentContext): string {
		const board = context.board;
		const parts: string[] = [theme.fg("text", board?.repo ?? basename(this.data.cwd()))];
		const branch = this.data.branch();
		if (branch) parts.push(branch === "detached" ? theme.fg("warning", branch) : theme.fg("muted", branch));
		parts.push(countWords(board, context.columns));
		for (const segment of this.surface.statusSegments("left")) {
			const text = safeRender(() => segment.render(context));
			if (text) parts.push(text);
		}
		return parts.filter((part) => part !== "").join(theme.fg("dim", SEP));
	}
}

/** Below this width the left side counts only what is working and what needs you (T23, M03). */
export const COUNTS_FULL_WIDTH = 100;

/**
 * "1 working · 1 waiting · 1 queued ·  2  need you", or "idle"; "" before the first board (or outside a repository).
 * Under `COUNTS_FULL_WIDTH` columns, waiting and queued are left out (M03's left side: the needs-you count first).
 */
export function countWords(board: TaskBoard | undefined, columns = COUNTS_FULL_WIDTH): string {
	if (!board) return "";
	const counts = taskCounts(board.views);
	const full = columns >= COUNTS_FULL_WIDTH;
	const words: string[] = [];
	if (counts.working > 0) words.push(theme.fg("muted", `${counts.working} working`));
	if (full && counts.waiting > 0) words.push(theme.fg("muted", `${counts.waiting} waiting`));
	if (full && counts.queued > 0) words.push(theme.fg("muted", `${counts.queued} queued`));
	if (full && counts.proven > 0) words.push(theme.fg("success", `${counts.proven} proven`));
	if (counts.needYou > 0) words.push(`${theme.inverse(` ${counts.needYou} `)} ${theme.fg("text", "need you")}`);
	if (words.length === 0) return theme.fg("dim", "idle");
	return words.join(theme.fg("dim", SEP));
}

function safeRender(render: () => string | undefined): string | undefined {
	try {
		return render();
	} catch {
		return undefined;
	}
}
