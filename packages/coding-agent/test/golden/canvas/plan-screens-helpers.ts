/**
 * Holds a plan screen (RT01–RT08) against the canvas: `data/<id>/golden.txt` is the design's rows, trailing spaces
 * off, and `data/<id>/roles.json` the colour role of every run on them, both taken from
 * relay_harness/redesign/match/screens/<id>/ on 30 Oct 2026.
 *
 * `expectCanvas` compares the rendered rows word for word, then cell by cell compares each non-space cell's role with
 * the design's (white and white bold are one role, `white`; a selected or inverse background is the chat's, not a
 * plan screen's, and is not compared). A row the design and Relay are allowed to differ on is named with the decision
 * that allows it, and only those.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { Line, Role } from "../../../src/cli/plan-screens/paint.js";

const DATA = join(import.meta.dirname, "data");

interface Roles {
	size: { cols: number; rows: number };
	rows: { row: number; runs: { col: number; text: string; role: string }[] }[];
}

export function canvasGolden(id: string): { rows: string[]; roles: Roles } {
	const rows = readFileSync(join(DATA, id, "golden.txt"), "utf8")
		.replace(/\n$/u, "")
		.split("\n");
	const roles = JSON.parse(readFileSync(join(DATA, id, "roles.json"), "utf8")) as Roles;
	return { rows, roles };
}

const LETTER: Record<Role, string> = { text: "t", white: "w", dim: "d", faint: "f", green: "g", amber: "a", red: "r" };

function designLetter(role: string): string | undefined {
	if (/ on (selected|inverse)/u.test(role)) return undefined;
	const fg = role.split(" ")[0] ?? "text";
	if (fg === "white") return "w";
	if (fg === "text") return "t";
	if (fg === "dim") return "d";
	if (fg === "faint") return "f";
	if (fg === "green") return "g";
	if (fg === "amber") return "a";
	if (fg === "red") return "r";
	return fg.slice(0, 1);
}

/** "tttt wwww dddd": each cell's role as one letter, spaces as spaces. */
function letters(line: Line): string {
	return line
		.map((each) => [...each.text].map((ch) => (ch === " " ? " " : LETTER[each.role])).join(""))
		.join("")
		.trimEnd();
}

function designLetters(id: string, row: number, text: string): string {
	const { roles } = canvasGolden(id);
	const runs = roles.rows.find((each) => each.row === row)?.runs ?? [];
	const cells: string[] = [...text].map((ch) => (ch === " " ? " " : "t"));
	for (const each of runs) {
		const letter = designLetter(each.role);
		[...each.text].forEach((ch, i) => {
			const at = each.col + i;
			if (at < cells.length && ch !== " ") cells[at] = letter ?? "?";
		});
	}
	return cells.join("").trimEnd();
}

export interface CanvasException {
	/** The design row (0-based, as in roles.json). */
	row: number;
	/** The decision that allows it: "decision 11". */
	decision: string;
	/** Relay does not show this row at all. */
	hidden?: boolean;
	/** What Relay shows instead: the words. */
	shows?: string;
	/**
	 * The design drew this row wider than its own terminal (the status lines, 149 columns on a 139-column window): the
	 * words and colours are compared with each run of spaces taken as one, and the row must fit the terminal.
	 */
	pastTheEdge?: number;
	/**
	 * Decision 13 (the T-pages status line everywhere): the design's "scriptonia · main · …" status row is drawn
	 * "scriptonia main · …", the repository bright and the rest quiet. Compared as `pastTheEdge` rows are, with that
	 * one change.
	 */
	tForm?: boolean;
}

/** Decision 13: "scriptonia · main · keys" as the chat's status line says it, "scriptonia main · keys". */
export function tFormRow(row: string): string {
	return row.replace(/^(\S+) · (\S+)/u, "$1 $2");
}

/** Each run of spaces as one: "a   b" and "a b" are the same row. */
const squeeze = (text: string) => text.replace(/ {2,}/gu, " ");

/**
 * The rendered `lines` are the design's rows `first` to `first + lines.length - 1`: the same words (trailing spaces off)
 * and each cell in the design's role, except the rows `exceptions` names.
 */
export function expectCanvas(
	id: string,
	lines: readonly Line[],
	first: number,
	exceptions: CanvasException[] = [],
): void {
	const { rows } = canvasGolden(id);
	const want: string[] = [];
	const got: string[] = [];
	const wantRoles: string[] = [];
	const gotRoles: string[] = [];
	let index = 0;
	for (let at = first; index < lines.length; at += 1) {
		const exception = exceptions.find((each) => each.row === at);
		// A design row Relay does not show takes no rendered line.
		if (exception?.hidden) continue;
		const line = lines[index] ?? [];
		const text = line
			.map((each) => each.text)
			.join("")
			.trimEnd();
		if (exception?.pastTheEdge !== undefined) {
			// Decision 28 (TUI craft spec §1.3): one separator in a row, " · ", never "│".
			const design = exception.tForm ? tFormRow(rows[at] ?? "").replaceAll("│", "·") : (rows[at] ?? "");
			got.push(squeeze(text));
			want.push(squeeze(design));
			gotRoles.push(`${at}: ${squeeze(letters(line))}`);
			let roles = designLetters(id, at, rows[at] ?? "");
			if (exception.tForm) {
				// The repository bright, " ·" gone after it, the rest as drawn.
				const repo = (rows[at] ?? "").split(" ")[0] ?? "";
				roles = `${"w".repeat(repo.length)}${roles.slice(repo.length + 2)}`;
			}
			wantRoles.push(`${at}: ${squeeze(roles)}`);
			expect(text.length, `row ${at} fits ${exception.pastTheEdge} columns`).toBeLessThanOrEqual(
				exception.pastTheEdge,
			);
		} else if (exception?.shows !== undefined) {
			got.push(text);
			want.push(exception.shows ?? "");
		} else {
			got.push(text);
			want.push(rows[at] ?? "");
			gotRoles.push(`${at}: ${letters(line)}`);
			wantRoles.push(`${at}: ${designLetters(id, at, rows[at] ?? "")}`);
		}
		index += 1;
	}
	expect(got).toEqual(want);
	expect(gotRoles).toEqual(wantRoles);
}
