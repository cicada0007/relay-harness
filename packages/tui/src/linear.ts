/**
 * Append-only output for screen readers (`--screen-reader`, M07 §07).
 *
 * A screen reader reads what a terminal appends. It cannot follow a renderer
 * that moves the cursor up to rewrite rows, so in this mode nothing is ever
 * rewritten: transcript lines are printed once, in order, and the only thing
 * that changes in place is the single input line at the bottom, rewritten
 * with a carriage return on the row the cursor is already on.
 *
 * A transcript line is printed once something follows it, or once it has
 * stayed the same for `settleMs` (the last line of a reply that has finished
 * streaming). A line that changes after it was printed is printed again: as
 * just its new tail when the text only grew, whole when it was corrected (a
 * tool row going from running to done).
 */

import { stripAnsi, truncateToWidth } from "./utils.js";

export const LINEAR_SETTLE_MS = 1500;

export interface LinearFrame {
	/** Bytes to write; empty when nothing changed. */
	output: string;
	/** When the pending last line will have settled, if one is waiting. */
	settleAt?: number;
}

export class LinearWriter {
	private printed: string[] = [];
	private live = "";
	private tail: { text: string; since: number } | undefined;

	constructor(private readonly settleMs = LINEAR_SETTLE_MS) {}

	/**
	 * Takes the whole transcript and the live input line, and returns what to
	 * append. Never emits a cursor-up, a screen clear or a sync-output marker.
	 */
	frame(transcript: readonly string[], live: string, width: number, now: number): LinearFrame {
		const lines = trimTrailingBlank(transcript);
		let same = 0;
		while (same < this.printed.length && same < lines.length && this.printed[same] === lines[same]) {
			same++;
		}

		const out: string[] = [];
		// A printed line changed: say it again, as its new tail when it only grew.
		let start = same;
		if (same < this.printed.length && same < lines.length) {
			const before = stripAnsi(this.printed[same]).trimEnd();
			const after = stripAnsi(lines[same]);
			if (same < lines.length - 1 || this.isSettled(lines[same], now)) {
				if (before.length > 0 && after.startsWith(before) && after.length > before.length) {
					out.push(after.slice(before.length).trimStart());
				} else if (after.trim().length > 0) {
					out.push(lines[same]);
				}
				start = same + 1;
			} else {
				// The changed line is the still-moving last line: wait for it.
				this.printed = this.printed.slice(0, same + 1);
			}
		}
		const printedCount = start > same ? start : same;
		let settleAt: number | undefined;
		let upTo = printedCount;
		for (let i = printedCount; i < lines.length; i++) {
			const isLast = i === lines.length - 1;
			if (isLast && !this.isSettled(lines[i], now)) {
				settleAt = (this.tail?.since ?? now) + this.settleMs;
				break;
			}
			out.push(lines[i]);
			upTo = i + 1;
		}
		if (upTo > printedCount || start > same) {
			this.printed = lines.slice(0, upTo);
		} else if (this.printed.length > lines.length) {
			this.printed = lines.slice(0, Math.min(this.printed.length, lines.length));
		}

		const liveLine = truncateToWidth(live, Math.max(1, width - 1), "");
		let output = "";
		if (out.length > 0) {
			output = `\r\x1b[2K${out.join("\r\n")}\r\n${liveLine}`;
			this.live = liveLine;
		} else if (liveLine !== this.live) {
			output = `\r\x1b[2K${liveLine}`;
			this.live = liveLine;
		}
		return { output, settleAt };
	}

	/** Prints whatever is still pending, then leaves the cursor on a fresh line. */
	finish(transcript: readonly string[]): string {
		const lines = trimTrailingBlank(transcript);
		let same = 0;
		while (same < this.printed.length && same < lines.length && this.printed[same] === lines[same]) {
			same++;
		}
		const rest = lines.slice(same);
		this.printed = lines;
		this.live = "";
		return rest.length > 0 ? `\r\x1b[2K${rest.join("\r\n")}\r\n` : "\r\x1b[2K";
	}

	private isSettled(line: string, now: number): boolean {
		if (this.tail?.text !== line) {
			this.tail = { text: line, since: now };
		}
		return now - this.tail.since >= this.settleMs;
	}
}

function trimTrailingBlank(lines: readonly string[]): string[] {
	let end = lines.length;
	while (end > 0 && stripAnsi(lines[end - 1]).trim() === "") end--;
	return lines.slice(0, end);
}

/**
 * The one line a screen reader should hear as "where I am": the line that
 * holds the input cursor, else the last line that has text.
 */
export function pickLiveLine(dock: readonly string[], cursorMarker: string): string {
	for (const line of dock) {
		const at = line.indexOf(cursorMarker);
		if (at !== -1) return line.slice(0, at) + line.slice(at + cursorMarker.length);
	}
	for (let i = dock.length - 1; i >= 0; i--) {
		if (stripAnsi(dock[i]).trim() !== "") return dock[i];
	}
	return "";
}
