/**
 * The canvas goldens for the "a task coming in" screens (C02, C03, T05, T06, T07, T20, P1), and how a rendered screen
 * is held to them: the rows' words exactly (trailing spaces ignored), and each coloured run's colour role.
 *
 * `<id>.golden.txt` is the match kit's golden (redesign/match/screens/<id>/golden.txt); `<id>.roles.json` is its
 * golden.roles.json cut to the rows' text and runs. A role is what a colour means, not its value (the kit's
 * lib/roles.mjs): the rendered SGR colours are reduced to the same classes as the design's, so "green" is the theme's
 * proven colour wherever the theme puts it.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import stripAnsi from "strip-ansi";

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
	id: string;
	size: { cols: number; rows: number };
	overflowCols: number;
	/** golden.txt's rows, trailing spaces removed. */
	lines: string[];
	rows: GoldenRow[];
}

export function golden(id: string): Golden {
	const roles = JSON.parse(readFileSync(join(here, `${id}.roles.json`), "utf8")) as Omit<Golden, "lines">;
	const lines = readFileSync(join(here, `${id}.golden.txt`), "utf8")
		.split("\n")
		.map((line) => line.replace(/\s+$/u, ""));
	return { ...roles, lines };
}

/** The design's rows `from`..`to` (inclusive), trailing spaces removed. */
export function goldenRows(g: Golden, from: number, to: number): string[] {
	return g.lines.slice(from, to + 1);
}

/** Rendered lines as plain rows, trailing spaces removed. */
export function plainRows(lines: readonly string[]): string[] {
	return lines.map((line) => stripAnsi(line).replace(/\s+$/u, ""));
}

// ── roles ─────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Rgb {
	r: number;
	g: number;
	b: number;
}

function hsl({ r, g, b }: Rgb) {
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

/** The kit's `fgRole`: the meaning of one foreground colour. */
function fgRole(rgb: Rgb | undefined): string {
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

function xterm256(n: number): Rgb {
	const base16 = [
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
	if (n < 16) {
		const [r, g, b] = base16[n] ?? [0, 0, 0];
		return { r, g, b };
	}
	if (n < 232) {
		const i = n - 16;
		const v = (x: number) => (x === 0 ? 0 : 55 + x * 40);
		return { r: v(Math.floor(i / 36)), g: v(Math.floor(i / 6) % 6), b: v(i % 6) };
	}
	const grey = 8 + (n - 232) * 10;
	return { r: grey, g: grey, b: grey };
}

/** The kit's `roleClass`: the roles the comparison tells apart. */
export function roleClass(role: string): string {
	if (/ on inverse/u.test(role)) return "inverse";
	if (/ on selected/u.test(role)) return "selected";
	const fg = role.split(" ")[0] ?? "text";
	if (fg === "white" || fg === "text") return "text";
	if (fg === "dim" || fg === "faint") return "quiet";
	if (fg === "cyan") return "blue";
	return fg;
}

/** Each cell's role class in one rendered line, by column (wide characters are one cell here, as on the canvas). */
export function cellClasses(line: string): string[] {
	const out: string[] = [];
	let fg: Rgb | undefined;
	let bg = false;
	let inverse = false;
	const re = /\x1b\[([0-9;]*)m|\x1b\][^\x07]*(?:\x07|\x1b\\)|([\s\S])/gu;
	for (const match of line.matchAll(re)) {
		if (match[2] !== undefined) {
			const ch = match[2];
			if (inverse) out.push("inverse");
			else if (bg) out.push("selected");
			else out.push(ch.trim() ? roleClass(fgRole(fg)) : "");
			continue;
		}
		if (match[1] === undefined) continue;
		const codes = match[1] === "" ? [0] : match[1].split(";").map(Number);
		for (let i = 0; i < codes.length; i++) {
			const code = codes[i] ?? 0;
			if (code === 0) {
				fg = undefined;
				bg = false;
				inverse = false;
			} else if (code === 7) inverse = true;
			else if (code === 27) inverse = false;
			else if (code === 39) fg = undefined;
			else if (code === 49) bg = false;
			else if (code === 38 && codes[i + 1] === 2) {
				fg = { r: codes[i + 2] ?? 0, g: codes[i + 3] ?? 0, b: codes[i + 4] ?? 0 };
				i += 4;
			} else if (code === 38 && codes[i + 1] === 5) {
				fg = xterm256(codes[i + 2] ?? 0);
				i += 2;
			} else if (code === 48 && codes[i + 1] === 2) {
				bg = true;
				i += 4;
			} else if (code === 48 && codes[i + 1] === 5) {
				bg = true;
				i += 2;
			} else if (code >= 30 && code <= 37) fg = xterm256(code - 30);
			else if (code >= 90 && code <= 97) fg = xterm256(code - 90 + 8);
			else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) bg = true;
		}
	}
	return out;
}

export interface RoleMismatch {
	row: number;
	col: number;
	text: string;
	design: string;
	actual: string;
}

/**
 * Every design run on rows `from`..`to` against the rendered lines (rendered line 0 is design row `from`): each
 * printing cell of the run must have the run's role class. Returns the runs that do not, one entry per run.
 */
export function roleMismatches(g: Golden, from: number, to: number, lines: readonly string[]): RoleMismatch[] {
	const out: RoleMismatch[] = [];
	for (const row of g.rows) {
		if (row.row < from || row.row > to) continue;
		const classes = cellClasses(lines[row.row - from] ?? "");
		for (const run of row.runs) {
			const want = roleClass(run.role);
			const chars = [...run.text];
			for (let i = 0; i < chars.length; i++) {
				const ch = chars[i] ?? "";
				// Spaces carry a role only on a background (the selection tint, an inverse cursor).
				if (!ch.trim() && want !== "selected" && want !== "inverse") continue;
				// A tint the canvas draws past the rendered width (boards drawn wider than stated) has no cell to hold.
				if (!ch.trim() && run.col + i >= classes.length) continue;
				const got = classes[run.col + i] ?? "";
				if (got !== want) {
					out.push({ row: row.row, col: run.col, text: run.text.trim(), design: want, actual: got || "none" });
					break;
				}
			}
		}
	}
	return out;
}

/** The rows that differ, as "row N\n  want: …\n  got:  …", empty when every row matches. `from` is the first design row. */
export function rowDiffs(actual: readonly string[], expected: readonly string[], from: number): string[] {
	const out: string[] = [];
	const got: Array<{ row: number; got: string }> = [];
	for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
		if (actual[i] !== expected[i]) {
			out.push(`row ${from + i}\n  want: ${expected[i] ?? "(none)"}\n  got:  ${actual[i] ?? "(none)"}`);
			got.push({ row: from + i, got: actual[i] ?? "" });
		}
	}
	// For the person updating decision 28's rows: RELAY_D28_DUMP=<dir> appends each call's differences.
	const dir = process.env.RELAY_D28_DUMP;
	if (dir && got.length > 0) {
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "row-diffs.jsonl"), `${JSON.stringify(got)}\n`);
	}
	return out;
}

/**
 * A row a decision changed from the canvas (D-116, 17 Nov 2026: a hard task's agents no longer race unless
 * `meta.race` is on): the row as Relay draws it now, and the decision. Its words replace the canvas's, and its colours
 * are not held to the canvas's runs, which were laid out for the old words.
 */
export interface RowException {
	row: number;
	instead: string;
	/**
	 * "n cancels": 20 Nov 2026, the card's n starts and sends nothing; c sends the words to the chat. "decision 28": the
	 * TUI craft spec (25 Nov 2026): the plan share and pause rule in §6's words, no internal words (sandbox, proof,
	 * snapshot, parks, proven).
	 */
	decision: "D-116" | "n cancels" | "decision 28";
}

/** The canvas's rows `from`.., with each exception's row in its place. */
export function withExceptions(rows: readonly string[], from: number, exceptions: readonly RowException[]): string[] {
	return rows.map((row, index) => exceptions.find((each) => each.row === from + index)?.instead ?? row);
}

/** Role mismatches as one line each; rows an exception changed are left out. */
export function roleDiffs(
	g: Golden,
	from: number,
	to: number,
	lines: readonly string[],
	exceptions: readonly RowException[] = [],
): string[] {
	return roleMismatches(g, from, to, lines)
		.filter((each) => !exceptions.some((exception) => exception.row === each.row))
		.map((each) => `row ${each.row} col ${each.col} "${each.text.slice(0, 40)}": ${each.design} → ${each.actual}`);
}

/** The width the canvas drew rows `from`..`to` at: its widest row there (some boards draw past their stated width). */
export function drawnWidth(g: Golden, from: number, to: number): number {
	return Math.max(g.size.cols, ...g.lines.slice(from, to + 1).map((line) => [...line].length));
}
