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
export function choiceLines(choices: readonly TerminalChoice[], selected: number): string[] {
	const width = Math.max(0, ...choices.map((choice, index) => `${index + 1}. ${choice.label}`.length));
	return choices.map((choice, index) => {
		const head = `${index + 1}. ${choice.label}`;
		const tail = [choice.detail, choice.note].filter((part) => part).join("   ");
		return `${index === selected ? "❯" : " "} ${tail ? `${head.padEnd(width)}   ${tail}` : head}`.trimEnd();
	});
}

export interface ChooseOptions {
	keys: TerminalKeys;
	write: (text: string) => void;
	/** The line under the choices: "enter choose · esc close". */
	hint?: string;
	selected?: number;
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
		const lines = choiceLines(choices, selected);
		if (options.hint) lines.push("", `  ${options.hint}`);
		return lines;
	};
	let drawn = draw();
	write(`${drawn.join("\n")}\n`);
	const redraw = () => {
		// Up to the first choice line, then every line rewritten in place.
		write(`\u001b[${drawn.length}A`);
		drawn = draw();
		for (const line of drawn) write(`${CLEAR_LINE}${line}\n`);
	};
	return new Promise((resolve) => {
		let settled = false;
		const finish = (picked: number | undefined) => {
			if (settled) return;
			settled = true;
			stop();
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
