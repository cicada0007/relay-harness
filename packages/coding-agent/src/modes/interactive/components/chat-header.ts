/**
 * THE TOP OF THE CHAT (C01, T03, T23; wave 2 C-a, 30 Oct 2026).
 *
 * Most days the top is one line (T03):
 *
 *     relay 0.7 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~/code/scriptonia · main
 *
 * Narrow, the plan names go first (T23: "relay 0.7 · claude ✓ · codex ✓ · ~/code/scriptonia · main"), then the folder
 * is shortened in the middle; nothing wraps.
 *
 * On the first run, and on the first start after an update, a banner shows instead (C01): the version, "Updated to
 * 0.7", each agent with its plan, the per-task share of a plan, and the folder. After the Home block, the update's
 * "What's new" (three lines from the changelog) and one quiet line saying the banner will not show again. Which it is
 * comes from `welcomeKind`, with the last version the banner was shown for kept in the settings.
 *
 * The agents are what the onboarding step found (`OnboardingAgentsPorts.detect`): read once, after the chat opens, so
 * the line starts without them and fills in.
 */

import { homedir } from "node:os";
import { truncateToWidth, visibleWidth } from "@relay/tui";
import { PLAN_TASK_SHARE_PCT } from "../../../core/plan-usage/budget.js";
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
	const mark = agent.ready ? theme.fg("success", "✓") : theme.fg("error", "✗");
	const plan = withPlan && agent.ready && agent.plan ? ` ${theme.fg("muted", agent.plan)}` : "";
	return `${theme.fg("text", agent.name)} ${mark}${plan}`;
}

/** The one line most starts show. */
export class ChatHeaderLine {
	constructor(private readonly data: ChatHeaderData) {}

	render(width: number): string[] {
		const sep = theme.fg("dim", " · ");
		const head = `${theme.bold(theme.fg("text", "relay"))} ${theme.fg("muted", shortVersion(this.data.version))}`;
		const branch = this.data.branch();
		const tail = branch ? [theme.fg("muted", branch)] : [];
		const agents = this.data.agents();
		const where = homeRelative(this.data.cwd());
		const hint = this.data.hint?.();
		const finish = (line: string) => [
			` ${truncateToWidth(line, width - 1, "…")}`,
			...(hint ? [` ${theme.fg("dim", truncateToWidth(hint, width - 1, "…"))}`] : []),
		];
		// The plan names go before the folder is cut (T23); the folder is cut in the middle only when it must be.
		for (const withPlan of [true, false]) {
			const fixed = [head, ...agents.map((agent) => agentWords(agent, withPlan))];
			const room = width - 1 - visibleWidth([...fixed, "", ...tail].join(sep));
			if (room >= visibleWidth(where) || !withPlan) {
				return finish([...fixed, theme.fg("muted", middleCut(where, Math.max(1, room))), ...tail].join(sep));
			}
		}
		return [];
	}

	invalidate(): void {}
}

/** C01's banner, for the first run or the first start after an update. */
export class WelcomeBanner {
	constructor(
		private readonly data: ChatHeaderData,
		private readonly kind: WelcomeKind,
	) {}

	render(width: number): string[] {
		const cell = (text: string) => ` ${truncateToWidth(text, width - 1, "…")}`;
		const lines = ["", cell(theme.bold(theme.fg("text", `Relay v${this.data.version}`)))];
		if (this.kind === "updated") {
			lines.push("", cell(theme.fg("text", `Updated to ${shortVersion(this.data.version)}`)));
		}
		const agents = this.data.agents();
		lines.push("");
		for (const agent of agents) lines.push(cell(agentWords(agent, true)));
		if (agents.some((agent) => agent.ready && agent.plan)) {
			lines.push(cell(theme.fg("muted", `up to ${PLAN_TASK_SHARE_PCT}% of a 5-hour window per task`)));
		}
		lines.push(cell(theme.fg("muted", middleCut(homeRelative(this.data.cwd()), width - 1))));
		return lines;
	}

	invalidate(): void {}
}

/** C01's foot of the banner: what is new in this version, and that the banner will not show again. */
export class WhatsNewBlock {
	constructor(
		private readonly data: ChatHeaderData,
		private readonly news: readonly string[],
	) {}

	render(width: number): string[] {
		const cell = (text: string, indent = 1) => `${" ".repeat(indent)}${truncateToWidth(text, width - indent, "…")}`;
		const lines: string[] = [];
		if (this.news.length > 0) {
			lines.push(
				"",
				cell(theme.bold(theme.fg("text", `What's new in ${shortVersion(this.data.version)}`))),
				...this.news.map((line) => cell(theme.fg("text", line))),
			);
		}
		const next = new ChatHeaderLine(this.data).render(width - 2)[0]?.trimStart() ?? "";
		const note = "This banner shows on first run and after an update only. Next time the top is one line:";
		// A sentence breaks where it reads well rather than being cut; rows never wrap.
		const said =
			visibleWidth(note) + 3 <= width
				? [note]
				: ["This banner shows on first run and after an update only.", "Next time the top is one line:"];
		lines.push("", ...said.map((text) => cell(theme.fg("dim", text), 3)), cell(next, 3));
		return lines;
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
