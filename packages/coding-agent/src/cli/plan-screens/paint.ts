/**
 * THE PLAN SCREENS' INK (RT01–RT08; 30 Oct 2026). Every line those screens print is a list of runs, each a piece of
 * text in one of the canvas's colour roles, so a test can hold a rendered screen against the design cell by cell and a
 * terminal gets each role from the theme, never a hard-coded colour.
 *
 *     role    canvas class   theme token
 *     green   .ac / .g       success
 *     amber   .y / .a        warning
 *     red     .r             error
 *     dim     .d             muted
 *     faint   (bar track)    borderMuted
 *     white   .w, .w .b      bold
 *     text    (none)         the terminal's own
 *
 * Also here, because every plan screen ends with them: the rounded box a choice sits in, the numbered choice inside it,
 * the block bar (`████████░░░░░░`), and the status line a shell command leaves at the bottom ("scriptonia · main ·
 * enter upgrade · esc close" on the left, plan usage and cloud time on the right).
 *
 * Every glyph these screens use is one cell wide, so a string's length is its width on screen.
 */

import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import type { PlanUsage } from "../../core/plan-usage/types.js";
import type { Theme, ThemeColor } from "../../modes/interactive/theme/theme.js";

export type Role = "text" | "white" | "dim" | "faint" | "green" | "amber" | "red";

export interface Run {
	readonly role: Role;
	readonly text: string;
}

export type Line = readonly Run[];

/** How a role becomes colour: the theme's, or nothing at all (a pipe, NO_COLOR, a test reading words). */
export type Paint = (role: Role, text: string) => string;

/** The theme token each role is drawn in. `white` is bold and `text` is the terminal's own colour. */
export const ROLE_TOKEN: Readonly<Record<Exclude<Role, "text" | "white">, ThemeColor>> = {
	green: "success",
	amber: "warning",
	red: "error",
	dim: "muted",
	faint: "borderMuted",
};

export const plainPaint: Paint = (_role, text) => text;

export function themePaint(theme: Theme): Paint {
	return (role, text) => {
		if (text.length === 0 || role === "text") return text;
		if (role === "white") return theme.bold(text);
		return theme.fg(ROLE_TOKEN[role], text);
	};
}

/**
 * The paint a shell command uses: the theme the person chose, at a terminal that shows colour; plain words for a
 * pipe, a file, or NO_COLOR.
 */
export async function cliPaint(
	env: NodeJS.ProcessEnv = process.env,
	tty = process.stdout.isTTY === true,
): Promise<Paint> {
	if (!tty || (env.NO_COLOR !== undefined && env.NO_COLOR !== "")) return plainPaint;
	try {
		const themes = await import("../../modes/interactive/theme/theme.js");
		let ready = true;
		try {
			void themes.theme.name;
		} catch {
			ready = false;
		}
		if (!ready) {
			const { SettingsManager } = await import("../../core/settings-manager.js");
			let chosen: string | undefined;
			try {
				chosen = SettingsManager.create(process.cwd()).getTheme();
			} catch {
				chosen = undefined;
			}
			themes.initTheme(chosen, false);
		}
		return themePaint(themes.theme);
	} catch {
		return plainPaint;
	}
}

/* ── lines ────────────────────────────────────────────────────────────────── */

export const run = (role: Role, text: string): Run => ({ role, text });

/** The words of a line, without colour. */
export function words(line: Line): string {
	return line.map((each) => each.text).join("");
}

export function width(line: Line): number {
	return words(line).length;
}

export function paintLine(line: Line, paint: Paint): string {
	return line.map((each) => paint(each.role, each.text)).join("");
}

/** The line, then spaces up to `columns`. */
export function padTo(line: Line, columns: number): Line {
	const room = columns - width(line);
	return room > 0 ? [...line, run("text", " ".repeat(room))] : line;
}

/** The line with trailing spaces taken off, as a terminal shows it. */
export function trimEnd(line: Line): Line {
	const out = [...line];
	while (out.length > 0) {
		const last = out[out.length - 1] as Run;
		const trimmed = last.text.replace(/ +$/u, "");
		if (trimmed.length > 0) {
			out[out.length - 1] = { role: last.role, text: trimmed };
			break;
		}
		out.pop();
	}
	return out;
}

/** The line cut to `columns` cells, whole runs first, then the last one shortened. */
export function cut(line: Line, columns: number): Line {
	const out: Run[] = [];
	let used = 0;
	for (const each of line) {
		if (used >= columns) break;
		const room = columns - used;
		out.push(each.text.length <= room ? each : { role: each.role, text: each.text.slice(0, room) });
		used += Math.min(room, each.text.length);
	}
	return out;
}

/* ── the bar ──────────────────────────────────────────────────────────────── */

/** "████████░░░░░░": `cells` wide, filled by the share used, the fill and the track in their own roles. */
export function bar(share: number, cells: number, fill: Role, track: Role): Run[] {
	const safe = Number.isFinite(share) ? Math.max(0, Math.min(1, share)) : 0;
	const filled = Math.round(safe * cells);
	const runs: Run[] = [];
	if (filled > 0) runs.push(run(fill, "█".repeat(filled)));
	if (cells - filled > 0) runs.push(run(track, "░".repeat(cells - filled)));
	return runs;
}

/* ── the box and the choice in it ─────────────────────────────────────────── */

/** A rounded box `columns` wide around the lines, each one cell in from the border. */
export function box(lines: readonly Line[], columns: number, border: Role): Line[] {
	const inner = Math.max(0, columns - 4);
	const middle = lines.map(
		(line): Line => [
			run(border, "│"),
			run("text", " "),
			...padTo(cut(line, inner), inner),
			run("text", " "),
			run(border, "│"),
		],
	);
	return [
		[run(border, `╭${"─".repeat(Math.max(0, columns - 2))}╮`)],
		...middle,
		[run(border, `╰${"─".repeat(Math.max(0, columns - 2))}╯`)],
	];
}

export interface BoxChoice {
	label: string;
	/** Quiet words after the label, in their own column. */
	detail?: string;
	/** A short mark between the label and the detail, such as "✓ chosen". */
	note?: string;
}

export interface ChoiceLayout {
	/** The column the details start at, counted inside the box; never left of the longest label plus three. */
	detailAt?: number;
}

/**
 * The numbered choice, one line each: "❯ 1. Upgrade          same as relay upgrade · …". The selected line and its note
 * are green, the others plain, and every detail quiet. A detail too wide for `room` loses its last " · " parts, whole.
 */
export function choiceLines(
	choices: readonly BoxChoice[],
	selected: number,
	room: number,
	layout: ChoiceLayout = {},
): Line[] {
	const heads = choices.map((choice, index) => `${index === selected ? "❯" : " "} ${index + 1}. ${choice.label}`);
	const longest = Math.max(0, ...heads.map((head) => head.length));
	const notes = choices.some((choice) => choice.note);
	const noteAt = longest + 3;
	const noteWidth = Math.max(0, ...choices.map((choice) => choice.note?.length ?? 0));
	const auto = notes ? noteAt + noteWidth + 3 : longest + 3;
	const detailAt = Math.max(auto, layout.detailAt ?? 0);
	return choices.map((choice, index) => {
		const picked = index === selected;
		const head = heads[index] as string;
		let lead = head;
		if (choice.note) lead = `${head.padEnd(noteAt)}${choice.note}`;
		const line: Run[] = [run(picked ? "green" : "text", lead)];
		if (choice.detail) {
			const detail = fitParts(choice.detail.split(" · "), room - detailAt);
			if (detail) line.push(run("text", " ".repeat(Math.max(1, detailAt - lead.length))), run("dim", detail));
		}
		return line;
	});
}

/** The parts joined by " · ", dropping the last ones until the text is at most `room` wide. */
export function fitParts(parts: readonly string[], room: number): string {
	const kept = parts.filter(Boolean);
	while (kept.length > 0 && kept.join(" · ").length > room) kept.pop();
	return kept.join(" · ");
}

/* ── the status line ──────────────────────────────────────────────────────── */

/**
 * The bottom line, quiet: what this is and its keys on the left, plan usage and cloud time on the right, the right
 * flush with the edge. When both don't fit, the right side loses its last parts first, then the left is cut.
 *
 * **Amendment, 31 Oct 2026 (decision 13, the T-pages form everywhere).** Given `where` (the repository and branch),
 * the left side starts as the chat's status line does: the repository bright, the branch after one space
 * ("scriptonia main · enter upgrade · esc close"), not the RT canvas's "scriptonia · main".
 */
export function statusLine(
	left: readonly string[],
	right: readonly string[],
	columns: number,
	where: readonly string[] = [],
): Line {
	const [repo, branch] = where;
	const head = repo ? `${repo}${branch ? ` ${branch}` : ""}` : "";
	const rest = left.filter(Boolean).join(" · ");
	const leftText = [head, rest].filter(Boolean).join(" · ");
	const paint = (text: string): Line => {
		if (!repo || text.length <= repo.length) return [run("dim", text)];
		return [run("white", repo), run("dim", text.slice(repo.length))];
	};
	const parts = right.filter(Boolean);
	for (;;) {
		const rightText = parts.join("  │  ");
		const gap = columns - leftText.length - rightText.length;
		if (parts.length === 0 || gap >= 2) {
			if (parts.length === 0) return paint(leftText.slice(0, columns));
			return paint(`${leftText}${" ".repeat(gap)}${rightText}`);
		}
		parts.pop();
	}
}

/** "claude 5h 34% · wk 52%": one provider's plan usage, as the plan meter last read it. */
export function usageWords(usage: PlanUsage): string | undefined {
	const parts = [
		usage.fiveHourPct === undefined ? undefined : `5h ${Math.round(usage.fiveHourPct)}%`,
		usage.weekPct === undefined ? undefined : `wk ${Math.round(usage.weekPct)}%`,
	].filter((part) => part !== undefined);
	return parts.length === 0 ? undefined : `${usage.provider} ${parts.join(" · ")}`;
}

/** The repository and branch the command was run in, for the status line's left side; nothing outside a repository. */
export function whereWords(cwd: string = process.cwd()): string[] {
	const git = (...args: string[]) => {
		try {
			const out = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 2_000 });
			return out.status === 0 ? out.stdout.trim() : "";
		} catch {
			return "";
		}
	};
	const top = git("rev-parse", "--show-toplevel");
	if (!top) return [];
	const branch = git("branch", "--show-current");
	return [basename(top), ...(branch ? [branch] : [])];
}
