/**
 * PARTS THE REPO SCREENS SHARE (T01, T02, P0; 30 Oct 2026, "match the canvas exactly").
 *
 * Three screens come before the chat, or instead of it, when the folder is not ready to work in: `relay` outside a
 * repository (T01, not-a-repo.ts), `relay` in a repository this machine has not set up yet (T02, repo-first-run.ts),
 * and `relay init` (P0, cli/init-screen.ts). They share:
 *
 * - the agents as first run's Connect agents step finds them (`OnboardingAgentsPorts.detect`): installed, signed in,
 *   the plan's name;
 * - the plan meter's words on the right of the bottom row, "claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%" (D-107);
 * - a bottom row of a left part and a right part, the right one ending at the last column, under a rule (T01, T02);
 * - the rules and budget lines first run writes to .relay/config.toml (onboarding-prefs.ts), as each screen words them.
 *
 * Everything here is a pure function of its inputs, so each screen is tested without a terminal.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@relay/tui";
import { APP_NAME } from "../../../config.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "../../../core/plan-usage/budget.js";
import type { AgentName, AgentStatus, PlanUsage } from "../onboarding-agents.js";
import { theme } from "../theme/theme.js";

/** The canvas's colours, by role: dim is the theme's muted, faint the theme's dim, white the text in bold. */
export const ink = {
	text: (text: string) => theme.fg("text", text),
	white: (text: string) => theme.bold(theme.fg("text", text)),
	dim: (text: string) => theme.fg("muted", text),
	faint: (text: string) => theme.fg("dim", text),
	green: (text: string) => theme.fg("success", text),
	red: (text: string) => theme.fg("error", text),
	amber: (text: string) => theme.fg("warning", text),
	inverse: (text: string) => theme.inverse(text),
	selected: (text: string) => theme.bg("selectedBg", text),
};

/** "0.7" of "0.7.0", as the screens' header says the version. */
export function majorMinor(version: string): string {
	const [major, minor] = version.split(".");
	return minor === undefined ? version : `${major}.${minor}`;
}

/** One agent as a screen shows it: its detected status and, once its quick check answered, its model. */
export interface ScreenAgent {
	name: AgentName | string;
	/** Installed, as detection found it. */
	installed: boolean;
	signedIn: boolean;
	/** "Claude Max", "ChatGPT Pro". */
	plan?: string;
	/** "opus-5.5", from the quick check. */
	model?: string;
	/** A CLI the person declared (meta.harnesses), not one of Relay's two. */
	declared?: boolean;
}

/** An agent's detected status as a screen agent. */
export function screenAgent(status: AgentStatus, model?: string): ScreenAgent {
	return {
		name: status.name,
		installed: status.installed,
		signedIn: status.signedIn && status.notAccount !== true,
		...(status.plan ? { plan: status.plan } : {}),
		...(model ? { model } : {}),
	};
}

/** What claude and codex are called as programs the person installed (P0, T02). */
const INSTALLED_AS: Record<string, string> = { claude: "Claude Code", codex: "Codex CLI" };

/** "your installed Claude Code · signed in · Claude Max" (P0, T02). */
export function agentDescription(agent: ScreenAgent): string {
	if (!agent.installed) return `not installed · ${APP_NAME} agents add ${agent.name}`;
	const program = INSTALLED_AS[agent.name] ?? agent.name;
	const signed = agent.signedIn ? `signed in${agent.plan ? ` · ${agent.plan}` : ""}` : "not signed in";
	return `your installed ${program} · ${signed}`;
}

/** The plan meter for one agent: "claude 5h 34% · wk 52%"; undefined when the meter knows nothing of it. */
export function meterWords(usage: PlanUsage | undefined): string | undefined {
	if (!usage) return undefined;
	const parts = [
		usage.fiveHourPct === undefined ? undefined : `5h ${Math.round(usage.fiveHourPct)}%`,
		usage.weekPct === undefined ? undefined : `wk ${Math.round(usage.weekPct)}%`,
	].filter((part) => part !== undefined);
	return parts.length === 0 ? undefined : `${usage.provider} ${parts.join(" · ")}`;
}

/** "claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%", or "" when no plan says anything. */
export function meterLine(usages: ReadonlyArray<PlanUsage | undefined>): string {
	return usages
		.map(meterWords)
		.filter((words) => words !== undefined)
		.join("  │  ");
}

/**
 * A row of a left part and a right part, the right one ending at the last column. Too narrow for both, the right
 * part's own parts go from the front (the plan meter before the key hint), then it goes.
 */
export function splitRow(left: string, rightParts: ReadonlyArray<string>, width: number): string {
	const leftWidth = visibleWidth(left);
	for (let first = 0; first < rightParts.length; first++) {
		const right = rightParts
			.slice(first)
			.filter((part) => part !== "")
			.join("    ");
		if (right === "") break;
		const gap = width - leftWidth - visibleWidth(right);
		if (gap >= 2) return `${left}${" ".repeat(gap)}${right}`;
	}
	return truncateToWidth(left, width, "…");
}

/** The rule above the bottom row (T01, T02). */
export function ruleRow(width: number): string {
	return ink.faint("─".repeat(Math.max(0, width)));
}

/**
 * Lines of `text` in `width`, each line after the first `indent` spaces in, so a label column stays clear. `paint`
 * styles each line's words.
 */
export function hanging(text: string, width: number, indent: number, paint: (text: string) => string): string[] {
	if (visibleWidth(text) <= width) return [paint(text)];
	const lines: string[] = [];
	let current = "";
	let room = Math.max(10, width);
	for (const word of text.split(" ")) {
		const next = current === "" ? word : `${current} ${word}`;
		if (current !== "" && visibleWidth(next) > room) {
			lines.push(current);
			current = word;
			room = Math.max(10, width - indent);
		} else current = next;
	}
	if (current !== "") lines.push(current);
	return lines.flatMap((line, index) => {
		const pieces = visibleWidth(line) > room ? wrapTextWithAnsi(line, room) : [line];
		return pieces.map((piece, at) =>
			index === 0 && at === 0 ? paint(piece) : `${" ".repeat(indent)}${paint(piece)}`,
		);
	});
}

/** "a task may use up to 25% of a 5-hour window, then it pauses", with the number in white. */
export function budgetLines(): { share: string; reserve: string; never: string } {
	return {
		share: `${ink.text("a task may use up to")} ${ink.white(`${PLAN_TASK_SHARE_PCT}%`)} ${ink.text("of a 5-hour window, then it pauses")}`,
		reserve: `${ink.text("keep")} ${ink.white(`${PLAN_WEEK_RESERVE_PCT}%`)} ${ink.text("of each weekly limit for your own work")}`,
		never: ink.dim("never buy extra usage or fall back to a weaker model without asking"),
	};
}

/** Fills `lines` with blank rows so the last of `foot` lands on the last of `rows` rows (a bottom row, as drawn). */
export function anchorFoot(lines: readonly string[], foot: readonly string[], rows: number): string[] {
	const room = rows - lines.length - foot.length;
	return [...lines, ...Array(Math.max(1, room)).fill(""), ...foot];
}

/**
 * A row wider than the screen, wrapped under its own text: its first `indent` columns (a label, or the indent of the
 * label column) stay, and the rest goes on under them. Never cut with "…".
 */
export function rewrap(line: string, width: number, indent: number): string[] {
	if (visibleWidth(line) <= width) return [line];
	const [prefix, rest] = splitAtColumn(line, indent);
	const body = rest.replace(/^((?:\x1b\[[0-9;]*m)*)\s+/u, "$1");
	const lines = wrapTextWithAnsi(body, Math.max(10, width - indent));
	return lines.map((each, index) => `${index === 0 ? prefix : " ".repeat(indent)}${each.replace(/^\s+/u, "")}`);
}

/** `line` cut at `column` into what is left of it and what is right of it, each keeping its escapes. */
export function splitAtColumn(line: string, column: number): [string, string] {
	let width = 0;
	let index = 0;
	while (index < line.length && width < column) {
		const sequence = /^\x1b\[[0-9;:?]*[A-Za-z]/u.exec(line.slice(index));
		if (sequence) {
			index += sequence[0].length;
			continue;
		}
		const char = String.fromCodePoint(line.codePointAt(index) as number);
		width += visibleWidth(char);
		index += char.length;
	}
	return [line.slice(0, index), line.slice(index)];
}
