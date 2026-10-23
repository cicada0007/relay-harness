/**
 * The terminal's screens as the Relay Terminal design guide draws them (D-86): every screen is a header line, the body,
 * the key hints and the status line, on the theme's colours. One accent: green is Relay; amber only when something
 * needs the person; red only for a failure; blue for links. Every state is a glyph and a word, so colour is never the
 * only signal: ✓ done, ✗ failed or set aside, ● waits for you, ○ queued, the spinner for running.
 *
 * Design for 80 columns, use up to 120, never more. Column 1 holds the glyph, text starts at column 4. Facts at the
 * right (a time, a cost) align to the last column and are the first thing dropped when a line is too narrow.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@relay/tui";
import { theme } from "../theme/theme.js";

/** The widest a screen is drawn: wider terminals centre it. */
export const WORK_MAX_WIDTH = 120;

/** Under this, the facts on the right of a line are dropped first. */
const NARROW = 60;

/** The running spinner: ten braille frames, one every 120 ms, the only thing on a screen that moves. */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const SPINNER_MS = 120;

export const GLYPH = {
	relay: "◉",
	prompt: "›",
	done: "✓",
	failed: "✗",
	waits: "●",
	queued: "○",
	selected: "▸",
	separator: "·",
	more: "…",
	rule: "─",
} as const;

// ── Colour roles, as the guide names them, on the theme's own colours ──

export const look = {
	fg: (text: string) => theme.fg("text", text),
	muted: (text: string) => theme.fg("muted", text),
	/** Decoration only: rules and the prompt box. Never words a person must read. */
	dim: (text: string) => theme.fg("dim", text),
	green: (text: string) => theme.fg("accent", text),
	greenSoft: (text: string) => theme.fg("mdHeading", text),
	greenDeep: (text: string) => theme.fg("successDim", text),
	amber: (text: string) => theme.fg("warning", text),
	red: (text: string) => theme.fg("error", text),
	blue: (text: string) => theme.fg("mdLink", text),
	code: (text: string) => theme.fg("mdCode", text),
	bold: (text: string) => theme.bold(text),
};

/** A key the way the hints show it: the key on a raised chip. */
function chip(key: string): string {
	return theme.getPopupBackgroundColor()(look.fg(` ${key} `));
}

export interface KeyHint {
	key: string;
	does: string;
}

/** The key hints line: the key on a chip, what it does in muted words, three spaces between, at most five. */
export function keyHintsLine(hints: readonly KeyHint[], width: number): string {
	const parts: string[] = [];
	let used = 0;
	for (const hint of hints.slice(0, 5)) {
		const part = `${chip(hint.key)} ${look.muted(hint.does)}`;
		const size = visibleWidth(part) + (parts.length > 0 ? 3 : 0);
		if (used + size > width) break;
		parts.push(part);
		used += size;
	}
	return parts.join("   ");
}

/** "◉ relay   notes · main" on the left and a quiet fact on the right, in one line. */
export function headerLine(
	spec: { project?: string; branch?: string; right?: string; rightTone?: "muted" | "amber" },
	width: number,
): string {
	const left = [
		look.green(`${GLYPH.relay} relay`),
		spec.project ? `   ${look.bold(look.fg(spec.project))}` : "",
		spec.project && spec.branch && width >= NARROW ? look.muted(` · ${spec.branch}`) : "",
	].join("");
	if (!spec.right || width < NARROW) return truncateToWidth(left, width, "");
	const right = spec.rightTone === "amber" ? look.amber(spec.right) : look.muted(spec.right);
	return spread(left, right, width);
}

/** Left words and right facts on one line, the facts against the last column; the facts go first when it is tight. */
export function spread(left: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right);
	if (rightWidth === 0) return truncateToWidth(left, width, "");
	const room = width - rightWidth - 2;
	if (room < 12 || width < NARROW) return truncateToWidth(left, width, "");
	const fitted = truncateToWidth(left, room, look.muted(GLYPH.more));
	return `${fitted}${" ".repeat(Math.max(2, width - visibleWidth(fitted) - rightWidth))}${right}`;
}

/** A section's label: a word in muted. */
export function label(text: string): string {
	return look.muted(text);
}

/** A rule with a title: `─ Add notes search ──────`, the rule in dim and the title in muted. */
export function titledRule(title: string, width: number): string {
	const head = `${look.dim(GLYPH.rule)} ${look.muted(title)} `;
	return head + look.dim(GLYPH.rule.repeat(Math.max(0, width - visibleWidth(head))));
}

/** Words wrapped to the width, each line indented by `indent` columns. */
export function wrap(text: string, width: number, indent = 0): string[] {
	const inner = Math.max(10, width - indent);
	return wrapTextWithAnsi(text, inner).map((line) => " ".repeat(indent) + line);
}

/** One row of a list: the glyph column, the text at column 4, facts at the right; on the selection bar when chosen. */
export function row(
	spec: {
		glyph?: string;
		text: string;
		right?: string;
		selected?: boolean;
		/** Words a selected row says in muted would fall below 4.5:1 on the bar, so they are drawn plain there. */
		plain?: { text: string; right?: string };
	},
	width: number,
): string {
	const selected = spec.selected === true;
	const mark = selected ? look.green(GLYPH.selected) : " ";
	const text = selected && spec.plain ? spec.plain.text : spec.text;
	const right = selected && spec.plain ? (spec.plain.right ?? spec.right) : spec.right;
	// ` ▸ ` holds the selection, then the state glyph and two spaces, then the words.
	const line = spread(` ${mark} ${spec.glyph ? `${spec.glyph}  ` : ""}${text}`, right ?? "", width - 1);
	if (!selected) return line;
	const padded = line + " ".repeat(Math.max(0, width - visibleWidth(line)));
	return theme.getSelectionBackgroundColor()(padded);
}

/** A name padded to a column, so a list's details line up: `GitHub      if you have a GitHub account`. */
export function column(name: string, size: number): string {
	const width = visibleWidth(name);
	return width >= size ? `${name} ` : name + " ".repeat(size - width);
}

/** The prompt box: the one rounded box, in dim; the mark in green; the field's own line inside. */
export function promptBox(fieldLine: string, width: number, mark: "work" | "chat" = "work"): string[] {
	const inner = Math.max(4, width - 2);
	const sign = mark === "work" ? look.green(GLYPH.prompt) : theme.fg("prompt", GLYPH.prompt);
	const content = ` ${sign} ${fieldLine}`;
	const fitted = truncateToWidth(content, inner, "");
	const pad = " ".repeat(Math.max(0, inner - visibleWidth(fitted)));
	return [
		look.dim(`╭${"─".repeat(inner)}╮`),
		`${look.dim("│")}${fitted}${pad}${look.dim("│")}`,
		look.dim(`╰${"─".repeat(inner)}╯`),
	];
}

/** A line from Relay itself: information in muted; something that needs the person behind ● in amber. */
export function notice(text: string, kind: "info" | "attention" | "failed" | "done" = "info"): string {
	switch (kind) {
		case "attention":
			return `${look.amber(GLYPH.waits)} ${look.fg(text)}`;
		case "failed":
			return `${look.red(GLYPH.failed)} ${look.fg(text)}`;
		case "done":
			return `${look.green(GLYPH.done)} ${look.fg(text)}`;
		default:
			return look.muted(text);
	}
}

/** The status line: a state glyph, counts joined by ` · `, and `? keys` at the right edge. */
export function statusLine(spec: { glyph?: string; counts?: readonly string[] }, width: number): string {
	const counts = (spec.counts ?? []).filter((count) => count !== "");
	const left = counts.length > 0 ? `${spec.glyph ?? " "} ${look.muted(counts.join(" · "))}` : "";
	return spread(left, look.muted("? keys"), width) || look.muted("? keys");
}

/** Commands in backticks in the code face, the backticks taken off: "Tests run with npm run test". */
export function withCodeFace(text: string): string {
	return text.replace(/`([^`]+)`/gu, (_whole, command: string) => look.code(command));
}

/** "9:42 pm", "yesterday 8:12 am", "Saturday 8:12 am", "21 Oct, 8:12 am": a time as the guide says it. */
export function sayWhen(at: number, now: number = Date.now()): string {
	const date = new Date(at);
	const hours = date.getHours();
	const time = `${hours % 12 === 0 ? 12 : hours % 12}:${String(date.getMinutes()).padStart(2, "0")} ${hours < 12 ? "am" : "pm"}`;
	const today = new Date(now);
	const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
	const daysAgo = Math.round((day(today) - day(date)) / 86_400_000);
	if (daysAgo === 0) return time;
	if (daysAgo === 1) return `yesterday ${time}`;
	if (daysAgo > 1 && daysAgo < 7) return `${date.toLocaleDateString("en-GB", { weekday: "long" })} ${time}`;
	return `${date.getDate()} ${date.toLocaleDateString("en-GB", { month: "short" })}, ${time}`;
}

/** "6 min", "45 s", "1 h 20 min": a duration as the guide says it. */
export function sayDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "$0.07", "$12": money as the guide says it. */
export function sayDollars(usd: number): string {
	if (usd > 0 && usd < 0.01) return "<$0.01";
	return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}
