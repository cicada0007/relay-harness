/**
 * The result cards' golden kit (match the canvas, 30 Oct 2026). Each screen's golden is the canvas's own rows
 * (`data/<id>.golden.txt`, from the match kit's `golden.txt`) and the colour role of each coloured run
 * (`data/<id>.roles.json`, from `golden.roles.json`). A test renders the screen's card with the design's own sample
 * data at the design's width, then:
 *
 *   - `rowsOf` lines the rendered rows up with the golden's rows for the card (trailing spaces ignored). The canvas draws
 *     its Chat UI boxes 5 or 10 columns wider than the terminal it states (the match kit notes "some drawn rows are 10
 *     columns wider than the stated width"), so a box row is compared without its right edge and the padding or rule
 *     before it; everything to the left of the edge must be the same.
 *   - `rolesOf` reads the colour role of every coloured run the canvas draws in those rows from the rendered cells,
 *     with the match kit's own role rules (`tools/lib/roles.mjs`): the theme token the card used decides the role.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export interface GoldenRun {
	col: number;
	text: string;
	role: string;
}

export interface Golden {
	rows: string[];
	runs: Map<number, GoldenRun[]>;
}

export function golden(id: string): Golden {
	const rows = readFileSync(join(here, "data", `${id}.golden.txt`), "utf8").split("\n");
	const roles = JSON.parse(readFileSync(join(here, "data", `${id}.roles.json`), "utf8")) as {
		rows: Array<{ row: number; runs: GoldenRun[] }>;
	};
	return { rows, runs: new Map(roles.rows.map((row) => [row.row, row.runs])) };
}

/**
 * A row as compared: no trailing spaces, a box row without its right edge and the fill before it, and every frame of the
 * moving cell (M01's ⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏) as one: which frame shows depends only on the moment it is drawn.
 */
export function normalize(row: string): string {
	let text = row.replace(/\s+$/u, "").replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu, "⠿");
	if (/^[╭╰]/u.test(text)) return text.replace(/─*[╮╯]$/u, "");
	if (/^│/u.test(text)) {
		text = text.replace(/│$/u, "").replace(/\s+$/u, "");
		if (/^│ ─+$/u.test(text)) return "│ ─";
	}
	return text;
}

const ANSI = /\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/gu;

export function plain(line: string): string {
	return line.replace(ANSI, "");
}

export interface RowDiff {
	row: number;
	want: string;
	got: string;
}

/**
 * The golden rows `from`…`to` (inclusive) against the rendered lines, row for row. Rows listed in `skip` (by golden
 * row number) are another lane's or an allowed exception, and are not compared.
 */
export function rowsOf(
	g: Golden,
	from: number,
	to: number,
	lines: readonly string[],
	skip: readonly number[] = [],
): RowDiff[] {
	const diffs: RowDiff[] = [];
	for (let row = from; row <= to; row++) {
		if (skip.includes(row)) continue;
		const want = normalize(g.rows[row] ?? "");
		const got = normalize(plain(lines[row - from] ?? ""));
		if (want !== got) diffs.push({ row, want, got });
	}
	return diffs;
}

// ── colour roles (the match kit's tools/lib/roles.mjs) ──────────────────────────────────────────────────────────────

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

export function fgRole(rgb: Rgb | undefined): string {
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

interface Cell {
	ch: string;
	fg?: Rgb;
	bg?: Rgb;
	bold: boolean;
	inverse: boolean;
}

/** The cells of one rendered line, with the colour each was drawn in (truecolor SGR, bold, inverse). */
export function cellsOf(line: string): Cell[] {
	const cells: Cell[] = [];
	let fg: Rgb | undefined;
	let bg: Rgb | undefined;
	let bold = false;
	let inverse = false;
	const parts = line.split(/(\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07)/u);
	for (const part of parts) {
		if (!part) continue;
		if (part.startsWith("\x1b]")) continue;
		if (part.startsWith("\x1b[")) {
			const codes = part.slice(2, -1).split(";").map(Number);
			for (let index = 0; index < codes.length; index++) {
				const code = codes[index] ?? 0;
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
				else if ((code === 38 || code === 48) && codes[index + 1] === 2) {
					const rgb = { r: codes[index + 2] ?? 0, g: codes[index + 3] ?? 0, b: codes[index + 4] ?? 0 };
					if (code === 38) fg = rgb;
					else bg = rgb;
					index += 4;
				}
			}
			continue;
		}
		for (const ch of part) cells.push({ ch, fg, bg, bold, inverse });
	}
	return cells;
}

/** The role of a cell as the kit says it: "green", "white bold", "text on selected", "text on inverse". */
export function cellRole(cell: Cell): string {
	let role = cell.inverse ? "text" : fgRole(cell.fg);
	if (cell.bold) role += " bold";
	if (cell.inverse) role += " on inverse";
	else if (cell.bg) role += " on selected";
	return role;
}

export interface RoleDiff {
	row: number;
	col: number;
	text: string;
	want: string;
	got: string;
}

/**
 * Same role, as far as Relay's theme can draw it: the theme's text is one grey, so the canvas's "white" (brighter
 * text) is text; a run's tinted background ("on tint-blue") is the selected tint or none; and an inverse block is one
 * whatever colour its text was drawn in, since the block shows the text's colour as its background.
 */
function sameRole(want: string, got: string): boolean {
	const simple = (role: string) =>
		role
			.replace(/^\w+( bold)? on inverse$/u, "on inverse")
			.replace(/^white/u, "text")
			.replace(/ on tint-\w+$/u, "")
			.replace(/^cyan/u, "blue");
	return simple(want) === simple(got);
}

/** Each coloured run the canvas draws in rows `from`…`to`, against the rendered cell at its first visible character. */
export function rolesOf(
	g: Golden,
	from: number,
	to: number,
	lines: readonly string[],
	skip: readonly number[] = [],
): RoleDiff[] {
	const diffs: RoleDiff[] = [];
	for (let row = from; row <= to; row++) {
		if (skip.includes(row)) continue;
		const cells = cellsOf(lines[row - from] ?? "");
		for (const run of g.runs.get(row) ?? []) {
			const offset = run.text.search(/\S/u);
			if (offset < 0) continue;
			const col = run.col + offset;
			// The box's right edge is drawn further right than the terminal: compare it with the rendered one.
			const cell =
				/^[│╮╯]$/u.test(run.text.trim()) && col >= cells.length - 1 ? cells[cells.length - 1] : cells[col];
			const got = cell ? cellRole(cell) : "missing";
			if (!sameRole(run.role, got))
				diffs.push({ row, col, text: run.text.trim().slice(0, 24), want: run.role, got });
		}
	}
	return diffs;
}

// ── the card's surroundings ─────────────────────────────────────────────────────────────────────────────────────────

/** 30 Oct 2026 at `hh:mm` on this machine's clock, so "parked 09:21" reads the same in every time zone. */
export function at(hh: number, mm: number, ss = 0): number {
	return new Date(2026, 9, 30, hh, mm, ss).getTime();
}

export interface FakeChat {
	host: import("../../../src/modes/interactive/components/chat-surface.js").ChatSurfaceHost;
	chat: Array<{ render(width: number): string[]; invalidate(): void }>;
	calls: { editor: string; verbs: string[]; opened: string[] };
}

/** A chat with nothing in it but what the test puts there; verbs, the prompt and links are recorded. */
export function fakeChat(now: number): FakeChat {
	const chat: FakeChat["chat"] = [];
	const calls = { editor: "", verbs: [] as string[], opened: [] as string[] };
	const host: FakeChat["host"] = {
		requestRender: () => {},
		columns: () => 140,
		rows: () => 44,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => now,
		board: () => undefined,
		refreshBoard: async () => undefined,
		appendToChat: (component) => chat.push(component),
		isLatestInChat: (component) => chat.length === 0 || chat[chat.length - 1] === component,
		focus: () => {},
		focusEditor: () => {},
		editorText: () => calls.editor,
		setEditorText: (text) => {
			calls.editor = text;
		},
		typeIntoEditor: () => {},
		openUrl: (url) => calls.opened.push(url),
		runTaskVerb: async (verb, args) => {
			calls.verbs.push(args ? `${verb} ${args}` : verb);
		},
		showOverlay: () => ({ hide: () => {} }) as never,
		showStatus: () => {},
		isStreaming: () => false,
	};
	return { host, chat, calls };
}

/** The theme in truecolor, as the canvas's terminal draws it. */
export async function truecolorTheme(): Promise<void> {
	process.env.COLORTERM = "truecolor";
	const chalk = (await import("chalk")).default;
	chalk.level = 3;
	const { initTheme } = await import("../../../src/modes/interactive/theme/theme.js");
	initTheme("relay");
}

/**
 * A card's rows against the golden's rows `from`…`to`: every row equal except the listed exceptions, which must read
 * exactly as listed (so an exception that stops applying fails too). `skip` rows are other lanes'.
 */
export function screenDiffs(
	g: Golden,
	from: number,
	to: number,
	lines: readonly string[],
	skip: readonly number[] = [],
): Record<number, string> {
	const out: Record<number, string> = {};
	for (const diff of rowsOf(g, from, to, lines, skip)) out[diff.row] = diff.got;
	return out;
}
