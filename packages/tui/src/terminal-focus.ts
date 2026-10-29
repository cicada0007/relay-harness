/**
 * Whether the terminal window has focus, from focus reports (`CSI ?1004h`).
 *
 * The terminal sends `CSI I` when its window gains focus and `CSI O` when it
 * loses it. Until the first report arrives the state is "unknown": tmux without
 * `focus-events on`, or a terminal that never answers, stays unknown for the
 * whole session, and callers fall back to idle time instead.
 */

export type TerminalFocus = "focused" | "unfocused" | "unknown";

export const ENABLE_FOCUS_REPORTING = "\x1b[?1004h";
export const DISABLE_FOCUS_REPORTING = "\x1b[?1004l";
export const FOCUS_IN = "\x1b[I";
export const FOCUS_OUT = "\x1b[O";

let focus: TerminalFocus = "unknown";
const listeners = new Set<(focus: TerminalFocus) => void>();

/** "in" for CSI I, "out" for CSI O, otherwise undefined. */
export function parseFocusReport(sequence: string): "in" | "out" | undefined {
	if (sequence === FOCUS_IN) return "in";
	if (sequence === FOCUS_OUT) return "out";
	return undefined;
}

export function getTerminalFocus(): TerminalFocus {
	return focus;
}

/** Record a focus change and tell the listeners. Repeats of the same state are ignored. */
export function setTerminalFocus(next: TerminalFocus): void {
	if (next === focus) return;
	focus = next;
	for (const listener of listeners) listener(next);
}

export function onTerminalFocusChange(listener: (focus: TerminalFocus) => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
