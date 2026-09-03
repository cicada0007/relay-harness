/**
 * The one hairline rectangle in the transcript.
 *
 * A box exists so a group of rows reads as one object — a ledger of commands, a
 * roster of agents, the thing you are typing into. It is drawn as a hairline and
 * nothing else: no fill, no accent rule, no second border inside it. Tinting a
 * row is the panels' job, and doing both at once is how a transcript starts to
 * look like a form.
 *
 * Extracted from the subagent tray, which drew the only complete rectangle in
 * the codebase and drew it inline. Its output is unchanged by the move — the
 * tray's render pins are the proof — and every later box is a caller rather
 * than a second copy of this arithmetic.
 */

import { truncateToWidth, visibleWidth } from "@relay/tui";
import { theme } from "../theme/theme.js";

/**
 * Two columns still draw a box — `╭╮` over `││` over `╰╯`, with nothing between
 * the borders. That is the honest rendering at that width, and returning the
 * unwrapped body instead would push forty columns of content into a two-column
 * terminal. Below two there is no room for even the borders, so the body comes
 * back untouched and the caller (which guards first) decides.
 */
export const HAIRLINE_BOX_MIN_WIDTH = 2;

export interface HairlineBoxOptions {
	/** Inlaid in the top rule as `╭─ title ─────╮`. Styled by the caller. */
	title?: string;
	/**
	 * Paint the body on the selection background. Applied per segment because
	 * truncation injects full ANSI resets, and a reset mid-line would drop the
	 * background for the remainder of the row.
	 */
	selected?: boolean;
}

/**
 * Wrap already-styled body lines in a hairline rectangle.
 *
 * Body lines arrive styled and are measured, not re-styled: this function owns
 * the border and the padding, never the content. Each line is given one column
 * of breathing room on the left, truncated to fit, and padded to the full inner
 * width so the right border lands in the same column on every row.
 */
export function renderHairlineBox(
	bodyLines: readonly string[],
	width: number,
	options: HairlineBoxOptions = {},
): string[] {
	if (width < HAIRLINE_BOX_MIN_WIDTH) return [...bodyLines];
	const inner = width - 2;
	const lines: string[] = [renderTopRule(inner, width, options.title)];
	for (const bodyLine of bodyLines) {
		const body = truncateToWidth(` ${bodyLine} `, inner, "…");
		const padded = `${body}${" ".repeat(Math.max(0, inner - visibleWidth(body)))}`;
		const content = options.selected ? paintSelected(padded) : padded;
		lines.push(`${theme.fg("border", "│")}${content}${theme.fg("border", "│")}`);
	}
	lines.push(theme.fg("border", `╰${"─".repeat(inner)}╯`));
	return lines;
}

function renderTopRule(inner: number, width: number, title: string | undefined): string {
	if (title === undefined) return theme.fg("border", `╭${"─".repeat(inner)}╮`);
	const dashes = Math.max(0, inner - 3 - visibleWidth(title));
	return truncateToWidth(
		`${theme.fg("border", "╭─ ")}${title}${theme.fg("border", ` ${"─".repeat(dashes)}╮`)}`,
		width,
		"…",
	);
}

function paintSelected(content: string): string {
	return content
		.split("\x1b[0m")
		.map((segment) => theme.bg("selectedBg", segment))
		.join("\x1b[0m");
}
