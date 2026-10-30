/**
 * The task-state marks of the T00 kit, and their ASCII forms (M05 `--ascii`).
 *
 * One meaning per glyph. Every state is a glyph and a word in every mode, so
 * colour never carries meaning alone; under `--ascii` the word goes in
 * [brackets] so the state still reads at a glance.
 *
 * The board and the rows are drawn by the chat lane; this table is the one
 * place they take their marks from.
 */

import { getDisplayOptions, type Theme } from "./theme.js";

export type GlyphState =
	| "queued"
	| "running"
	| "running-static"
	| "waiting"
	| "needs-answer"
	| "stopped"
	| "proven"
	| "needs-look"
	| "stalled"
	| "not-started"
	| "said-done"
	| "selected"
	| "leads-to";

interface GlyphSpec {
	unicode: string;
	ascii: string;
	/** The state word in [brackets] under --ascii, when the state has one. */
	word?: string;
}

const GLYPHS: Record<GlyphState, GlyphSpec> = {
	queued: { unicode: "○", ascii: "o", word: "queued" },
	running: { unicode: "⠹", ascii: "/", word: "working" },
	"running-static": { unicode: "●", ascii: "*", word: "working" },
	waiting: { unicode: "◷", ascii: "@", word: "waiting" },
	"needs-answer": { unicode: "?", ascii: "?", word: "needs answer" },
	stopped: { unicode: "✗", ascii: "x", word: "stopped" },
	proven: { unicode: "✓", ascii: "v", word: "proven" },
	"needs-look": { unicode: "!", ascii: "!" },
	stalled: { unicode: "◌", ascii: "o", word: "stalled" },
	"not-started": { unicode: "·", ascii: "." },
	"said-done": { unicode: "◇", ascii: "~", word: "said done" },
	selected: { unicode: "›", ascii: ">" },
	"leads-to": { unicode: "→", ascii: ">" },
};

/** Braille spinner frames, and the ASCII ones: | / - \ (M05). */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const ASCII_SPINNER_FRAMES = ["|", "/", "-", "\\"] as const;

function asciiMode(ascii?: boolean): boolean {
	return ascii ?? getDisplayOptions().ascii;
}

/** The mark for a state, in the current mode. */
export function glyph(state: GlyphState, ascii?: boolean): string {
	const spec = GLYPHS[state];
	return asciiMode(ascii) ? spec.ascii : spec.unicode;
}

/** The spinner frames for the current mode. */
export function spinnerFrames(ascii?: boolean): readonly string[] {
	return asciiMode(ascii) ? ASCII_SPINNER_FRAMES : SPINNER_FRAMES;
}

/**
 * A state word as the row shows it: plain in Unicode mode, in [brackets] under
 * --ascii; bold in high contrast (M05: "state words in bold").
 */
export function stateWord(word: string, options: { ascii?: boolean; theme?: Theme } = {}): string {
	const text = asciiMode(options.ascii) ? `[${word}]` : word;
	return options.theme?.highContrast ? options.theme.bold(text) : text;
}

/** The word a state carries under --ascii, if any. */
export function stateWordFor(state: GlyphState): string | undefined {
	return GLYPHS[state].word;
}

/** Changed words in a word diff without colour: [-old-] and {+new+} (M05). */
export function markRemovedWord(text: string): string {
	return `[-${text}-]`;
}

export function markAddedWord(text: string): string {
	return `{+${text}+}`;
}

/**
 * A state word and what follows it on a board row, as M05 draws it in each mode:
 * "stopped · needs a package" with Unicode, "[stopped] needs a package" under --ascii, where the brackets already
 * set the state apart. The bracket word is the state's own (`stateWordFor`): "needs your answer" is "[needs answer]".
 * A running row joins its time with a space ("Working 2m 10s"): pass `separator: " "`.
 */
export function markedState(
	state: GlyphState,
	word: string,
	detail?: string,
	options: { ascii?: boolean; theme?: Theme; separator?: string } = {},
): string {
	if (asciiMode(options.ascii)) {
		const marked = stateWord(stateWordFor(state) ?? word, { ...options, ascii: true });
		return detail ? `${marked} ${detail}` : marked;
	}
	const plain = stateWord(word, { ...options, ascii: false });
	return detail ? `${plain}${options.separator ?? " · "}${detail}` : plain;
}
