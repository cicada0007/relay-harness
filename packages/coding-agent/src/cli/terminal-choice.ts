/**
 * A numbered choice at a plain terminal, for shell commands that end in one (RT01's "1. Upgrade  2. Stay on Free",
 * RT03's plan picker):
 *
 *     ❯ 1. Upgrade          same as relay upgrade · checkout opens in your browser
 *       2. Stay on Free
 *
 * Drawn inline under what the command printed, redrawn in place as the selection moves, and left on screen with the
 * pick marked when it ends. ↑/↓ (or k/j) move, a digit picks that line, Enter picks the selected one, and Esc, q or
 * Ctrl+C close it with nothing picked. Only ever shown where a person is at the terminal; the command prints its hint
 * line instead everywhere else.
 */

import type { TerminalKeys } from "./relay-sign-in-terminal.js";

export interface TerminalChoice {
	label: string;
	detail?: string;
	/** A quiet note after the detail, such as "✓ chosen". */
	note?: string;
}

/** The choice lines, with `❯` on the selected one: "❯ 1. Upgrade          same as relay upgrade". */
export function choiceLines(choices: readonly TerminalChoice[], selected: number, width?: number): string[] {
	const labels = Math.max(0, ...choices.map((choice, index) => `${index + 1}. ${choice.label}`.length));
	return choices.map((choice, index) => {
		const head = `${index === selected ? "❯" : " "} ${index + 1}. ${choice.label}`;
		const parts = [choice.detail, choice.note]
			.filter((part): part is string => !!part)
			.join(" · ")
			.split(" · ");
		// A detail too wide loses its last parts, whole, until it fits, so the redraw always moves the same rows.
		const tail = fitParts(parts.filter(Boolean), width === undefined ? undefined : width - labels - 5);
		return (tail ? `${head.padEnd(labels + 2)}   ${tail}` : head).trimEnd();
	});
}

/** The parts joined by " · ", dropping the last ones until the text is at most `room` wide. */
export function fitParts(parts: readonly string[], room: number | undefined): string {
	const kept = [...parts];
	while (kept.length > 0 && room !== undefined && kept.join(" · ").length > room) kept.pop();
	return kept.join(" · ");
}

export interface ChooseOptions {
	keys: TerminalKeys;
	write: (text: string) => void;
	/** The line under the choices: "enter choose · esc close". */
	hint?: string;
	/** The terminal's width: longer lines are cut. */
	width?: number;
	selected?: number;
	/**
	 * Draws the whole choice for a selection, in place of the plain lines and hint: a plan screen's box and status
	 * line (plan-screens/). Every call must give the same number of lines, so the redraw moves the same rows.
	 */
	render?: (selected: number) => string[];
	/** What is left on screen once the choice ends, picked or closed; the lines `render` drew when absent. */
	done?: (picked: number | undefined, selected: number) => string[];
}

const UP = new Set(["\u001b[A", "k"]);
const DOWN = new Set(["\u001b[B", "j"]);
const ENTER = new Set(["\r", "\n"]);
const CLOSE = new Set(["\u001b", "q", "Q", "\u0003"]);
const CLEAR_LINE = "\r\u001b[2K";

/** Shows the choices and resolves the index picked, or undefined when closed with nothing picked. */
export function chooseInTerminal(
	choices: readonly TerminalChoice[],
	options: ChooseOptions,
): Promise<number | undefined> {
	const { write } = options;
	let selected = Math.max(0, Math.min(choices.length - 1, options.selected ?? 0));
	const draw = () => {
		if (options.render) return options.render(selected);
		const lines = choiceLines(choices, selected, options.width);
		if (options.hint) {
			lines.push(
				"",
				`  ${fitParts(options.hint.split(" · "), options.width === undefined ? undefined : options.width - 2)}`,
			);
		}
		return lines;
	};
	let drawn = draw();
	write(`${drawn.join("\n")}\n`);
	const redraw = (next: string[] = draw()) => {
		// Up to the first choice line, then every line rewritten in place; a shorter drawing blanks the rows below it.
		write(`\u001b[${drawn.length}A`);
		const rows = Math.max(drawn.length, next.length);
		for (let row = 0; row < rows; row++) write(`${CLEAR_LINE}${next[row] ?? ""}\n`);
		drawn = next;
	};
	return new Promise((resolve) => {
		let settled = false;
		const finish = (picked: number | undefined) => {
			if (settled) return;
			settled = true;
			stop();
			if (options.done) redraw(options.done(picked, selected));
			resolve(picked);
		};
		const stop = options.keys.listen((key) => {
			if (settled) return;
			if (UP.has(key)) {
				selected = (selected + choices.length - 1) % choices.length;
				redraw();
				return;
			}
			if (DOWN.has(key)) {
				selected = (selected + 1) % choices.length;
				redraw();
				return;
			}
			if (ENTER.has(key)) {
				finish(selected);
				return;
			}
			if (CLOSE.has(key)) {
				finish(undefined);
				return;
			}
			const digit = Number.parseInt(key, 10);
			if (key.length === 1 && digit >= 1 && digit <= choices.length) {
				selected = digit - 1;
				redraw();
				finish(selected);
			}
		});
	});
}

/** Items joined by `separator` after `prefix`, onto as many lines as `width` needs, each later one indented to match. */
export function fold(prefix: string, items: readonly string[], width: number, separator = " · "): string[] {
	const indent = " ".repeat(prefix.length);
	const lines: string[] = [];
	let current = prefix;
	let empty = true;
	for (const item of items) {
		const next = empty ? `${current}${item}` : `${current}${separator}${item}`;
		if (!empty && next.length > width) {
			lines.push(current);
			current = `${indent}${item}`;
		} else {
			current = next;
		}
		empty = false;
	}
	lines.push(current);
	return lines;
}

/** Plain words after `prefix`, onto as many lines as `width` needs. */
export function wrap(prefix: string, words: string, width: number): string[] {
	return fold(prefix, words.split(" "), width, " ");
}
