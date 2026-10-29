/**
 * The escape sequences behind a notification and the window title (M03).
 *
 * - BEL rings the terminal bell, every time.
 * - OSC 9 (`ESC ] 9 ; text BEL`) is a desktop notification in iTerm2, WezTerm,
 *   Ghostty and kitty.
 * - OSC 777 (`ESC ] 777 ; notify ; title ; body BEL`) is the same in foot,
 *   urxvt and VTE terminals.
 * - Inside tmux, an OSC goes in a DCS passthrough (`ESC P tmux ; … ESC \`) with
 *   every ESC inside doubled, so tmux hands it to the outer terminal; that
 *   needs `set -g allow-passthrough on`. BEL needs no wrapping: tmux turns it
 *   into its own bell.
 * - OSC 2 sets the window title.
 */

export const BEL = "\x07";

/** One printable line: control bytes would end an OSC early or move the cursor. */
export function sanitizeOscText(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

export function osc9(message: string): string {
	return `\x1b]9;${sanitizeOscText(message)}${BEL}`;
}

/** OSC 777's fields are split on ';', so a ';' in the title would shift the body. */
export function osc777(title: string, body: string): string {
	return `\x1b]777;notify;${sanitizeOscText(title).replace(/;/g, ",")};${sanitizeOscText(body)}${BEL}`;
}

export function osc2Title(title: string): string {
	return `\x1b]2;${sanitizeOscText(title)}${BEL}`;
}

/** Wrap a sequence for tmux's DCS passthrough. */
export function tmuxPassthrough(sequence: string): string {
	return `\x1bPtmux;${sequence.replace(/\x1b/g, "\x1b\x1b")}\x1b\\`;
}
