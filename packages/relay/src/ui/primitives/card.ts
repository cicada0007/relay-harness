import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ThemePaint } from "../theme/paint.js";

export interface CardOptions {
	readonly title: string;
	readonly right?: string;
	readonly body: readonly string[];
	readonly theme: ThemePaint;
	readonly width: number;
}

const TOP_LEFT = "┌";
const TOP_RIGHT = "┐";
const BOTTOM_LEFT = "└";
const BOTTOM_RIGHT = "┘";
const HORIZONTAL = "─";
const VERTICAL = "│";

/** Two corners plus one rule segment is the narrowest frame that still reads as a box. */
const MIN_WIDTH = 4;
/** The header always keeps at least one rule segment, so it never looks like a broken join. */
const MIN_FILL = 1;

/** Width a header cell occupies once its single space of padding on each side is counted. */
function cellWidth(text: string): number {
	return text.length > 0 ? visibleWidth(text) + 2 : 0;
}

/**
 * Fit the title and the right-hand label into the header rule.
 *
 * The title outranks the label: the label is truncated first and dropped whole
 * before the title loses a character, because the label carries metadata and
 * the title says what the card is. Both are truncated, never wrapped — a
 * wrapped title would push the rule onto a second line and stop being a frame.
 */
function fitHeader(title: string, right: string, inner: number): { title: string; right: string; fill: number } {
	const budget = inner - MIN_FILL;
	let titleText = title;
	let rightText = right;

	if (cellWidth(titleText) + cellWidth(rightText) > budget) {
		const roomForRight = budget - cellWidth(titleText);
		rightText = roomForRight < 3 ? "" : truncateToWidth(rightText, roomForRight - 2);
	}
	if (cellWidth(titleText) + cellWidth(rightText) > budget) {
		const roomForTitle = budget - cellWidth(rightText);
		titleText = roomForTitle < 3 ? "" : truncateToWidth(titleText, roomForTitle - 2);
	}

	// Truncation works from a width estimate; these two clamps make the exact
	// line width a property of the code rather than of that estimate.
	if (inner - cellWidth(titleText) - cellWidth(rightText) < MIN_FILL) {
		rightText = "";
	}
	if (inner - cellWidth(titleText) - cellWidth(rightText) < MIN_FILL) {
		titleText = "";
	}

	return { title: titleText, right: rightText, fill: inner - cellWidth(titleText) - cellWidth(rightText) };
}

/**
 * The mockup's card: a single-rule frame with the title inline in the top rule.
 *
 *   ┌ title ──────────────── right ┐
 *   │ body                         │
 *   └──────────────────────────────┘
 *
 * Every returned line is exactly `width` visible columns. Body lines are
 * truncated to fit; they are never wrapped, so a caller that wants wrapping
 * wraps before it calls.
 */
export function card(options: CardOptions): string[] {
	const { title, right = "", body, theme, width } = options;
	const outer = Math.max(MIN_WIDTH, Math.trunc(width));
	const inner = outer - 2;

	const rule = (text: string): string => theme.fg("borderMuted", text);
	const header = fitHeader(title, right, inner);

	const titleCell = header.title.length > 0 ? ` ${header.title} ` : "";
	const rightCell = header.right.length > 0 ? ` ${theme.fg("dim", header.right)} ` : "";

	const lines: string[] = [
		rule(TOP_LEFT) + titleCell + rule(HORIZONTAL.repeat(header.fill)) + rightCell + rule(TOP_RIGHT),
	];

	const contentWidth = inner - 2;
	for (const line of body) {
		if (contentWidth <= 0) {
			lines.push(rule(VERTICAL) + " ".repeat(inner) + rule(VERTICAL));
			continue;
		}
		const fitted = truncateToWidth(line, contentWidth);
		const padding = Math.max(0, contentWidth - visibleWidth(fitted));
		lines.push(`${rule(VERTICAL)} ${fitted}${" ".repeat(padding)} ${rule(VERTICAL)}`);
	}

	lines.push(rule(BOTTOM_LEFT + HORIZONTAL.repeat(inner) + BOTTOM_RIGHT));
	return lines;
}
