/**
 * THE TOP OF THE CHAT (C01, T03, T23; wave 2 C-a, 30 Oct 2026).
 *
 * Most days the top is one quiet line at the left edge, under one blank row (T03, T04):
 *
 *     relay 0.7 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~/code/scriptonia · main
 *
 * Narrow, the plan names go first (T23: "relay 0.7 · claude ✓ · codex ✓ · ~/code/scriptonia · main"), then the folder
 * is shortened in the middle; nothing wraps.
 *
 * On the first run, and on the first start after an update, C01's banner shows instead; the Home block draws it, since
 * its right half is Home's Needs you and Running (`welcomeLines` in `home-render.ts`). Which it is comes from
 * `welcomeKind`, with the last version the banner was shown for kept in the settings.
 *
 * The agents are what the onboarding step found (`OnboardingAgentsPorts.detect`): read once, after the chat opens, so
 * the line starts without them and fills in.
 */

import { homedir } from "node:os";
import { truncateToWidth, visibleWidth } from "@relay/tui";
import { theme } from "../theme/theme.js";

export interface HeaderAgent {
	/** "claude", "codex". */
	name: string;
	/** Installed and signed in. */
	ready: boolean;
	/** "Claude Max", "ChatGPT Pro", when known. */
	plan?: string;
}

export interface ChatHeaderData {
	version: string;
	cwd: () => string;
	branch: () => string | undefined;
	/** The agents found on this machine; empty until they are read. */
	agents: () => readonly HeaderAgent[];
	/** One quiet line under the one-line header, when there is something to offer: "↑ continue your last chat". */
	hint?: () => string | undefined;
}

/** Why the banner shows: never seen one, or this version is new since the last one. */
export type WelcomeKind = "first-run" | "updated";

/** The banner shows on the first run and on the first start of a new version only. */
export function welcomeKind(lastShownVersion: string | undefined, version: string): WelcomeKind | undefined {
	if (!lastShownVersion) return "first-run";
	return lastShownVersion === version ? undefined : "updated";
}

/** "0.7" of "0.7.0": the version as the one-line header says it. */
export function shortVersion(version: string): string {
	const [major, minor] = version.split(".");
	return minor === undefined ? version : `${major}.${minor}`;
}

/** "~/code/scriptonia". */
export function homeRelative(path: string, home: string = homedir()): string {
	if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
	return path;
}

/** Cuts a path in the middle: "~/code/…/scriptonia". */
function middleCut(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	if (width <= 1) return text.slice(0, Math.max(0, width));
	const keepEnd = Math.ceil((width - 1) / 2);
	const keepStart = width - 1 - keepEnd;
	return `${text.slice(0, keepStart)}…${text.slice(text.length - keepEnd)}`;
}

function agentWords(agent: HeaderAgent, withPlan: boolean): string {
	const plan = withPlan && agent.ready && agent.plan ? ` ${agent.plan}` : "";
	return `${agent.name} ${agent.ready ? "✓" : "✗"}${plan}`;
}

/**
 * The one line, plain: "relay 0.7 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~/code/scriptonia · main". The plan
 * names go before the folder is cut (T23); the folder is cut in the middle only when it must be.
 */
export function headerText(data: ChatHeaderData, width: number): string {
	const sep = " · ";
	const head = `relay ${shortVersion(data.version)}`;
	const branch = data.branch();
	const tail = branch ? [branch] : [];
	const agents = data.agents();
	const where = homeRelative(data.cwd());
	for (const withPlan of [true, false]) {
		const fixed = [head, ...agents.map((agent) => agentWords(agent, withPlan))];
		const room = width - visibleWidth([...fixed, "", ...tail].join(sep));
		// A line that would fill the last column drops the plan names (T23 at 80 columns).
		if (room > visibleWidth(where) || !withPlan) {
			return truncateToWidth([...fixed, middleCut(where, Math.max(1, room)), ...tail].join(sep), width, "…");
		}
	}
	return "";
}

/** The one line most starts show, in quiet text (T03), after one blank row. */
export class ChatHeaderLine {
	constructor(private readonly data: ChatHeaderData) {}

	render(width: number): string[] {
		const hint = this.data.hint?.();
		return [
			"",
			theme.fg("muted", headerText(this.data, width)),
			...(hint ? [theme.fg("dim", truncateToWidth(hint, width, "…"))] : []),
		];
	}

	invalidate(): void {}
}

/**
 * The first lines of a changelog entry, as "What's new" says them: each bullet's first sentence, without markdown,
 * at most `max` of them.
 */
export function whatsNewLines(entry: string, max = 3): string[] {
	const lines: string[] = [];
	for (const raw of entry.split("\n")) {
		const bullet = /^\s*[-*]\s+(.*)$/u.exec(raw)?.[1];
		if (!bullet) continue;
		const plain = bullet.replace(/`([^`]*)`/gu, "$1").replace(/\*\*([^*]*)\*\*/gu, "$1");
		const first = /^(.+?[.:;])(\s|$)/u.exec(plain)?.[1] ?? plain;
		lines.push(first.replace(/[.:;]$/u, ""));
		if (lines.length >= max) break;
	}
	return lines;
}

/** C01's last line of What's new, the canvas's own words: how to leave a task running. */
export const DETACH_TIP = "^D detaches from a task; Relay keeps every agent running (leave the laptop plugged in)";

/**
 * C01's "What's new in 0.7" after an update (canvas round 2, 31 Oct 2026): two lines from this version's changelog
 * entry, then the ^D tip, as drawn. Only the tip when the entry is missing.
 */
export function updateNews(entry: string | undefined): string[] {
	return [...(entry ? whatsNewLines(entry, 2) : []), DETACH_TIP];
}
