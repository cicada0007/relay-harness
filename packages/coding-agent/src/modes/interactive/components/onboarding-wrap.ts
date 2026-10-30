/**
 * HOW FIRST-RUN LINES FIT THE SCREEN (30 Oct 2026, the first-run fixes).
 *
 * A first-run line that is wider than the screen wraps; it is never cut with "...". Two shapes:
 *
 * - a row with a label column (an agent's row, a choice and its detail, "Sent only   counts and timings…") wraps
 *   under its text, so the label column stays clear: `wrapHanging`;
 * - a line of keys ("enter save · b bell · … · ctrl+c quit (nothing half-done is kept)") breaks only between its
 *   " · " parts, so no key and no phrase is split across two lines: `wrapKeys`.
 */

import { visibleWidth, wrapTextWithAnsi } from "@relay/tui";

/** `text` in lines of `width`, every line after the first indented by `indent` spaces. */
export function wrapHanging(text: string, width: number, indent: number): string[] {
	if (visibleWidth(text) <= width) return [text];
	// Every line wraps in the room beside the indent, so a word is never cut and none goes missing.
	const lines = wrapTextWithAnsi(text, Math.max(10, width - indent));
	return lines.map((line, index) => (index === 0 ? line : `${" ".repeat(indent)}${line.replace(/^\s+/u, "")}`));
}

/** A keys line in lines of `width`, broken only between its " · " parts. `paint` styles each finished line. */
export function wrapKeys(text: string, width: number, paint: (line: string) => string = (line) => line): string[] {
	const parts = text.split(" · ");
	const lines: string[] = [];
	let current = "";
	for (const part of parts) {
		const next = current === "" ? part : `${current} · ${part}`;
		if (current !== "" && visibleWidth(next) > width) {
			lines.push(current);
			current = part;
		} else {
			current = next;
		}
	}
	if (current !== "") lines.push(current);
	// A single part wider than the screen still wraps, at its words.
	return lines.flatMap((line) => (visibleWidth(line) <= width ? [line] : wrapTextWithAnsi(line, width))).map(paint);
}
