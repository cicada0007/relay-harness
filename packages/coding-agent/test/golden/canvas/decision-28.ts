/**
 * DECISION 28's REWRITES OF A CANVAS GOLDEN (TUI craft spec, 25 Nov 2026, §6 "shared vocabulary for the active loop").
 * The canvas drew the board and the done and stopped cards in words the spec retired (proven L1, parked, bell sent,
 * Whose, not verified, sandboxes removed, tok …). A test keeps comparing every other row with the canvas, and names
 * each row the spec rewrote: its new text, `null` when the spec removed it, or several rows when one became more.
 * Rows that moved because one above them went away are compared at their new place.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { Exception } from "./running-golden.js";

/** By golden row number: the row's new text, `null` when it is gone, or the rows it became. */
export type Rewrites = Readonly<Record<number, string | null | readonly string[]>>;

/** The golden rows `want` (row `from` first) with `rewrites` applied: what is drawn now. */
export function rewritten(want: readonly string[], from: number, rewrites: Rewrites): string[] {
	return want.flatMap((row, index) => {
		const rewrite = rewrites[from + index];
		if (rewrite === undefined) return [row];
		if (rewrite === null) return [];
		return typeof rewrite === "string" ? [rewrite] : [...rewrite];
	});
}

/**
 * The rendered `lines` placed back at the golden rows they stand for, so a role check compares a row the spec kept
 * with the canvas's row: a rewritten row's place is "" (the caller skips it).
 */
export function aligned(lines: readonly string[], from: number, count: number, rewrites: Rewrites): string[] {
	const out: string[] = [];
	let at = 0;
	for (let index = 0; index < count; index++) {
		const rewrite = rewrites[from + index];
		if (rewrite === undefined) {
			out.push(lines[at] ?? "");
			at += 1;
		} else {
			out.push("");
			at += rewrite === null ? 0 : typeof rewrite === "string" ? 1 : rewrite.length;
		}
	}
	return out;
}

/** The rows a role check skips: every rewritten one. */
export function rewrittenRows(rewrites: Rewrites): number[] {
	return Object.keys(rewrites).map(Number);
}

/**
 * Expects `got` (plain, normalised rows) to be the canvas's `want` with decision 28's rewrites. With
 * RELAY_D28_DUMP=<dir>, also writes both to `<dir>/<id>.json` for the person updating the rewrites.
 */
export function expectRewritten(
	id: string,
	want: readonly string[],
	got: readonly string[],
	from: number,
	rewrites: Rewrites,
): void {
	const dir = process.env.RELAY_D28_DUMP;
	if (dir) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, from, want, got }, null, 1));
	}
	expect([...got]).toEqual(rewritten(want, from, rewrites));
}

/** A screen kit's role differences ("row 3 col 2 …") without the rows decision 28 rewrote. */
export function outsideRewrites(differences: readonly string[], rewrites: Rewrites): string[] {
	const rows = rewrittenRows(rewrites);
	return differences.filter((difference) => !rows.some((row) => difference.startsWith(`row ${row} `)));
}

// ── the live rows (T08, T10, T11), shared with stack-wiring.test.ts ──

/** Decision 28 (TUI craft spec, 25 Nov 2026): the row's new words, compared as text; its colours are not. */
export const d28 = (row: number, why: string, text: string): Exception => ({ row, decision: 28, why, text });

/**
 * T08's live rows in the craft spec's words: no token counts (§1.6: only on request), the plan shares in §6's short
 * form with "ChatGPT" for the codex plan, "pauses at 25% of 5h", and the keys without "agents keep running if you
 * close this" (the detach note says what happens).
 */
export const T08_28: Exception[] = [
	d28(
		30,
		"§1.6, §6",
		"upload-limits  ⠿ Working 4m 12s · Claude 9% · ChatGPT 6% of 5h · esc to interrupt · pauses at 25% of 5h",
	),
	d28(
		32,
		"§1.6",
		"  codex          ⠿ Editing         Edit src/middleware/rateLimit.ts  +57 −2    3/6 · adding the limiter middleware",
	),
	d28(
		33,
		"§1.6",
		"  claude         ⠿ Running tests   Bash pnpm test tests/api                    4/7 · writing the test for R2",
	),
	d28(35, "§2.1", "s stop an agent   w watch   ctrl+o full transcript   ^D detach"),
];

/**
 * T10 and T11 in the craft spec's words: the plan shares in §6's short form; an agent from "said done" until Relay's
 * checks end reads "Checking the work…" (never "Verifying · said done · not verified yet"); what stopping keeps without
 * "sandbox b's snapshot (snap_b_0720)" or "its 25% budget".
 */
export const T11_28: Exception[] = [
	d28(0, "§6", "upload-limits  ⠿ Working 7m 41s · 2 agents · Claude 12% · ChatGPT 8% of 5h"),
	d28(
		1,
		"§6",
		"  codex          ⠿ Checking the work…  on a clean copy                                              +72 −2   4 files   ChatGPT 8%",
	),
];
export const T10_28: Exception[] = [
	d28(25, "§6", "upload-limits  ⠿ Working 7m 20s · 2 agents · Claude 12% · ChatGPT 8% of 5h"),
	d28(
		27,
		"§6",
		"  codex          ⠿ Checking the work…  on a clean copy                                              +72 −2   4 files   ChatGPT 8%",
	),
	d28(31, "§6", "› claude         Claude 12% of 5h · writing tests · 2 files changed · 13% left before it pauses"),
	d28(32, "§6", "  codex          ChatGPT 8% of 5h · Checking the work…"),
	d28(34, "§2.3", "claude finishes its current step, then its work so far is saved on relay/upload-limits-claude."),
	d28(35, "§2.3", "/resume claude picks up from there. codex keeps working."),
];
