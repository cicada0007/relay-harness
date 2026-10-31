/**
 * HOW A RESULT CARD IS DRAWN (match the canvas, 30 Oct 2026). The shapes every task card in the chat shares, exactly as
 * the canvas draws them:
 *
 *   - **The box** (Chat UI · full, C06–C10): a rounded frame whose top edge carries the card's title,
 *
 *         ╭─✓ Proven L1 of 3 by codex · L2 when your CI passes · 9m 04s ──────────────╮
 *         │ How           Relay ran pnpm test · lint · typecheck on commit a4c9e12 …   │
 *         │ ─────────────────────────────────────────────────────────────────────────── │
 *         ╰────────────────────────────────────────────────────────────────────────────╯
 *
 *     in the card's colour (amber asks, green proven, red stopped, the rule colour for the rest).
 *   - **The flat card** (Terminal wireframes, T12–T22, and Painkillers only, P4–P5): rows at the left edge, labels in a
 *     quiet column, and a question as one row of keys between two rules ("? Add WebKit and retry now?   Y yes …   n no").
 *
 * The Chat UI page draws its cards on a 140-column terminal and the wireframes on 137 (T00: "137 × 40 cells"), so a
 * card is boxed from `BOXED_MIN_COLUMNS` up and flat below it, where the flat rows also fold down to 80 × 24 (T00 rule 7).
 */

import { truncateToWidth, visibleWidth } from "@relay/tui";
import type { PlanProvider, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";

/** From this many columns up a card is drawn in its box (Chat UI · full is drawn at 140 × 44); below it, flat. */
export const BOXED_MIN_COLUMNS = 140;

/**
 * Added 31 Oct 2026 (canvas round 2b): Painkillers only draws its flat cards at 139 columns with the choices in a box
 * under them (P4, P5: "❯ 1. …" in the accent frame, "enter choose · esc decide later" on the status line), where the
 * wireframes, at 137, put the question in the prompt's place as one row of keys (T13, T15). From this width up, a flat
 * card asks in a box.
 */
export const CHOICE_BOX_MIN_COLUMNS = 139;

export function boxed(width: number): boolean {
	return width >= BOXED_MIN_COLUMNS;
}

/**
 * The colour a card's frame takes: amber when it asks, green proven, red stopped, the rule colour otherwise, and the
 * accent for Painkillers only's choice box (P4, P5).
 */
export type FrameTone = "ask" | "proven" | "stopped" | "rule" | "accent";

const TONE: Readonly<Record<FrameTone, Parameters<typeof theme.fg>[0]>> = {
	ask: "warning",
	proven: "success",
	stopped: "error",
	rule: "dim",
	accent: "accent",
};

export function toneColour(tone: FrameTone, text: string): string {
	return theme.fg(TONE[tone], text);
}

/** A row inside a box that is a rule across it, in the rule colour. */
export const BOX_RULE = "\u0000rule";

function padTo(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/**
 * The box around `rows`, `width` columns wide: the title in the top edge (or a plain edge without one), each row
 * between "│ " and " │", `BOX_RULE` rows as a rule across. Rows too long for the box end in "…"; nothing wraps.
 */
export function box(width: number, tone: FrameTone, title: string | undefined, rows: readonly string[]): string[] {
	const inner = Math.max(1, width - 4);
	const edge = (text: string) => toneColour(tone, text);
	const room = Math.max(0, width - 3);
	const head = title ? cut(title, room) : "";
	const top = title
		? `${edge("╭─")}${head}${edge(`${"─".repeat(Math.max(0, room - visibleWidth(head)))}╮`)}`
		: edge(`╭${"─".repeat(Math.max(0, width - 2))}╮`);
	const lines = [top];
	for (const row of rows) {
		const body = row === BOX_RULE ? theme.fg("dim", "─".repeat(inner)) : padTo(row, inner);
		lines.push(`${edge("│")} ${body} ${edge("│")}`);
	}
	lines.push(edge(`╰${"─".repeat(Math.max(0, width - 2))}╯`));
	return lines;
}

/** A quiet label padded to its column, then the value: "How           Relay ran …". */
export function labelled(
	label: string,
	column: number,
	value: string,
	labelColour: "muted" | "warning" = "muted",
): string {
	return `${theme.fg(labelColour, pad(label, column))}${value}`;
}

export function pad(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

/** Cuts coloured text to `width` cells with "…" when it was longer. */
export function cut(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

/** An agent's name as the Chat UI draws it in a row: bold, in its own colour (codex blue, claude amber). */
export function agentChip(name: string): string {
	const colour = name === "claude" ? "warning" : name === "codex" ? "mdLink" : "text";
	return theme.bold(theme.fg(colour, name));
}

/** A rule across the flat layout's full width, in the rule colour (T00: "Rules are a row of ─"). */
export function rule(width: number): string {
	return theme.fg("dim", "─".repeat(Math.max(0, width)));
}

/** "Claude", "codex": how a share of a plan names its agent in usage words (C07, C10, T12). */
export function usageName(name: string, capital = false): string {
	if (name === "claude") return "Claude";
	return capital ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

/** The plan word of a provider, as the person knows it: "Claude", "ChatGPT" (D-107). */
export function planWord(provider: PlanProvider): string {
	return provider === "claude" ? "Claude" : "ChatGPT";
}

/** "9m 04s", "14m", "1m 02s", "31s": how long something took, minutes with seconds unless they are 0. */
export function took(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = seconds % 60;
	if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
	return rest === 0 ? `${minutes}m` : `${minutes}m ${String(rest).padStart(2, "0")}s`;
}

/** How long the task has run, from its first agent to its end (or now). */
export function taskTook(view: TaskView, now: number): string | undefined {
	const { startedAt, finishedAt } = view.times;
	if (startedAt === undefined) return undefined;
	return took((finishedAt ?? now) - startedAt);
}

/** "+74 −2", green and red. */
export function plusMinus(added: number, removed: number): string {
	const minus = removed > 0 ? ` ${theme.fg("error", `−${removed}`)}` : "";
	return `${theme.fg("success", `+${added}`)}${minus}`;
}

/** "R1–R4", "R1–R2", "R1": the range of a task's requirements. */
export function requirementRange(view: TaskView): string | undefined {
	const ids = view.requirements.map((requirement) => requirement.id);
	if (ids.length === 0) return undefined;
	return ids.length === 1 ? ids[0] : `${ids[0]}–${ids[ids.length - 1]}`;
}

/** "4 files" or "1 file". */
export function files(count: number): string {
	return `${count} ${count === 1 ? "file" : "files"}`;
}
