/**
 * A small terminal for the canvas goldens of screens drawn by a stream rather than a component (the installer, O01,
 * O02, O10): it plays what a program printed, with the cursor moves and erases it uses to redraw in place, onto rows of
 * a terminal `cols` wide, and gives the rows back with their colours (SGR) kept, so canvas-golden.ts can check both the
 * words and the colour roles. Like a real terminal: a newline goes to the start of the next row (the tty's onlcr), a
 * row wider than the terminal wraps unless autowrap is off (ESC[?7l), and the cursor never goes above the first row.
 */

import { visibleWidth } from "@relay/tui";

interface Cell {
	ch: string;
	sgr: string;
}

export function playTerminal(stream: string, cols: number): string[] {
	const rows: Cell[][] = [[]];
	let row = 0;
	let col = 0;
	let sgr = "";
	let autowrap = true;
	let pendingWrap = false;
	const ensure = (r: number) => {
		while (rows.length <= r) rows.push([]);
	};
	const put = (ch: string) => {
		const width = Math.max(1, visibleWidth(ch));
		if (pendingWrap || col + width > cols) {
			if (autowrap) {
				row++;
				col = 0;
				ensure(row);
			} else {
				col = cols - width;
			}
			pendingWrap = false;
		}
		const line = rows[row];
		while (line.length < col) line.push({ ch: " ", sgr: "" });
		line[col] = { ch, sgr };
		for (let extra = 1; extra < width; extra++) line[col + extra] = { ch: "", sgr };
		col += width;
		if (col >= cols) {
			col = cols;
			pendingWrap = true;
		}
	};
	let i = 0;
	while (i < stream.length) {
		const c = stream[i];
		if (c === "\x1b") {
			const csi = /^\x1b\[([?0-9;:]*)([A-Za-z@])/.exec(stream.slice(i, i + 40));
			if (csi) {
				const [whole, params, final] = csi;
				const n = Number(params.replace("?", "").split(";")[0] || "1") || 1;
				if (final === "m") {
					if (params === "" || params === "0") sgr = "";
					else sgr += whole;
				} else if (final === "A") {
					row = Math.max(0, row - n);
					pendingWrap = false;
				} else if (final === "B") {
					row += n;
					ensure(row);
				} else if (final === "G") {
					col = Math.max(0, n - 1);
					pendingWrap = false;
				} else if (final === "K") {
					rows[row] = rows[row].slice(0, col);
				} else if (final === "J") {
					rows[row] = rows[row].slice(0, col);
					rows.length = row + 1;
				} else if ((final === "l" || final === "h") && params === "?7") {
					autowrap = final === "h";
				}
				i += whole.length;
				continue;
			}
			const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(stream.slice(i, i + 400));
			if (osc) {
				i += osc[0].length;
				continue;
			}
			i += 2;
			continue;
		}
		if (c === "\r") {
			col = 0;
			pendingWrap = false;
			i++;
			continue;
		}
		if (c === "\n") {
			row++;
			col = 0;
			pendingWrap = false;
			ensure(row);
			i++;
			continue;
		}
		const ch = String.fromCodePoint(stream.codePointAt(i) as number);
		if (ch >= " ") put(ch);
		i += ch.length;
	}
	return rows.map((line) => {
		let out = "";
		let current = "";
		for (const cell of line) {
			if (cell.ch === "") continue;
			if (cell.sgr !== current) {
				out += `\x1b[0m${cell.sgr}`;
				current = cell.sgr;
			}
			out += cell.ch;
		}
		return current === "" ? out : `${out}\x1b[0m`;
	});
}

const ESCAPES = /\x1b\[[0-9;:?]*[A-Za-z]/g;

/** The rows from the first with text to the last with text, colours kept: aligned with canvas-golden's block(). */
export function ansiBlock(rows: ReadonlyArray<string>): string[] {
	const text = (row: string) => row.replace(ESCAPES, "").trim();
	let start = 0;
	while (start < rows.length && text(rows[start]) === "") start++;
	let end = rows.length;
	while (end > start && text(rows[end - 1]) === "") end--;
	return rows.slice(start, end);
}
