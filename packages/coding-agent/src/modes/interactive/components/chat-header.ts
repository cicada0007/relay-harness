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
import { BATON_REST, brand, capsuleRows } from "../onboarding-canvas.js";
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

/* ── the banner (12 Nov 2026, "make it tasteful") ─────────────────────── */

/** The banner needs this much room; a smaller terminal keeps the one line. */
export const BANNER_MIN_COLUMNS = 64;
export const BANNER_MIN_ROWS = 30;
/** The baton's slide when Relay opens: from the capsule's left wall to its rest, one step every 45 ms. */
export const BATON_STEP_MS = 45;
const BATON_START = 2;

export function bannerFits(width: number, rows: number): boolean {
	return width >= BANNER_MIN_COLUMNS && rows >= BANNER_MIN_ROWS;
}

/** "Good morning", "Good afternoon", "Good evening", by the clock on this machine. */
export function greeting(now: Date): string {
	const hour = now.getHours();
	if (hour >= 5 && hour < 12) return "Good morning";
	if (hour >= 12 && hour < 17) return "Good afternoon";
	return "Good evening";
}

/**
 * "Good morning, Sathwik.", or "Good morning." with no name: the first name only, never a handle or "@" (the TUI craft
 * spec §2.7 and §3.4, decision 28).
 */
export function greetingLine(now: Date, first: string | null | undefined): string {
	return first ? `${greeting(now)}, ${first}.` : `${greeting(now)}.`;
}

export interface BannerView {
	now: Date;
	/** The person's first name ("Sathwik"), when the machine is signed in with one: said with no "@" (decision 28). */
	account?: string | null | undefined;
	/** The baton's column inside the capsule; at rest when left out. */
	baton?: number;
}

/**
 * The top of the chat on a terminal with room: the capsule with its baton on the left, and beside it Relay and its
 * version, a greeting by name, the agents and where Relay is. Five rows, the same on every start.
 *
 *        ▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄      Relay 0.6.131
 *      ▄▀                   ▀▄    Good evening, Sathwik.
 *      █      · · →          █
 *      ▀▄        ▄▄▄        ▄▀    claude ✓ Claude Max   codex ✓ ChatGPT Pro
 *        ▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀      ~/code/scriptonia · main
 */
export function bannerLines(data: ChatHeaderData, width: number, view: BannerView): string[] {
	const logo = capsuleRows(view.baton ?? BATON_REST);
	const gutter = "";
	const gap = "    ";
	const room = Math.max(8, width - gutter.length - 25 - gap.length - 1);
	const agents = data.agents();
	const agentLine = (withPlan: boolean) =>
		agents
			.map((agent) => {
				const mark = agent.ready ? theme.fg("success", "✓") : theme.fg("warning", "✗");
				const plan = withPlan && agent.ready && agent.plan ? ` ${theme.fg("muted", agent.plan)}` : "";
				return `${theme.fg("text", agent.name)} ${mark}${plan}`;
			})
			.join("   ");
	const agentsRow = visibleWidth(agentLine(true)) <= room ? agentLine(true) : agentLine(false);
	const branch = data.branch();
	const tail = branch ? ` · ${branch}` : "";
	const where = `${middleCut(homeRelative(data.cwd()), Math.max(1, room - visibleWidth(tail)))}${tail}`;
	const right = [
		`${brand.title("Relay")} ${theme.fg("muted", data.version)}`,
		theme.fg("text", greetingLine(view.now, view.account)),
		"",
		agentsRow,
		theme.fg("muted", where),
	];
	return logo.map((row, index) => {
		const beside = right[index] ?? "";
		return beside === "" ? `${gutter}${row}`.trimEnd() : `${gutter}${row}${gap}${truncateToWidth(beside, room, "…")}`;
	});
}

export interface ChatBannerOptions {
	rows: () => number;
	now?: () => Date;
	account?: () => string | null | undefined;
	/**
	 * Added 17 Nov 2026 (plan.md item 22): on the first start after an update, "What's new" as three short lines under
	 * the banner (or under the one line on a small terminal), in place of C01's box.
	 */
	news?: { version: string; lines: readonly string[] };
	/** Given, the baton slides in once when Relay opens (full motion only); left out, it is at rest from the start. */
	slide?: { requestRender: () => void };
	/**
	 * Added 20 Nov 2026: true draws nothing at all. A first run that just finished in this terminal keeps its steps as the
	 * top (O09), so the banner waits for the next start.
	 */
	hidden?: () => boolean;
}

/**
 * The top of the chat: the banner where there is room, the one quiet line where there is not (under 64 columns or 30
 * rows, T23), and the hint under either.
 */
export class ChatBanner {
	private baton: number;
	private timer: ReturnType<typeof setInterval> | undefined;
	private started = false;
	private readonly line: ChatHeaderLine;

	constructor(
		private readonly data: ChatHeaderData,
		private readonly options: ChatBannerOptions,
	) {
		this.line = new ChatHeaderLine(data);
		this.baton = options.slide ? BATON_START : BATON_REST;
	}

	/** The slide starts with the first frame that shows the banner, so it is seen, not spent while Relay loads. */
	private startSlide(): void {
		const slide = this.options.slide;
		if (!slide || this.started) return;
		this.started = true;
		this.timer = setInterval(() => {
			this.baton = Math.min(BATON_REST, this.baton + 2);
			if (this.baton >= BATON_REST) this.settle();
			slide.requestRender();
		}, BATON_STEP_MS);
		this.timer.unref?.();
	}

	private settle(): void {
		this.baton = BATON_REST;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	dispose(): void {
		this.settle();
	}

	render(width: number): string[] {
		if (this.options.hidden?.()) return [];
		const news = newsLines(this.options.news, width);
		if (!bannerFits(width, this.options.rows())) return [...this.line.render(width), ...news];
		this.startSlide();
		const hint = this.data.hint?.();
		return [
			"",
			...bannerLines(this.data, width, {
				now: this.options.now?.() ?? new Date(),
				account: this.options.account?.(),
				baton: this.baton,
			}),
			...news,
			...(hint ? ["", theme.fg("dim", truncateToWidth(hint, width, "…"))] : []),
		];
	}

	invalidate(): void {}
}

/**
 * Item 22 (17 Nov 2026): under the banner after an update, a blank row, "What's new in 0.6.133", and at most three short
 * lines of this version's changelog, each cut to the width. Nothing when there is nothing new to say.
 *
 *     What's new in 0.6.133
 *       · Credits for Relay's models show on the status line
 *       · relay topup adds credits from the terminal
 *       · A task on Relay's models stops at its spend limit, its work kept
 */
export function newsLines(news: { version: string; lines: readonly string[] } | undefined, width: number): string[] {
	if (!news || news.lines.length === 0) return [];
	return [
		"",
		truncateToWidth(theme.bold(theme.fg("text", `What's new in ${news.version}`)), width, "…"),
		...news.lines.slice(0, 3).map((line) => truncateToWidth(theme.fg("muted", `  · ${line}`), width, "…")),
	];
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
