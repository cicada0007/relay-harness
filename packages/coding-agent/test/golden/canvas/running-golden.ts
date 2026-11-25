/**
 * THE CANVAS GOLDENS, FOR THE "WHILE IT RUNS" LANE (match the canvas, 30 Oct 2026). Each screen's golden is the design's
 * own text, row by row (`fixtures/<id>.golden.txt`, from the match kit's `golden.txt`), and the colour role of each run
 * of it (`fixtures/<id>.roles.json`, trimmed from `golden.roles.json`). A test renders the screen's components with the
 * design's sample data at the design's size and asserts:
 *
 * - **rows**: each rendered row equals the design's row exactly, trailing spaces ignored;
 * - **colours**: each run of the design is drawn in the same role, read from the SGR the theme wrote. Roles are compared
 *   as the match kit compares them (`compare.mjs`): white and text are one class, dim and faint one ("quiet"), cyan is
 *   blue; inverse and the selected tint are their own.
 *
 * Only the differences decisions 9–12 allow may be listed, each with its decision number (`Exception`).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setDefaultTerminalColors, visibleWidth } from "@relay/tui";
import chalk from "chalk";
import { expect } from "vitest";
import { loadThemeFromPath, setThemeInstance } from "../../../src/modes/interactive/theme/theme.js";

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

/** The screen's rows as the design draws them (0-based), and the coloured runs of each. */
export function golden(id: string): { rows: string[]; roles: Map<number, GoldenRow> } {
	const rows = readFileSync(join(here, "fixtures", `${id}.golden.txt`), "utf8").split("\n");
	const json = JSON.parse(readFileSync(join(here, "fixtures", `${id}.roles.json`), "utf8")) as {
		rows?: GoldenRow[];
		snippets?: { n: number; rows: GoldenRow[] }[];
	};
	const roles = new Map<number, GoldenRow>();
	for (const row of json.rows ?? []) roles.set(row.row, row);
	return { rows, roles };
}

/** One snippet of an explanation board (M01, M06): its rows and their runs, from 0. */
export function goldenSnippet(id: string, n: number): GoldenRow[] {
	const json = JSON.parse(readFileSync(join(here, "fixtures", `${id}.roles.json`), "utf8")) as {
		snippets: { n: number; rows: GoldenRow[] }[];
	};
	return json.snippets.find((snippet) => snippet.n === n)?.rows ?? [];
}

/** Relay's own theme, in truecolor, so every colour on screen is a theme token's. */
export function useRelayTheme(): void {
	// The terminal answers OSC 11 with Relay's own background, so diff lines get their tint as they do on screen.
	// Bold and inverse are chalk's; a test's stdout is no terminal, so turn them on as the terminal has them.
	chalk.level = 3;
	setDefaultTerminalColors({ foreground: { r: 0xe8, g: 0xe8, b: 0xe8 }, background: { r: 0x14, g: 0x14, b: 0x14 } });
	const path = join(here, "../../../src/modes/interactive/theme/relay.json");
	setThemeInstance(loadThemeFromPath(path, "truecolor"));
}

/** The match kit's role classes (`compare.mjs` `roleClass`). */
export function roleClass(role: string | undefined): string {
	if (!role) return "text";
	if (/ on inverse/u.test(role)) return "inverse";
	if (/ on selected/u.test(role)) return "selected";
	const fg = role.split(" ")[0] ?? "text";
	if (fg === "white" || fg === "text") return "text";
	if (fg === "dim" || fg === "faint") return "quiet";
	if (fg === "cyan") return "blue";
	return fg;
}

interface Rgb {
	r: number;
	g: number;
	b: number;
}

/** The kit's foreground role of one colour (`lib/roles.mjs` `fgRole`). */
function fgRole(rgb: Rgb | null): string {
	if (!rgb) return "text";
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

/** The terminal background the theme draws on: a cell whose background is this has none. */
const BASE: Rgb = { r: 0x14, g: 0x14, b: 0x14 };

/** The kit's background class (`bgRole`): none, inverse, selected; a saturated tint leaves the foreground's class. */
function bgClass(rgb: Rgb | null): string | undefined {
	if (!rgb) return undefined;
	if (Math.abs(rgb.r - BASE.r) + Math.abs(rgb.g - BASE.g) + Math.abs(rgb.b - BASE.b) < 6) return undefined;
	const max = Math.max(rgb.r, rgb.g, rgb.b);
	const min = Math.min(rgb.r, rgb.g, rgb.b);
	const l = (max + min) / 2 / 255;
	if (l > 0.55) return "inverse";
	const d = (max - min) / 255;
	const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
	if (max - min >= 28 && s >= 0.15) return undefined;
	return "selected";
}

/** A rendered row as cells: its text, and each column's role class. */
export interface Cells {
	text: string;
	classes: string[];
}

/** Reads one rendered line (text with SGR escapes) into its text and each column's role class. */
export function cellsOf(line: string): Cells {
	let fg: Rgb | null = null;
	let bg: Rgb | null = null;
	let inverse = false;
	let text = "";
	const classes: string[] = [];
	const pattern = /\x1b\[([0-9;]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]|([\s\S])/gu;
	for (const match of line.matchAll(pattern)) {
		if (match[1] !== undefined) {
			const params = match[1] === "" ? [0] : match[1].split(";").map(Number);
			for (let index = 0; index < params.length; index++) {
				const n = params[index];
				if (n === 0) {
					fg = null;
					bg = null;
					inverse = false;
				} else if (n === 7) inverse = true;
				else if (n === 27) inverse = false;
				else if (n === 39) fg = null;
				else if (n === 49) bg = null;
				else if ((n === 38 || n === 48) && params[index + 1] === 2) {
					const rgb = { r: params[index + 2] ?? 0, g: params[index + 3] ?? 0, b: params[index + 4] ?? 0 };
					if (n === 38) fg = rgb;
					else bg = rgb;
					index += 4;
				} else if ((n === 38 || n === 48) && params[index + 1] === 5) index += 2;
			}
			continue;
		}
		const char = match[2];
		if (char === undefined) continue;
		const width = visibleWidth(char);
		if (width === 0) {
			text += char;
			continue;
		}
		const back = inverse ? "inverse" : bgClass(bg);
		const cls = back ?? roleClass(fgRole(fg));
		text += char;
		for (let column = 0; column < width; column++) classes.push(cls);
	}
	return { text, classes };
}

/** A difference the decisions allow, listed in the test with its decision number. */
export interface Exception {
	/** The design row (0-based). */
	row: number;
	/**
	 * 14 is the design spec's conflict list (K1–K30), named in `why`. 28 is the TUI craft spec (25 Nov 2026): its
	 * exceptions give the row's new `text`, which is compared; only the row's colours are not.
	 */
	decision: 9 | 10 | 11 | 12 | 14 | 28;
	why: string;
	/** Decision 28: the row as the craft spec words it. */
	text?: string;
}

/**
 * Asserts that `rendered` (rows with SGR) equals the design's rows `from`…`to` (0-based, inclusive): text exactly
 * (trailing spaces ignored) and every coloured run in its role. `at` is the design row the first rendered row stands at.
 */
/** The spinner's frames: a moving cell's frame is the instant it was drawn at, so goldens compare it as one glyph. */
const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu;

function still(text: string): string {
	return text.replace(SPINNER, "⠿");
}

export function expectGoldenRows(
	id: string,
	rendered: readonly string[],
	options: {
		at: number;
		exceptions?: readonly Exception[];
		colours?: boolean;
		/** Rows another part draws (a fact this lane does not hold), checked by the test itself; never a decision. */
		skipRows?: readonly number[];
		/** Rows whose text must match but whose colours another lane's theme decides (named in the test). */
		colourSkipRows?: readonly number[];
		/**
		 * Decision 14, design spec K18: green is only for Relay's checks. On these rows the design's green ✓ for a step
		 * that is not a check is drawn as a quiet ● (the rest of the row as drawn).
		 */
		k18Rows?: readonly number[];
	},
): void {
	const { rows: drawn, roles: drawnRoles } = golden(id);
	const k18 = new Set(options.k18Rows ?? []);
	const rows = drawn.map((text, row) => (k18.has(row) ? text.replace("✓", "●") : text));
	const roles = new Map(
		[...drawnRoles].map(([row, design]) => [
			row,
			k18.has(row)
				? {
						...design,
						runs: design.runs.map((run) =>
							run.text === "✓" && run.role === "green" ? { ...run, role: "dim" } : run,
						),
					}
				: design,
		]),
	);
	const rewritten = new Map(
		(options.exceptions ?? []).flatMap((exception) =>
			exception.text === undefined ? [] : [[exception.row, exception.text] as const],
		),
	);
	const skip = new Set([
		...(options.exceptions ?? []).filter((exception) => exception.text === undefined).map((each) => each.row),
		...(options.skipRows ?? []),
	]);
	const want: string[] = [];
	const got: string[] = [];
	rendered.forEach((line, index) => {
		const row = options.at + index;
		if (skip.has(row)) return;
		want.push(`${String(row).padStart(2)}│${still((rewritten.get(row) ?? rows[row] ?? "").trimEnd())}`);
		got.push(`${String(row).padStart(2)}│${still(cellsOf(line).text.trimEnd())}`);
	});
	expect(got.join("\n")).toBe(want.join("\n"));
	if (options.colours === false) return;
	const wrong: string[] = [];
	rendered.forEach((line, index) => {
		const row = options.at + index;
		if (skip.has(row) || rewritten.has(row)) return;
		const design = roles.get(row);
		if (!design || options.colourSkipRows?.includes(row)) return;
		const cells = cellsOf(line);
		for (const run of design.runs) {
			const want = roleClass(run.role);
			const chars = [...run.text];
			let column = run.col;
			for (const char of chars) {
				const width = Math.max(1, visibleWidth(char));
				if (char.trim() !== "") {
					const have = cells.classes[column] ?? "text";
					if (have !== want) {
						wrong.push(
							`row ${row} col ${column} "${char}" in "${run.text.trim()}": design ${want}, drawn ${have}`,
						);
						break;
					}
				}
				column += width;
			}
		}
	});
	expect(wrong).toEqual([]);
}
