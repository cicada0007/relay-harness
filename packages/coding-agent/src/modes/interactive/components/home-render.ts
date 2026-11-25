/**
 * HOW HOME DRAWS ITS ROWS (the "match the canvas" pass, 30 Oct 2026). Pure functions from `TaskView`s to the lines of
 * the Home block, drawn exactly as the canvas draws them:
 *
 * - **T04, 100 columns and up.** Sections at the left edge, bright: Needs you, Running, Waiting, Queued, Since
 *   yesterday, then one quiet "This week" line. A row is its glyph, the task's label (10 columns), its title (25), then
 *   the state word first and what to know, and from `width − 33` the keys that act on it:
 *
 *       ? #230      Export timezones         needs you · claude asks "UTC or the viewer's timezone?"          ↵ answer
 *                   asked 12m ago · Claude 4% of 5h
 *       ⠼ stream-exports                     working · 6m 03s · 2 agents · Claude 8% · ChatGPT 5% of 5h       w watch   s stop
 *           codex    ⠹ Checking the work…  running pnpm test on a clean copy
 *
 *   The words are the TUI craft spec's §6 (25 Nov 2026): one glyph and word per state at every width (● working,
 *   ✓ done, ? needs you, ✗ stopped, ○ waiting), a result says what was checked ("done · tests pass · ready for your
 *   review"), never a level.
 * - **T23, under 100 columns.** The same glyphs and words, the label and title in narrower columns ("✗ #214  Login
 *   loops on Safari  stopped · 2 checks fail", "✓ PR #231 …  done · tests pass · ready for your review"), a running task
 *   in the same order as the wide row, and the finished week folds into "… 4 more done this week · /status shows all".
 *   Nothing wraps.
 * - **T03, nothing going on.** "What should we work on?" (25 Nov 2026), then "From this repo": up to three things Relay
 *   found here (a TODO, an issue, …), numbered, and "1–3 start one   or describe a task below".
 * - **C01, the welcome banner.** A rounded box titled "Relay v0.7.0": on the left, centred, "Updated to 0.7", each agent
 *   with its plan, the rule a task pauses by and the folder; on the right, Needs you, Running and What's new, set apart
 *   by quiet rules. Under the box, a quiet line says it shows once after an install or an update.
 *
 * Colour follows T00: the canvas's quiet grey is the theme's `muted`, its faint lines `dim`, bright is bold text,
 * inverse means "needs you" and nothing else, green only ever comes from Relay's own checks. Colour is on the glyph only.
 *
 * Words come from the canvas; data words (names, numbers, sentences the engine wrote) from the `TaskView`s.
 */

import { runningGlyph, STALLED_GLYPH, truncateToWidth, visibleWidth } from "@relay/tui";
import { durationWords } from "../../../cli/task-words.js";
import {
	planName,
	planShareShortWords,
	planSharesShortWords,
	planTaskRuleShortWords,
	windowShareShortWords,
} from "../../../core/plan-usage/words.js";
import type { FinishedTask } from "../../../core/tasks/finished.js";
import type { ArmView, PlanProvider, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { type HeaderAgent, homeRelative, shortVersion } from "./chat-header.js";
import { CHECKING_WORK, checkedWords, endingWords, STATE_WORDS } from "./loop-words.js";

/** At this width and above, rows carry their keys and running agents' own rows (T04); below, T23's narrow rows. */
export const HOME_WIDE = 100;
/** The keys start this far from the right edge (T04: column 104 of 137). */
const KEYS_FROM_RIGHT = 33;
const LABEL_COLUMN = 10;
const TITLE_COLUMN = 25;
const NARROW_TITLE_COLUMN = 20;
const ARM_NAME_COLUMN = 9;

// ── colour (T00) ──

const paint = {
	text: (text: string) => theme.fg("text", text),
	bright: (text: string) => theme.bold(theme.fg("text", text)),
	quiet: (text: string) => theme.fg("muted", text),
	faint: (text: string) => theme.fg("dim", text),
	proven: (text: string) => theme.fg("success", text),
	stopped: (text: string) => theme.fg("error", text),
	attention: (text: string) => theme.fg("warning", text),
	you: (text: string) => theme.inverse(text),
	accent: (text: string) => theme.fg("accent", text),
};

function cutTo(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

/** "stream-exports" of "Stream exports": how a title becomes a task's name. */
export function slugOf(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
}

/** "Claude", "Codex": a provider as a share of its plan reads ("4% of Claude", "Codex 8%"). */
export function providerWord(provider: PlanProvider | string): string {
	return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** "1m30s", "2m24s": how long an agent has said nothing (M02, T04), the timer that keeps counting. */
export function silenceWords(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** "12m", "2h", "3d": how long ago, in the fewest words. */
export function agoWords(ms: number): string {
	const minutes = Math.max(0, Math.floor(ms / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

function clockOf(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The label a row names a task by: "PR #231" once proven with a pull request, else "#230" or the task's name. */
export function rowLabel(view: TaskView): string {
	return view.pullRequest && view.state === "proven" ? `PR #${view.pullRequest.number}` : view.name;
}

/** True when the label is the task's own name made from its title, so the row says it once. */
function saysOnce(view: TaskView): boolean {
	return rowLabel(view) === view.name && slugOf(view.title) === view.name;
}

/** The arm whose attempt is handed over (C08 "picked"), else the one the proof names, else the first. */
function pickedArm(view: TaskView): ArmView | undefined {
	return (
		view.arms.find((arm) => arm.ended?.picked) ?? view.arms.find((arm) => arm.name === view.proof?.by) ?? view.arms[0]
	);
}

/** "Claude 8% · ChatGPT 5% of 5h" (§6's short form, at every width); "" when no share is known. */
function shares(arms: readonly ArmView[]): string {
	// By provider, so the same task always says them in the same order: claude, then codex.
	return planSharesShortWords(
		[...arms]
			.sort((left, right) => (left.plan?.provider ?? left.name).localeCompare(right.plan?.provider ?? right.name))
			.filter((arm) => arm.usage5hPct !== undefined)
			.map((arm) => [arm.plan?.provider ?? arm.name, arm.usage5hPct ?? 0] as const),
	);
}

/**
 * One wording for a running task at every width (§6): "working · 6m 10s · 2 agents · Claude 8% · ChatGPT 5% of 5h". The
 * row already names the task, so the words never repeat it.
 */
function workingWords(view: TaskView, now: number): string {
	const share = shares(view.arms);
	return [
		STATE_WORDS.working.word,
		runFor(view, now),
		...(view.arms.length > 1 ? [agentsWords(view.arms.length)] : []),
		...(share ? [share] : []),
	].join(" · ");
}

/** "done · tests pass · ready for your review" (§6), with "your CI passed" once it has. */
function doneDetail(view: TaskView): string {
	return [STATE_WORDS.done.word, ...checkedWords(view), "ready for your review"].join(" · ");
}

function agentsWords(count: number): string {
	return `${count} ${count === 1 ? "agent" : "agents"}`;
}

/** What to know about a task's run time: from its first agent, else from when it was added. */
function runFor(view: TaskView, now: number): string {
	return durationWords(now - (view.times.startedAt ?? view.times.createdAt));
}

/** The keys a row offers, as hints say them (T04): the first one or two, key then verb. */
export function rowHints(view: TaskView): Array<[key: string, verb: string]> {
	switch (view.state) {
		case "needs-answer":
			return [["↵", "answer"]];
		case "stopped":
			return [["↵", "see why"]];
		case "proven":
			return view.pullRequest
				? [
						["o", "open"],
						["d", "diff"],
					]
				: [["d", "diff"]];
		case "running":
			return [
				["w", "watch"],
				["s", "stop"],
			];
		default:
			return [];
	}
}

/** What drives a moving cell: the shared clock's tick, and whether the block is still live. */
export interface Motion {
	tick: number;
	live: boolean;
}

function spinner(motion: Motion, offset: number): string {
	return motion.live ? runningGlyph(motion.tick, { offset }) : "●";
}

/** The one moving cell, in its colour: the frame as `paint` says, the static ● quiet (T00: "● running (static)"). */
function spinnerIn(motion: Motion, offset: number, paintFrame: (text: string) => string): string {
	const glyph = spinner(motion, offset);
	return glyph === "●" ? paint.quiet(glyph) : paintFrame(glyph);
}

// ── T04: the wide row ──

/** The state word first, then what to know, coloured as T04 draws it. */
function wideDetail(view: TaskView, now: number, queuedAfter: string | undefined): string {
	switch (view.state) {
		case "needs-answer": {
			const asking = view.question?.arm;
			const said = view.question ? ` · ${asking ? `${asking} asks ` : ""}"${view.question.text}"` : "";
			return `${paint.bright(STATE_WORDS.needsYou.word)}${paint.text(said)}`;
		}
		case "stopped":
			return paint.text(`${STATE_WORDS.stopped.word}${view.stop?.cause ? ` · ${view.stop.cause}` : ""}`);
		case "proven": {
			const change = view.proof?.scope ?? pickedArm(view)?.change;
			const size = change ? ` · +${change.added} −${change.removed}` : "";
			return `${paint.text(doneDetail(view))}${paint.quiet(size)}`;
		}
		case "running":
			return paint.text(workingWords(view, now));
		case "waiting": {
			const provider = view.waitingFor ?? view.arms.find((arm) => arm.plan)?.plan?.provider;
			const resets =
				view.resumesAt === undefined
					? ""
					: ` · ${provider ? planName(provider) : "the plan"} resets ${clockOf(view.resumesAt)}`;
			return paint.text(`${STATE_WORDS.waiting.word}${resets} · work saved`);
		}
		case "queued": {
			const from = view.name.startsWith("#") ? " · from GitHub" : "";
			const after = queuedAfter ? ` · starts after ${queuedAfter}` : "";
			return paint.text(`queued${from}${after}`);
		}
	}
	return paint.text(view.state);
}

/** The glyph a wide row starts with (T00, T04). */
function wideGlyph(view: TaskView, motion: Motion, offset: number): string {
	switch (view.state) {
		case "needs-answer":
			return paint.you(STATE_WORDS.needsYou.glyph);
		case "stopped":
			return paint.stopped(STATE_WORDS.stopped.glyph);
		case "proven":
			return paint.proven(STATE_WORDS.done.glyph);
		case "waiting":
		case "queued":
			return paint.quiet(STATE_WORDS.waiting.glyph);
		case "running":
			return spinnerIn(motion, offset, paint.text);
	}
	return "·";
}

/** "codex    ⠹ Checking the work…  running pnpm test on a clean copy" (T04, in §6's words). */
function armLine(view: TaskView, arm: ArmView, now: number, motion: Motion, offset: number): string {
	const name = paint.text(padTo(cutTo(arm.name, ARM_NAME_COLUMN - 1), ARM_NAME_COLUMN));
	const step = arm.step ? `${arm.step.index}/${arm.step.of} · ${arm.step.text}` : "";
	let head: string;
	let detail = step;
	if (arm.ended) {
		head = arm.ended.proven
			? paint.proven("✓ tests pass")
			: paint.quiet(`${STATE_WORDS.stopped.glyph} ${endingWords(arm.ended.ending, view.proof?.by)}`);
		detail = arm.ended.why ?? "";
	} else if (arm.phase === "stalled") {
		head = paint.attention(`${STALLED_GLYPH} no output for ${silenceWords(now - view.times.updatedAt)}`);
	} else if (arm.phase === "said-done" || arm.phase === "verifying") {
		// One wording for the whole phase (§6): from "said done" until Relay's checks end.
		head = `${spinnerIn(motion, offset, paint.text)}${paint.text(` ${CHECKING_WORK}`)}`;
		const running = arm.checks?.find((check) => check.passed === null);
		detail = running ? `running ${running.name} on a clean copy` : "";
	} else {
		head = `${spinnerIn(motion, offset, paint.text)}${paint.text(" Working")}`;
	}
	return `      ${name}${head}${detail ? `  ${paint.quiet(detail)}` : ""}`;
}

export interface RowOptions {
	now: number;
	width: number;
	motion: Motion;
	/** The row's place on the board, so neighbouring spinners are out of step (M01). */
	index: number;
	/** The row has the keyboard: "›" in front and the selected tint (T00). */
	selected?: boolean;
	/** Key hints are drawn: on a live block, on every wide row; narrow, on the selected row only. */
	hints?: boolean;
	/** For a queued row: the task it starts after (T04 "starts after stream-exports"). */
	queuedAfter?: string;
	/** The board's own columns (boardLines): the title column fits the titles and the keys sit after the content. */
	layout?: WideLayout;
}

/** Where a wide board's titles end and its keys start, shared by every row so the columns line up. */
export interface WideLayout {
	titleColumn: number;
	keysAt: number;
}

/** The label and title columns of a wide row, or the task's name across both when it says it once. */
function rowNames(view: TaskView, titleColumn: number): string {
	const onceColumn = LABEL_COLUMN + titleColumn;
	return saysOnce(view)
		? padTo(cutTo(view.name, onceColumn - 2), onceColumn)
		: `${padTo(cutTo(rowLabel(view), LABEL_COLUMN - 1), LABEL_COLUMN)}${padTo(cutTo(view.title, titleColumn - 2), titleColumn)}`;
}

/**
 * The columns of a wide board (decision 19, founder screenshot 6): the title column is as wide as the longest title
 * needs, up to a share of the terminal, so a title is not cut at 23 characters on a wide screen; the keys start three
 * columns after the longest row's content rather than at the far right edge, so no wide gap separates a row from its
 * keys. Keys never push past the right edge.
 */
export function wideLayout(
	views: readonly TaskView[],
	options: { width: number; now: number; hints: boolean; queuedAfter?: string },
): WideLayout {
	const { width } = options;
	const longestTitle = views.reduce(
		(longest, view) => (saysOnce(view) ? longest : Math.max(longest, visibleWidth(view.title))),
		0,
	);
	const cap = Math.max(TITLE_COLUMN, Math.floor((width - 4 - LABEL_COLUMN) * 0.45));
	const titleColumn = Math.min(cap, Math.max(TITLE_COLUMN, longestTitle + 2));
	const hintsWidth = options.hints
		? views.reduce((most, view) => Math.max(most, visibleWidth(hintWords(view))), 0)
		: 0;
	const content = views.reduce((most, view) => {
		const after = view.state === "queued" ? options.queuedAfter : undefined;
		return Math.max(most, 4 + LABEL_COLUMN + titleColumn + visibleWidth(wideDetail(view, options.now, after)));
	}, 0);
	const keysAt = hintsWidth > 0 ? Math.min(content + 3, width - hintsWidth - 1) : width;
	return { titleColumn, keysAt };
}

/** One task's lines at 100 columns and more (T04). */
export function wideRow(view: TaskView, options: RowOptions): string[] {
	const { now, width, motion, index } = options;
	const titleColumn = options.layout?.titleColumn ?? TITLE_COLUMN;
	const head = `  ${wideGlyph(view, motion, index)} ${paint.text(rowNames(view, titleColumn))}`;
	const hints = options.hints ? hintWords(view) : "";
	const keysAt = Math.max(visibleWidth(head) + 8, options.layout?.keysAt ?? width - KEYS_FROM_RIGHT);
	const room = (hints ? keysAt - 2 : width - 1) - visibleWidth(head);
	const detail = cutTo(wideDetail(view, now, options.queuedAfter), room);
	let line = `${head}${detail}`;
	if (hints) line = `${padTo(line, keysAt)}${hints}`;
	const lines = [select(line, width, options.selected)];
	if (view.state === "needs-answer" && view.question) {
		const asking = view.arms.find((arm) => arm.name === view.question?.arm);
		const ago = view.question.askedAt === undefined ? "" : ` ${agoWords(now - view.question.askedAt)} ago`;
		const share =
			asking?.usage5hPct === undefined
				? ""
				: ` · ${planShareShortWords(asking.plan?.provider ?? asking.name, asking.usage5hPct)}`;
		if (ago || share) {
			const asked = `asked${ago}${share}`;
			lines.push(cutTo(`${" ".repeat(4 + LABEL_COLUMN)}${paint.quiet(asked)}`, width));
		}
	}
	if (view.state === "running") {
		for (const [armIndex, arm] of view.arms.slice(0, 3).entries()) {
			lines.push(cutTo(armLine(view, arm, now, motion, index + armIndex + 1), width));
		}
	}
	return lines;
}

function hintWords(view: TaskView): string {
	return rowHints(view)
		.map(([key, verb]) => paint.quiet(`${key} ${verb}`))
		.join("   ");
}

/** The selected row (T00): "›" at the left edge and the selected tint across the line. */
function select(line: string, width: number, selected: boolean | undefined): string {
	if (!selected) return cutTo(line, width);
	const marked = `${paint.accent("›")}${line.slice(1)}`;
	return theme.bg("selectedBg", padTo(cutTo(marked, width), width));
}

// ── T23: the narrow row ──

/** The label and title columns of a narrow row, or the task's name across both when it says it once. */
function narrowNames(view: TaskView): string {
	const onceColumn = LABEL_COLUMN + NARROW_TITLE_COLUMN + 1;
	return saysOnce(view)
		? padTo(cutTo(view.name, onceColumn - 2), onceColumn)
		: `${padTo(cutTo(rowLabel(view), LABEL_COLUMN - 1), LABEL_COLUMN)}${padTo(cutTo(view.title, NARROW_TITLE_COLUMN), NARROW_TITLE_COLUMN + 1)}`;
}

/**
 * One task's line under 100 columns (T23): the same glyph and state word as the wide board (§6: ✓ done, ✗ stopped,
 * ? needs you, ● working, ○ waiting), then what to know. The row is cut at the edge; nothing wraps.
 */
export function narrowRow(view: TaskView, options: RowOptions): string[] {
	const { now, width, motion, index } = options;
	const names = paint.text(narrowNames(view));
	let line: string;
	switch (view.state) {
		case "needs-answer": {
			// T00: a needs-you row carries the question in quotes, narrow too; the row is cut at the edge.
			const asked = view.question?.text ? ` · "${view.question.text}"` : "";
			line = `  ${paint.you(STATE_WORDS.needsYou.glyph)} ${names}${paint.bright(STATE_WORDS.needsYou.word)}${paint.text(asked)}`;
			break;
		}
		case "stopped": {
			const failing = view.proof?.checks.filter((check) => check.passed === false).length ?? 0;
			const why =
				failing > 0 ? `${failing} ${failing === 1 ? "check fails" : "checks fail"}` : (view.stop?.cause ?? "");
			line = `  ${paint.stopped(STATE_WORDS.stopped.glyph)} ${names}${paint.text(`${STATE_WORDS.stopped.word}${why ? ` · ${why}` : ""}`)}`;
			break;
		}
		case "proven":
			line = `  ${paint.proven(STATE_WORDS.done.glyph)} ${names}${paint.text(doneDetail(view))}`;
			break;
		case "running": {
			// The words are long, so a name said once is not padded to the title column: the row still fits 80.
			const runningNames = saysOnce(view)
				? paint.text(`${cutTo(view.name, LABEL_COLUMN + NARROW_TITLE_COLUMN)}  `)
				: names;
			line = `  ${spinnerIn(motion, index, paint.text)} ${runningNames}${paint.text(workingWords(view, now))}`;
			break;
		}
		case "waiting": {
			const resets = view.resumesAt === undefined ? "" : ` · resets ${clockOf(view.resumesAt)}`;
			line = `  ${paint.quiet(STATE_WORDS.waiting.glyph)} ${names}${paint.text(`${STATE_WORDS.waiting.word}${resets}`)}`;
			break;
		}
		default:
			line = `  ${paint.quiet(STATE_WORDS.waiting.glyph)} ${names}${paint.text("queued")}`;
	}
	if (options.hints) {
		const hints = hintWords(view);
		if (hints && visibleWidth(line) + 3 + visibleWidth(hints) <= width) {
			line = `${padTo(line, width - visibleWidth(hints) - 1)}${hints}`;
		}
	}
	return [select(line, width, options.selected)];
}

// ── Since yesterday and This week (T04) ──

/** A finished task in "Since yesterday": "✓ PR #229   merged without edits     codex +1 on fixes here". */
export interface HomeFinished {
	proven: boolean;
	label: string;
	/** What happened to it: "merged", "merged without edits", "reverted by you". */
	what: string;
	/** What Relay made of it: "codex +1 on fixes here", "1 lesson proposed · /lessons". */
	detail?: string;
}

/** "This week    7 tasks · 5 done · 2 stopped · Relay used 31% of your Claude week, 12% of ChatGPT". */
export interface HomeWeek {
	tasks: number;
	proven: number;
	stopped: number;
	/** Relay's share of each plan's week, when known: [{ plan: "Claude", pct: 31 }]. */
	used?: Array<{ plan: string; pct: number }>;
}

export interface HomeHistory {
	sinceYesterday: HomeFinished[];
	week?: HomeWeek;
}

/** "Relay used 31% of your Claude week, 12% of ChatGPT". */
function weekLine(week: HomeWeek): string {
	const counts = [
		`${week.tasks} ${week.tasks === 1 ? "task" : "tasks"}`,
		`${week.proven} done`,
		`${week.stopped} stopped`,
	];
	const used = week.used ?? [];
	if (used.length > 0) {
		const [first, ...rest] = used;
		counts.push(
			`Relay used ${first?.pct}% of your ${first?.plan} week${rest.map((each) => `, ${each.pct}% of ${each.plan}`).join("")}`,
		);
	}
	return `This week    ${counts.join(" · ")}`;
}

/**
 * The history read from the board: tasks proven at L3 (approved or merged) since yesterday, and this week's counts,
 * with the finished tasks this machine kept that the board no longer shows (`offBoard`). Merges with or without edits
 * and reverts are not in today's records, so they are not said.
 */
export function historyOf(
	views: readonly TaskView[],
	now: number,
	offBoard: readonly FinishedTask[] = [],
): HomeHistory {
	const DAY = 24 * 60 * 60 * 1000;
	const at = (view: TaskView) => view.times.finishedAt ?? view.times.updatedAt;
	const sinceYesterday: HomeFinished[] = [
		...views
			.filter((view) => isMerged(view) && now - at(view) <= DAY)
			.map((view) => ({ proven: true, label: rowLabel(view), what: "merged" })),
		// Tasks cleared from the queue still count, from the finished tasks this machine kept (core/tasks/finished.ts).
		...offBoard
			.filter((entry) => entry.merged === true && now - entry.finishedAt <= DAY)
			.map((entry) => ({ proven: true, label: entry.label, what: "merged" })),
	];
	const week = views.filter((view) => now - view.times.createdAt <= 7 * DAY);
	const kept = offBoard.filter((entry) => now - entry.createdAt <= 7 * DAY);
	if (week.length + kept.length === 0) return { sinceYesterday };
	return {
		sinceYesterday,
		week: {
			tasks: week.length + kept.length,
			proven: week.filter((view) => view.state === "proven").length + kept.filter((entry) => entry.proven).length,
			stopped: week.filter((view) => view.state === "stopped").length + kept.filter((entry) => !entry.proven).length,
		},
	};
}

/** A proven task the person approved or merged (L3): it no longer needs them. */
export function isMerged(view: TaskView): boolean {
	return view.state === "proven" && view.proof?.level === "L3";
}

function finishedRow(row: HomeFinished, width: number): string {
	const glyph = row.proven ? paint.proven("✓") : paint.stopped("✗");
	const names = `${padTo(cutTo(row.label, LABEL_COLUMN - 1), LABEL_COLUMN)}${padTo(cutTo(row.what, TITLE_COLUMN - 2), TITLE_COLUMN)}`;
	return cutTo(`  ${glyph} ${paint.text(names)}${row.detail ? paint.quiet(row.detail) : ""}`, width);
}

// ── The board ──

/** The sections of Home, in M02's order. */
const SECTIONS: ReadonlyArray<{ title: string; states: readonly TaskView["state"][] }> = [
	{ title: "Needs you", states: ["needs-answer", "stopped", "proven"] },
	{ title: "Running", states: ["running"] },
	{ title: "Waiting", states: ["waiting"] },
	{ title: "Queued", states: ["queued"] },
];

export interface BoardOptions {
	now: number;
	width: number;
	motion: Motion;
	/** Rows after which the rest folds. */
	foldAfter: number;
	selectedId?: string;
	hints: boolean;
	history?: HomeHistory;
}

/** Home's sections for the tasks in `views` (already in board order), at either width. */
export function boardLines(views: readonly TaskView[], options: BoardOptions): string[] {
	const { width } = options;
	const wide = width >= HOME_WIDE;
	const lines: string[] = [];
	const firstRunning = views.find((view) => view.state === "running")?.name;
	const onBoard = views.filter((view) => !isMerged(view)).slice(0, options.foldAfter);
	const layout = wide
		? wideLayout(onBoard, { width, now: options.now, hints: options.hints, queuedAfter: firstRunning })
		: undefined;
	let shown = 0;
	let hidden = 0;
	let provenShown = 0;
	for (const section of SECTIONS) {
		const inSection = views.filter((view) => section.states.includes(view.state) && !isMerged(view));
		if (inSection.length === 0) continue;
		const rows: string[] = [];
		for (const view of inSection) {
			if (shown >= options.foldAfter) {
				hidden += 1;
				continue;
			}
			shown += 1;
			if (view.state === "proven") provenShown += 1;
			const rowOptions: RowOptions = {
				now: options.now,
				width,
				motion: options.motion,
				index: views.indexOf(view),
				selected: view.id === options.selectedId,
				hints: options.hints && (wide || view.id === options.selectedId),
				...(view.state === "queued" && firstRunning ? { queuedAfter: firstRunning } : {}),
				...(layout ? { layout } : {}),
			};
			rows.push(...(wide ? wideRow(view, rowOptions) : narrowRow(view, rowOptions)));
		}
		if (rows.length > 0) lines.push(paint.bright(section.title), ...rows, "");
	}
	// T05: something needs the person and nothing else is going on, so the empty sections are said in one quiet line
	// rather than drawn ("Nothing running. Nothing queued.").
	if (lines.length > 0 && !views.some((view) => ["running", "waiting", "queued"].includes(view.state))) {
		lines.push(paint.quiet("Nothing running. Nothing queued."), "");
	}
	const history = options.history;
	if (wide) {
		if (history && history.sinceYesterday.length > 0) {
			lines.push(
				paint.bright("Since yesterday"),
				...history.sinceYesterday.map((row) => finishedRow(row, width)),
				"",
			);
		}
		if (history?.week) lines.push(cutTo(paint.quiet(weekLine(history.week)), width), "");
		if (hidden > 0) lines.push(paint.quiet(`… ${hidden} more · /status shows all`), "");
	} else {
		const more = Math.max(0, (history?.week?.proven ?? 0) - provenShown);
		if (more > 0) {
			lines.push(cutTo(paint.quiet(`… ${more} more done this week · /status shows all`), width), "");
		} else if (hidden > 0) {
			lines.push(paint.quiet(`… ${hidden} more · /status shows all`), "");
		}
	}
	while (lines[lines.length - 1] === "") lines.pop();
	return lines;
}

// ── T03: nothing going on ──

/** One thing Relay found here that it could do (T03's "From this repo"). */
export interface HomeSuggestion {
	/** "TODO", "#219", "knip". */
	source: string;
	/** "api/export.ts:88", "from GitHub", "4 unused deps". */
	where: string;
	/** "stream large exports instead of buffering". */
	title: string;
	/** "hard", "medium", "small", when Relay knows. */
	difficulty?: string;
	/** How many agents it would start, when Relay knows. */
	agents?: number;
	/** Share of a 5-hour window it would take, when Relay knows ("~15% of 5h"). */
	windowPct?: number;
	/** What goes in the prompt when the person picks it. */
	prompt: string;
}

/**
 * The empty chat's question, when nothing needs the person and nothing is running (the TUI craft spec §3.4): the top
 * above it greets by first name and says where ("Good morning, Sathwik." … "scriptonia · main").
 */
export const EMPTY_CHAT_QUESTION = "What should we work on?";

/** "What should we work on?", then up to three suggestions and how to start one (T03). */
export function emptyLines(suggestions: readonly HomeSuggestion[], width: number): string[] {
	const lines = [paint.text(EMPTY_CHAT_QUESTION)];
	const shown = suggestions.slice(0, 3);
	if (shown.length === 0) return lines;
	lines.push("", paint.bright("From this repo"));
	for (const [index, suggestion] of shown.entries()) {
		const known = [
			suggestion.difficulty ? padTo(suggestion.difficulty, 9) : "",
			suggestion.agents === undefined ? "" : padTo(agentsWords(suggestion.agents), 11),
			suggestion.windowPct === undefined ? "" : windowShareShortWords(suggestion.windowPct, { about: true }),
		].join("");
		const head = `  ${index + 1}  ${padTo(cutTo(suggestion.source, 9), 10)}${padTo(cutTo(suggestion.where, 21), 22)}`;
		const titleRoom = known ? 47 : width - visibleWidth(head) - 1;
		const title = known
			? padTo(cutTo(suggestion.title, titleRoom - 2), titleRoom)
			: cutTo(suggestion.title, titleRoom);
		lines.push(cutTo(`${paint.text(`${head}${title}`)}${known ? paint.quiet(known.trimEnd()) : ""}`, width));
	}
	const range = shown.length === 1 ? "1" : `1–${shown.length}`;
	lines.push("", paint.quiet(`${range} start one   or describe a task below`));
	return lines;
}

// ── C01: the welcome banner ──

/** What the banner says besides the tasks. */
export interface WelcomeData {
	version: string;
	/** "updated" adds "Updated to 0.7" on the left. */
	kind: "first-run" | "updated";
	agents: readonly HeaderAgent[];
	cwd: string;
	/** Up to three lines of "What's new". */
	news: readonly string[];
	/** The one-line header the next start shows, as the note under the box quotes it. */
	nextTop: string;
}

/** The left pane's text is centred on this column (C01: the pane and its rule end at column 46). */
const LEFT_PANE = 47;
/** Where the right pane's words start, and where its quiet rule sits. */
const RIGHT_START = 47;
const DIVIDER_AT = 43;

function centred(text: string, plain: string): string {
	const at = Math.max(1, Math.floor((LEFT_PANE - visibleWidth(plain)) / 2));
	return `${" ".repeat(at - 1)}${text}`;
}

/** A What's new line, with its leading command (/why, ^D) and a closing aside in quiet text (C01). */
function newsLine(line: string): string {
	const lead = /^(\/\S+|\^\S+)(\s.*)$/u.exec(line);
	let body = lead ? (lead[2] ?? "") : line;
	const head = lead ? paint.quiet(lead[1] ?? "") : "";
	const aside = /^(.*?)(\s\([^)]*\))$/u.exec(body);
	let tail = "";
	if (aside) {
		body = aside[1] ?? "";
		tail = paint.quiet(aside[2] ?? "");
	}
	return `${head}${paint.text(body)}${tail}`;
}

/** A Needs you row inside the banner: "#214     Login loops on Safari — ✗ stopped · needs WebKit, …". */
function bannerNeedsRow(view: TaskView, room: number): string {
	// A long name is cut so a space always parts it from what follows; a name said once keeps two spaces after it.
	const label = saysOnce(view)
		? `${paint.bright(cutTo(view.name, Math.max(8, room - 30)))}  `
		: paint.bright(padTo(cutTo(rowLabel(view), 8), 9));
	const title = paint.text(saysOnce(view) ? "" : view.title);
	const dash = saysOnce(view) ? "" : paint.quiet(" — ");
	let state: string;
	let rest = "";
	switch (view.state) {
		case "needs-answer":
			state = `${paint.you(STATE_WORDS.needsYou.glyph)} ${paint.bright(STATE_WORDS.needsYou.word)}`;
			rest = view.question ? ` · "${view.question.text}"` : "";
			break;
		case "stopped":
			state = `${paint.stopped(STATE_WORDS.stopped.glyph)} ${paint.text(STATE_WORDS.stopped.word)}`;
			rest = view.stop?.cause ? ` · ${view.stop.cause}` : "";
			break;
		default:
			state = `${paint.proven(STATE_WORDS.done.glyph)} ${paint.text(STATE_WORDS.done.word)}`;
			rest = ` · ${[...checkedWords(view), "ready for your review"].join(" · ")}`;
	}
	return cutTo(`${label}${title}${dash}${state}${paint.quiet(rest)}`, room);
}

/** The Running row inside the banner: "⠼ stream-exports  working · 6m 10s · Checking the work… · Claude 6% of 5h". */
function bannerRunningRow(view: TaskView, now: number, motion: Motion, index: number, room: number): string {
	const checking = view.arms.some((arm) => arm.phase === "verifying" || arm.phase === "said-done");
	const share = shares(view.arms);
	// The banner's pane is narrow: the phase takes the agents' count's place while Relay checks the work.
	const words = [
		STATE_WORDS.working.word,
		runFor(view, now),
		checking ? CHECKING_WORK : view.arms.length > 1 ? agentsWords(view.arms.length) : "",
		share,
	].filter((word) => word);
	return cutTo(
		`${spinnerIn(motion, index, paint.proven)} ${paint.bright(view.name)}  ${paint.quiet(words.join(" · "))}`,
		room,
	);
}

/** C01's banner: the box, then the note under it. */
export function welcomeLines(
	data: WelcomeData,
	views: readonly TaskView[],
	options: { now: number; width: number; motion: Motion },
): string[] {
	const { width } = options;
	const inner = width - 2;
	const rightRoom = Math.max(10, width - 1 - RIGHT_START - 1);
	const border = (text: string) => theme.fg("success", text);

	// The left pane, centred top to bottom.
	const left: string[] = [];
	if (data.kind === "updated") {
		const said = `Updated to ${shortVersion(data.version)}`;
		left.push(centred(paint.bright(said), said), "", "");
	}
	for (const agent of data.agents) {
		const plain = `${agent.name} ${agent.ready ? "✓" : "✗"}${agent.ready && agent.plan ? ` ${agent.plan}` : ""}`;
		left.push(centred(paint.quiet(plain), plain));
	}
	if (data.agents.some((agent) => agent.ready && agent.plan)) {
		const share = `a task ${planTaskRuleShortWords()}`;
		left.push(centred(paint.quiet(share), share));
	}
	const where = homeRelative(data.cwd);
	left.push(centred(paint.quiet(cutTo(where, DIVIDER_AT - 2)), cutTo(where, DIVIDER_AT - 2)));

	// The right pane: Needs you, Running, What's new, with a quiet rule between them.
	const sections: string[][] = [];
	const needs = views.filter((view) => ["needs-answer", "stopped", "proven"].includes(view.state) && !isMerged(view));
	if (needs.length > 0) {
		sections.push([
			paint.proven(theme.bold("Needs you")),
			...needs.slice(0, 4).map((view) => bannerNeedsRow(view, rightRoom)),
		]);
	}
	const running = views.filter((view) => view.state === "running");
	if (running.length > 0) {
		sections.push([
			paint.proven(theme.bold("Running")),
			...running
				.slice(0, 3)
				.map((view) => bannerRunningRow(view, options.now, options.motion, views.indexOf(view), rightRoom)),
		]);
	}
	if (data.news.length > 0) {
		sections.push([
			paint.proven(theme.bold(`What's new in ${shortVersion(data.version)}`)),
			...data.news.slice(0, 3).map((line) => cutTo(newsLine(line), rightRoom)),
		]);
	}
	const right: string[] = [];
	for (const [index, section] of sections.entries()) {
		if (index > 0) right.push(paint.faint("─".repeat(Math.max(1, width - RIGHT_START - 2))));
		right.push(...section);
	}

	const height = Math.max(right.length, left.length + 2);
	const top = Math.floor((height - left.length) / 2);
	const rows: string[] = [];
	const title = `${paint.proven(theme.bold("Relay"))} ${paint.quiet(`v${data.version}`)}`;
	rows.push(`${border("╭─")}${title}${border(`${"─".repeat(Math.max(0, inner - 1 - visibleWidth(title)))}╮`)}`);
	for (let row = 0; row < height; row++) {
		const leftText = left[row - top] ?? "";
		const rightText = right[row] ?? "";
		const leftCell = padTo(cutTo(leftText, DIVIDER_AT - 1), DIVIDER_AT - 1);
		const body = `${leftCell}${paint.faint("│")}   ${rightText}`;
		rows.push(`${border("│")}${padTo(cutTo(body, inner), inner)}${border("│")}`);
	}
	rows.push(`${border("│")}${" ".repeat(inner)}${border("│")}`);
	rows.push(border(`╰${"─".repeat(inner)}╯`));
	const note = "This shows once after an install or an update. Next time, the top is one line:";
	const said =
		visibleWidth(note) + 2 <= width
			? [note]
			: ["This shows once after an install or an update.", "Next time, the top is one line:"];
	rows.push(...said.map((text) => `  ${paint.quiet(cutTo(text, width - 2))}`));
	rows.push(`  ${cutTo(data.nextTop, width - 2)}`);
	return rows.map((line) => cutTo(line, width));
}
