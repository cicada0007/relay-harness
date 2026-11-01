/**
 * The mark that says a person typed this.
 *
 * It used to be a dark bar behind the words, and the bar had a habit of being
 * borrowed: session command output, compaction notices and unparseable records
 * all wore it at some point, so the transcript attributed Relay's own words to
 * the person reading them. A chevron cannot be borrowed by accident — it is one
 * character in one colour at the start of one line, and the pin in
 * test/user-message.test.ts fails the moment anything else reaches for it.
 *
 * It is also the mockup's answer: a prompt row is `› what you asked`, with the
 * time it was asked set quietly at the right margin. A long-running session is
 * read by someone who left and came back, and "when did I ask for this" is the
 * first question they have.
 *
 * Amended 1 Nov 2026 (the written design spec, Chat UI · full `.um`): the chat's own row for what the person said
 * (`renderChatUserRow`) is `› what you asked` on the user-message ground across the width, with no clock time, as
 * C02, C03, C04, C10 and C12 draw it. `renderUserRow` keeps the time for the callers that still ask for it.
 */

import { visibleWidth } from "@relay/tui";
import { theme } from "../theme/theme.js";

/** The mark itself, shared by the transcript's rows and the prompt you type into. */
export const USER_CHEVRON = "\u203a";

/** What the editor puts in front of your cursor. Same mark, same meaning. */
export const USER_PROMPT_PREFIX = `${USER_CHEVRON} `;

/** `› ` on the first line, and the hanging indent every later line sits at. */
export const USER_ROW_GUTTER = USER_PROMPT_PREFIX.length;

/** How far the time may sit from the words before the row stops being one row. */
const MIN_TIMESTAMP_GAP = 2;

export interface UserRowOptions {
	/** Unix milliseconds. Omitted where the caller has no message to read it from. */
	timestamp?: number;
}

/**
 * Format a prompt's time the way the reader's machine writes times.
 *
 * Locale-driven rather than the mockup's literal "4:38 AM", because a 24-hour
 * reader would find that wrong in a way the mockup's designer never had to care
 * about. Callers that pin this derive the expected string from the same call.
 *
 * Painted with the `timestamp` role, which is the mockup's --dgray rather than
 * the --faint it sets on this one element: --faint is 1.9:1 against the new
 * ground, which survives antialiasing in a browser mockup and disappears in a
 * terminal running a thin font.
 */
export function formatUserRowTimestamp(timestamp: number): string {
	return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/**
 * Prefix already-rendered content with the chevron, and set the time at the right.
 *
 * Content arrives rendered at `width - USER_ROW_GUTTER`: this function owns the
 * gutter and the right margin, never the words. The time is dropped rather than
 * crowded when the first line leaves no room for it — a wrapped prompt keeps all
 * of its text, and loses the one part of the row that is not what the user said.
 */
export function renderUserRow(contentLines: readonly string[], width: number, options: UserRowOptions = {}): string[] {
	if (contentLines.length === 0) return [];
	const chevron = theme.fg("prompt", USER_CHEVRON);
	const indent = " ".repeat(USER_ROW_GUTTER);
	const rows = contentLines.map((line, index) => (index === 0 ? `${chevron} ${line}` : `${indent}${line}`));
	const first = rows[0];
	if (options.timestamp === undefined || first === undefined) return rows;
	const stamp = formatUserRowTimestamp(options.timestamp);
	// Markdown pads its output to the full content width, so the row arrives with
	// no room left at the right regardless of how short the prompt is. Only this
	// row is trimmed, and only to seat the time: the padding on wrapped lines is
	// what other width pins measure.
	const trimmed = trimTrailingSpaces(first);
	const gap = width - visibleWidth(trimmed) - stamp.length;
	if (gap < MIN_TIMESTAMP_GAP) return rows;
	rows[0] = `${trimmed}${" ".repeat(gap)}${theme.fg("timestamp", stamp)}`;
	return rows;
}

/**
 * The chat's own row for what the person said (Chat UI · full, `.um`; spec 1 Nov 2026): `› what you asked` on the
 * user-message ground, across the width, and no clock time (C02, C03, C04, C10, C12 draw none).
 */
export function renderChatUserRow(contentLines: readonly string[], width: number): string[] {
	return renderUserRow(contentLines, width).map((row) => {
		const trimmed = trimTrailingSpaces(row);
		return theme.bg("userMessageBg", trimmed + " ".repeat(Math.max(0, width - visibleWidth(trimmed))));
	});
}

/** Drop a run of trailing spaces, keeping any ANSI resets that followed them. */
function trimTrailingSpaces(line: string): string {
	return line.replace(/[ \t]+((?:\x1b\[[0-9;]*m)*)$/u, "$1");
}

/** The width content may use once the gutter has taken its columns. */
export function userRowContentWidth(width: number): number {
	return Math.max(1, width - USER_ROW_GUTTER);
}
