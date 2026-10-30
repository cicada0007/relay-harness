/**
 * The canvas golden tests' shared parts (the "match the canvas" pass, 30 Oct 2026). Each `<id>.test.ts` draws one
 * screen of the founder's design canvas with the real components and the design's own sample data, then checks it
 * against `<id>/golden.txt` (the exact rows) and `<id>/golden.roles.json` (the colour role of every run), both copied
 * from the redesign's match kit (`redesign/match/screens/<id>/`).
 *
 * - Rows compare with trailing spaces ignored. The one moving cell (the braille spinner) compares as any frame: which
 *   frame shows depends on the shared clock, not the screen.
 * - Colours compare by role class, as the kit's compare does: plain (text, bright), quiet (dim, faint), green, red,
 *   amber, inverse, selected. A bright run must also be bold (match-rules: ".w bold").
 * - Known differences are listed per screen with the decision that allows them (DECISIONS.md 9–12) or the canvas
 *   conflict that forces them; nothing else may differ.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TUI } from "@relay/tui";
import { setKeybindings, visibleWidth } from "@relay/tui";
import chalk from "chalk";
import { KeybindingsManager } from "../../../src/core/keybindings.js";
import { CustomEditor, promptPlaceholder } from "../../../src/modes/interactive/components/custom-editor.js";
import { USER_PROMPT_PREFIX } from "../../../src/modes/interactive/components/user-row.js";
import { getPromptEditorTheme, theme } from "../../../src/modes/interactive/theme/theme.js";

const here = dirname(fileURLToPath(import.meta.url));

export interface GoldenRun {
	col: number;
	text: string;
	role: string;
}

export interface GoldenRow {
	row: number;
	text: string;
	runs: GoldenRun[];
}

export interface Golden {
	rows: string[];
	roles: GoldenRow[];
	size: { cols: number; rows: number };
}

/** A screen's golden rows and roles. */
export function loadGolden(id: string): Golden {
	const text = readFileSync(join(here, id, "golden.txt"), "utf8");
	const roles = JSON.parse(readFileSync(join(here, id, "golden.roles.json"), "utf8")) as {
		rows: GoldenRow[];
		size: { cols: number; rows: number };
	};
	const rows = text.split("\n");
	if (rows[rows.length - 1] === "") rows.pop();
	return { rows, roles: roles.rows, size: roles.size };
}

/** An explanation board's snippets: each "## snippet n · label" with its rows and roles. */
export function loadSnippets(id: string): Array<{ n: number; label: string; rows: string[]; roles: GoldenRow[] }> {
	const json = JSON.parse(readFileSync(join(here, id, "golden.roles.json"), "utf8")) as {
		snippets: Array<{ n: number; label: string; rows: GoldenRow[] }>;
	};
	return json.snippets.map((snippet) => ({
		n: snippet.n,
		label: snippet.label,
		rows: snippet.rows.map((row) => row.text),
		roles: snippet.rows,
	}));
}

// ── cells ──

export interface Cell {
	char: string;
	fg?: { r: number; g: number; b: number } | number;
	bg?: { r: number; g: number; b: number } | number;
	bold: boolean;
	inverse: boolean;
}

/** Reads one rendered line into cells: SGR colours and weights kept, every other escape dropped. */
export function cellsOf(line: string): Cell[] {
	const cells: Cell[] = [];
	let fg: Cell["fg"];
	let bg: Cell["bg"];
	let bold = false;
	let inverse = false;
	let index = 0;
	while (index < line.length) {
		const char = line[index] ?? "";
		if (char === "\x1b") {
			const next = line[index + 1];
			if (next === "[") {
				const end = /[@-~]/u.exec(line.slice(index + 2));
				const at = end ? index + 2 + end.index : line.length - 1;
				if (line[at] === "m") {
					const codes = line
						.slice(index + 2, at)
						.split(";")
						.map((code) => (code === "" ? 0 : Number(code)));
					for (let k = 0; k < codes.length; k++) {
						const code = codes[k] ?? 0;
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
						else if (code === 38 || code === 48) {
							let value: Cell["fg"];
							if (codes[k + 1] === 2) {
								value = { r: codes[k + 2] ?? 0, g: codes[k + 3] ?? 0, b: codes[k + 4] ?? 0 };
								k += 4;
							} else {
								value = codes[k + 2] ?? 0;
								k += 2;
							}
							if (code === 38) fg = value;
							else bg = value;
						} else if (code >= 30 && code <= 37) fg = code - 30;
						else if (code >= 90 && code <= 97) fg = code - 90 + 8;
						else if (code >= 40 && code <= 47) bg = code - 40;
					}
				}
				index = at + 1;
				continue;
			}
			// OSC, APC and the like end at BEL or ST.
			const bel = line.indexOf("\x07", index);
			const st = line.indexOf("\x1b\\", index + 1);
			const ends = [bel, st >= 0 ? st + 1 : -1].filter((at) => at >= 0);
			index = ends.length > 0 ? Math.min(...ends) + 1 : line.length;
			continue;
		}
		const code = line.codePointAt(index) ?? 0;
		const glyph = String.fromCodePoint(code);
		index += glyph.length;
		const width = visibleWidth(glyph);
		if (width === 0) continue;
		cells.push({
			char: glyph,
			...(fg === undefined ? {} : { fg }),
			...(bg === undefined ? {} : { bg }),
			bold,
			inverse,
		});
		for (let extra = 1; extra < width; extra++) cells.push({ char: "", bold, inverse });
	}
	return cells;
}

const ANSI16 = [
	"faint",
	"red",
	"green",
	"amber",
	"blue",
	"purple",
	"cyan",
	"text",
	"dim",
	"red",
	"green",
	"amber",
	"blue",
	"purple",
	"cyan",
	"white",
];

function xterm256(n: number): { r: number; g: number; b: number } {
	if (n < 232) {
		const i = n - 16;
		const v = (x: number) => (x === 0 ? 0 : 55 + x * 40);
		return { r: v(Math.floor(i / 36)), g: v(Math.floor(i / 6) % 6), b: v(i % 6) };
	}
	const g = 8 + (n - 232) * 10;
	return { r: g, g, b: g };
}

/** The kit's own reduction of a colour to its role (match/tools/lib/roles.mjs). */
function fgRole(rgb: { r: number; g: number; b: number }): string {
	const R = rgb.r / 255;
	const G = rgb.g / 255;
	const B = rgb.b / 255;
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
	if (d * 255 < 28 || s < 0.15) {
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

/** A role as the kit's compare classes it: plain, quiet, green, red, amber, inverse, selected. */
export function roleClass(role: string): string {
	if (/ on inverse/u.test(role)) return "inverse";
	if (/ on selected/u.test(role)) return "selected";
	const fg = role.split(" ")[0] ?? "text";
	if (fg === "white" || fg === "text") return "plain";
	if (fg === "dim" || fg === "faint") return "quiet";
	if (fg === "cyan") return "blue";
	return fg;
}

export function cellClass(cell: Cell): string {
	if (cell.inverse) return "inverse";
	if (cell.bg !== undefined) return "selected";
	if (cell.fg === undefined) return "plain";
	const role =
		typeof cell.fg === "number" ? (cell.fg < 16 ? ANSI16[cell.fg] : fgRole(xterm256(cell.fg))) : fgRole(cell.fg);
	return roleClass(role ?? "text");
}

// ── comparing ──

const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu;

function plainRow(cells: readonly Cell[]): string {
	return cells
		.map((cell) => cell.char)
		.join("")
		.replace(/\s+$/u, "");
}

/** The screen's rows as text, trailing spaces gone and the spinner's frame made one. */
export function textRows(lines: readonly string[]): string[] {
	return lines.map((line) => plainRow(cellsOf(line)).replace(SPINNER, "⠿"));
}

export function goldenTextRows(golden: Golden): string[] {
	return golden.rows.map((row) => row.replace(/\s+$/u, "").replace(SPINNER, "⠿"));
}

/** Every golden run's colour against the rendered cells: "row 5 col 39 "needs your answer": plain → quiet". */
export function roleDifferences(
	lines: readonly string[],
	roles: readonly GoldenRow[],
	options: { rowOffset?: number; exceptRows?: readonly number[] } = {},
): string[] {
	const out: string[] = [];
	const rowOffset = options.rowOffset ?? 0;
	for (const row of roles) {
		const cells = cellsOf(lines[row.row - rowOffset] ?? "");
		const excepted = options.exceptRows?.includes(row.row) === true;
		for (const run of row.runs) {
			const want = roleClass(run.role);
			const chars = [...run.text];
			let col = run.col;
			for (const char of chars) {
				const cell = cells[col];
				col += visibleWidth(char) || 1;
				// Blank cells carry no colour, except the selected tint. An inverse run's blanks are skipped too: the kit's
				// extraction gives the cell after an inverse span to the span (the source draws `<span class="inv">?</span>`).
				if (char.trim() === "" && want !== "selected") continue;
				if (!cell && excepted) break;
				const got = cell ? cellClass(cell) : "missing";
				if (got !== want) {
					out.push(`row ${row.row} col ${run.col} ${JSON.stringify(run.text.trim())}: ${want} → ${got}`);
					break;
				}
				if (/^white/u.test(run.role) && char.trim() !== "" && cell && !cell.bold) {
					out.push(`row ${row.row} col ${run.col} ${JSON.stringify(run.text.trim())}: bright → not bold`);
					break;
				}
			}
		}
	}
	return out;
}

// ── the parts every screen shares ──

/** Bold and inverse come through chalk, which stays quiet when the test's output is not a terminal. */
export function forceColour(): void {
	chalk.level = 3;
}

/** The shell line above the chat: "~/code/scriptonia $ relay", as the terminal draws it. */
export function shellLine(): string {
	return `${theme.fg("muted", "~/code/scriptonia $")} relay`;
}

const fakeTui = {
	requestRender: () => {},
	showOverlay: () => ({
		hide() {},
		setHidden() {},
		isHidden: () => false,
		focus() {},
		unfocus() {},
		isFocused: () => false,
	}),
	terminal: { rows: 40, columns: 137 },
} as unknown as TUI;

/** The prompt between its two rules (T00, the bottom three rows), empty and focused, as the chat builds it. */
export function promptRows(width: number): string[] {
	setKeybindings(new KeybindingsManager());
	const editor = new CustomEditor(fakeTui, getPromptEditorTheme(), new KeybindingsManager(), {
		paddingX: 0,
		placeholder: promptPlaceholder,
		placeholderColor: (text) => theme.fg("muted", text),
		frameStyle: "rules",
		promptPrefix: USER_PROMPT_PREFIX,
	});
	editor.focused = true;
	return editor.render(width);
}

/** Lays rows out on a screen `height` rows tall: `top` from the first row, `bottom` ending on the last. */
export function screen(height: number, top: readonly string[], bottom: readonly string[]): string[] {
	const fill = Math.max(0, height - top.length - bottom.length);
	return [...top, ...Array.from({ length: fill }, () => ""), ...bottom].slice(0, Math.max(height, top.length));
}
