/**
 * M04 · THE INTERRUPTED LINE (match the canvas, 30 Oct 2026). When ctrl+c or esc cancels the chat's running turn, the
 * reply stops where it was and says so, without the red of an error: the draft is kept and the chat carries on.
 *
 *     ● Interrupted · resumable
 */

/** What an interrupted reply records as its end (the session keeps it as the message's error text). */
export const INTERRUPTED_WORDS = "Interrupted · resumable";

export interface InterruptedStyle {
	dim(text: string): string;
	text(text: string): string;
}

/** "● Interrupted · resumable": the dot and "· resumable" quiet, "Interrupted" plain. */
export function interruptedLine(style: InterruptedStyle): string {
	return `${style.dim("●")} ${style.text("Interrupted")} ${style.dim("· resumable")}`;
}
