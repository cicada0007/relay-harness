/**
 * THE CANVAS GOLDENS (30 Oct 2026, "match the canvas exactly").
 *
 * Each screen of the founder's design canvas has its exact rows (data/<id>.golden.txt) and the colour role of every
 * run of text on them (data/<id>.roles.json), both taken from the canvas by the match kit. A golden test renders the
 * screen's own component with the design's own sample data at the design's size and checks two things:
 *
 * - the rows: the rendered block equals the design's block, row for row, with trailing spaces ignored. The block is
 *   the rows from the first that has text to the last that has text: the canvas draws a window taller than the
 *   screen's content, so the empty rows above (or below) the content are the window's, not the screen's;
 * - the colours: every run the design colours has, on the rendered row, the same role: amber, green, red, blue or
 *   purple (the same hue family), dim (the theme's muted), faint (the theme's dim), plain text or white, and bold
 *   where the design is bold.
 *
 * Only the differences the founder allowed (DECISIONS.md 9–12) may be listed as exceptions, each with its number.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { visibleWidth } from "@relay/tui";

const DATA = join(dirname(fileURLToPath(import.meta.url)), "data");

export interface CanvasRun {
	col: number;
	text: string;
	role: string;
}
export interface CanvasRow {
	row: number;
	text: string;
	runs: CanvasRun[];
}
export interface CanvasScreen {
	id: string;
	title: string;
	size?: { cols: number; rows: number };
	rows?: CanvasRow[];
	snippets?: Array<{ n?: number; label?: string; rows: CanvasRow[] }>;
}

/** The design's rows (golden.txt) and runs with their roles (roles.json) for one screen. */
export function loadCanvas(id: string): { golden: string[]; screen: CanvasScreen } {
	const golden = readFileSync(join(DATA, `${id}.golden.txt`), "utf8")
		.replace(/\n$/, "")
		.split("\n");
	const screen = JSON.parse(readFileSync(join(DATA, `${id}.roles.json`), "utf8")) as CanvasScreen;
	return { golden, screen };
}

const ANSI = /\x1b\[[0-9;:]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\/g;

/** A rendered line without its escapes. */
export function plain(line: string): string {
	return line.replace(ANSI, "");
}

/** From the first row with text to the last, each row without trailing spaces. */
export function block(rows: ReadonlyArray<string>): string[] {
	const trimmed = rows.map((row) => plain(row).replace(/\s+$/u, ""));
	let start = 0;
	while (start < trimmed.length && trimmed[start] === "") start++;
	let end = trimmed.length;
	while (end > start && trimmed[end - 1] === "") end--;
	return trimmed.slice(start, end);
}

/** The design's block: golden.txt from its first row with text to its last (or one snippet of a board). */
export function goldenBlock(id: string, rows?: ReadonlyArray<string>): string[] {
	return block(rows ?? loadCanvas(id).golden);
}

/** The design rows of one screen, or of one of a board's snippets, as a list with positions relative to its block. */
export function designRows(id: string, snippet?: number): CanvasRow[] {
	const { screen } = loadCanvas(id);
	const rows = snippet === undefined ? (screen.rows ?? []) : (screen.snippets?.[snippet]?.rows ?? []);
	const first = rows.findIndex((row) => row.text.trim() !== "");
	return first < 0 ? [] : rows.slice(first).map((row) => ({ ...row, row: row.row - rows[first].row }));
}

/* ── colours ──────────────────────────────────────────────────────────── */

interface Cell {
	ch: string;
	fg?: { r: number; g: number; b: number };
	bg?: { r: number; g: number; b: number };
	bold: boolean;
	inverse: boolean;
}

const BASE16: ReadonlyArray<[number, number, number]> = [
	[0, 0, 0],
	[205, 49, 49],
	[13, 188, 121],
	[229, 229, 16],
	[36, 114, 200],
	[188, 63, 188],
	[17, 168, 205],
	[229, 229, 229],
	[102, 102, 102],
	[241, 76, 76],
	[35, 209, 139],
	[245, 245, 67],
	[59, 142, 234],
	[214, 112, 214],
	[41, 184, 219],
	[255, 255, 255],
];

function xterm256(n: number): { r: number; g: number; b: number } {
	if (n < 16) {
		const [r, g, b] = BASE16[n];
		return { r, g, b };
	}
	if (n < 232) {
		const i = n - 16;
		const v = (x: number) => (x === 0 ? 0 : 55 + x * 40);
		return { r: v(Math.floor(i / 36)), g: v(Math.floor(i / 6) % 6), b: v(i % 6) };
	}
	const g = 8 + (n - 232) * 10;
	return { r: g, g, b: g };
}

/** One rendered line as cells, each with its colour, from the SGR escapes in it. */
export function cells(line: string): Cell[] {
	const out: Cell[] = [];
	let fg: Cell["fg"];
	let bg: Cell["bg"];
	let bold = false;
	let inverse = false;
	let index = 0;
	while (index < line.length) {
		if (line[index] === "\x1b") {
			ANSI.lastIndex = index;
			const match = ANSI.exec(line);
			if (match && match.index === index) {
				const seq = match[0];
				if (seq.endsWith("m") && seq.startsWith("\x1b[")) {
					const params = seq
						.slice(2, -1)
						.split(/[;:]/)
						.map((part) => (part === "" ? 0 : Number(part)));
					for (let p = 0; p < params.length; p++) {
						const code = params[p];
						if (code === 0) {
							fg = undefined;
							bg = undefined;
							bold = false;
							inverse = false;
						} else if (code === 1) bold = true;
						else if (code === 22) bold = false;
						else if (code === 7) inverse = true;
						else if (code === 27) inverse = false;
						else if (code === 39) fg = undefined;
						else if (code === 49) bg = undefined;
						else if (code >= 30 && code <= 37) fg = xterm256(code - 30);
						else if (code >= 90 && code <= 97) fg = xterm256(code - 90 + 8);
						else if (code >= 40 && code <= 47) bg = xterm256(code - 40);
						else if (code >= 100 && code <= 107) bg = xterm256(code - 100 + 8);
						else if ((code === 38 || code === 48) && params[p + 1] === 2) {
							const rgb = { r: params[p + 2], g: params[p + 3], b: params[p + 4] };
							if (code === 38) fg = rgb;
							else bg = rgb;
							p += 4;
						} else if ((code === 38 || code === 48) && params[p + 1] === 5) {
							const rgb = xterm256(params[p + 2]);
							if (code === 38) fg = rgb;
							else bg = rgb;
							p += 2;
						}
					}
				}
				index += seq.length;
				continue;
			}
		}
		const ch = String.fromCodePoint(line.codePointAt(index) as number);
		const width = Math.max(1, visibleWidth(ch));
		out.push({ ch, fg, bg, bold, inverse });
		for (let extra = 1; extra < width; extra++) out.push({ ch: "", fg, bg, bold, inverse });
		index += ch.length;
	}
	return out;
}

function hsl({ r, g, b }: { r: number; g: number; b: number }) {
	const R = r / 255;
	const G = g / 255;
	const B = b / 255;
	const max = Math.max(R, G, B);
	const min = Math.min(R, G, B);
	const l = (max + min) / 2;
	const d = max - min;
	let h = 0;
	let s = 0;
	if (d > 0) {
		s = d / (1 - Math.abs(2 * l - 1));
		if (max === R) h = 60 * (((G - B) / d) % 6);
		else if (max === G) h = 60 * ((B - R) / d + 2);
		else h = 60 * ((R - G) / d + 4);
		if (h < 0) h += 360;
	}
	return { h, s, l, d: d * 255 };
}

/** The match kit's own colour roles (tools/lib/roles.mjs): what a colour means, not its exact value. */
export function fgRole(rgb: { r: number; g: number; b: number } | undefined): string {
	if (!rgb) return "text";
	const { h, s, l, d } = hsl(rgb);
	if (d < 28 || s < 0.15) {
		if (l >= 0.93) return "white";
		if (l >= 0.76) return "text";
		if (l >= 0.45) return "dim";
		return "faint";
	}
	if (h < 18 || h >= 340) return "red";
	if (h < 66) return "amber";
	if (h < 170) return "green";
	if (h < 200) return "cyan";
	if (h < 255) return "blue";
	return "purple";
}

/** A role's family: white and plain text are the same ink; Relay's purple accent is drawn as blue in the terminal. */
function family(role: string): string {
	if (role === "white") return "text";
	if (role === "purple") return "blue";
	return role;
}

export interface RoleMismatch {
	row: number;
	text: string;
	design: string;
	actual: string;
}

/**
 * Every design run whose rendered colour is in another role. `rendered` is the rendered block (ANSI kept) aligned to
 * the design block: rendered row i is design block row i.
 */
export function roleMismatches(
	design: ReadonlyArray<CanvasRow>,
	rendered: ReadonlyArray<string>,
	{ skipRows = [] as ReadonlyArray<number> } = {},
): RoleMismatch[] {
	const out: RoleMismatch[] = [];
	for (const row of design) {
		if (skipRows.includes(row.row)) continue;
		const line = rendered[row.row];
		if (line === undefined) continue;
		const lineCells = cells(line);
		for (const run of row.runs) {
			// A run of spaces has no ink: its colour is its background's, checked with the run beside it.
			if (run.text.trim() === "") continue;
			const [fgPart, bgPart] = run.role.split(" on ");
			const designBold = fgPart.includes("bold");
			const designFg = fgPart.replace(" bold", "").trim();
			const span = lineCells.slice(run.col, run.col + visibleWidth(run.text));
			const inked = span.filter((cell) => cell.ch.trim() !== "");
			if (inked.length === 0) {
				out.push({ row: row.row, text: run.text, design: run.role, actual: "(nothing drawn)" });
				continue;
			}
			// An inverse cell draws its glyph in its background colour: the terminal's own, dark, when none is set.
			const roles = inked.map((cell) =>
				family(cell.inverse ? (cell.bg ? fgRole(cell.bg) : "faint") : fgRole(cell.fg)),
			);
			const tally = new Map<string, number>();
			for (const role of roles) tally.set(role, (tally.get(role) ?? 0) + 1);
			const actualFg = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
			const actualBold = inked.filter((cell) => cell.bold).length * 2 > inked.length;
			const hasBg = inked.some((cell) => cell.bg !== undefined || cell.inverse);
			const fgOk = family(designFg) === actualFg;
			// Bold is checked where the design is bold: some plain design runs sit beside bold ones in the same span.
			const boldOk = !designBold || actualBold;
			const bgOk = bgPart === undefined || hasBg;
			if (!fgOk || !boldOk || !bgOk) {
				out.push({
					row: row.row,
					text: run.text,
					design: run.role,
					actual: `${actualFg}${actualBold ? " bold" : ""}${hasBg ? " on bg" : ""}`,
				});
			}
		}
	}
	return out;
}

/** Fits `lines` to a screen `rows` tall, anchored at the bottom as an inline renderer leaves it. */
export function bottomRows(lines: ReadonlyArray<string>, rows: number): string[] {
	return lines.length >= rows ? lines.slice(lines.length - rows) : [...Array(rows - lines.length).fill(""), ...lines];
}
