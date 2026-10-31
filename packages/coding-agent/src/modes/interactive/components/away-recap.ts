/**
 * THE RECAP (P3, M03; wave 2 C-h, 30 Oct 2026; drawn as the canvas draws it since the "match the canvas" pass of the
 * same day). Two forms, read from the board (the same `TaskView`s `relay status` prints):
 *
 * - **M03, coming back to the open chat** after three minutes or more away (`NotifyHub.onReturn`: a focus-out, or no
 *   key for three minutes): one line, which clears on the next key.
 *
 *       While you were away 42m · ✓ 1 proven · ? 1 needs you · ✗ 1 stopped · claude 5h +9% · codex 5h +6%
 *
 * - **P3, opening relay again** after time away with news since (the Home block draws it instead of its sections):
 *
 *       While you were away · yesterday 17:52 → now
 *
 *         ? #230 export timezones   needs your answer   "Should exported dates use UTC or the viewer's timezone?"
 *                                                        claude · parked at 4% of Claude · nothing else waited on it · bell sent
 *         ✗ #224 CSV unicode        stopped   fix needs a new package (iconv-lite) you haven't allowed
 *         ✓ #219 dark mode          PR #233   proven L2 · Relay's tests + your CI · ready to merge
 *
 *         Used: claude 23% · codex 6%, both reset since · weekly: claude 61%, codex 34%
 *         Nothing pushed to main · no tests were changed to pass · every command is in relay log
 *
 *   and in the prompt's place, a box of choices: ❯ 1. Answer #230 · 2. Merge PR #233 · 3. Read the proof for PR #231 ·
 *   4. Decide on #224. Each runs a slash command the chat already has: answering puts the command in the prompt to
 *   send; merging (chosen here, the person's own go) merges at once and the chat shows the result; reading the proof
 *   shows P4's proof card for that pull request; deciding on a stop runs `/why`. ↑↓ and enter or 1–9 choose; esc dismisses.
 *
 * Rows are the tasks that need an answer now, and those proven or stopped while the person was away. Nothing new and no
 * plan used means no recap: a screen at rest shows only news (T00 rule 6). Usage is what each plan's 5-hour window
 * gained meanwhile; never dollars. Decision 11: "bell sent" until phone push exists.
 */

import { type Component, type Focusable, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard, TaskVerb } from "../../../cli/task-verbs.js";
import { boardOrder, taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { type AwaySummary, formatAwayDuration, getNotifyHub } from "../../../core/notify/index.js";
import type { PlanUsage, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import { showProofCheckFor } from "./task-cards.js";

/** Away this long or more reads "yesterday 17:52 → now" rather than "42m". */
const LONG_AWAY_MS = 6 * 60 * 60 * 1000;
/** Plan readings are kept as they change, the last this many, to say what was used while away. */
const SAMPLES_KEPT = 24 * 60;
const MAX_CHOICES = 9;
const WIDE = 100;

/**
 * One choice under the recap: a slash command, put in the prompt (`prefill`) or run now (`run`), or P4's proof card for
 * the task (`proof`, "Read the proof for PR #231"; `/why` when no card can show it).
 */
export interface RecapChoice {
	label: string;
	/** Said beside it, quiet: "it picks up in ~1 minute". */
	detail?: string;
	verb: TaskVerb;
	args: string;
	kind: "prefill" | "run" | "proof";
}

export interface RecapData {
	awayMs: number;
	since: number;
	rows: TaskView[];
	counts: { proven: number; needsYou: number; stopped: number };
	/**
	 * What each plan's 5-hour window gained while away; `reset` when it went down (the window reset meanwhile), and
	 * then what the tasks themselves used of it.
	 */
	used: Array<{ provider: string; pct: number; reset: boolean }>;
	week: Array<{ provider: string; pct: number }>;
	/** Existing tests the proven changes edited, skipped or deleted, when Relay's integrity check ran on all of them. */
	testsTouched?: number;
	choices: RecapChoice[];
}

/** A plan reading, as the board last carried it. */
export interface UsageSample {
	at: number;
	usage: PlanUsage[];
}

/** The reading from when the person left: the latest at or before `since`, else the earliest kept. */
export function usageAt(samples: readonly UsageSample[], since: number): PlanUsage[] | undefined {
	let found: UsageSample | undefined;
	for (const sample of samples) if (sample.at <= since && (!found || sample.at >= found.at)) found = sample;
	return (found ?? samples[0])?.usage;
}

/** What to say about one stretch away, from the board now. Undefined when nothing happened worth a block. */
export function recapOf(input: {
	board: TaskBoard | undefined;
	summary: Pick<AwaySummary, "awayMs" | "since">;
	usageBefore?: readonly PlanUsage[];
}): RecapData | undefined {
	const { summary } = input;
	const views = input.board?.views ?? [];
	const changedSince = (view: TaskView) => Math.max(view.times.updatedAt, view.times.finishedAt ?? 0) >= summary.since;
	const rows = boardOrder(
		views.filter(
			(view) =>
				view.state === "needs-answer" ||
				((view.state === "proven" || view.state === "stopped") && changedSince(view)),
		),
	);
	const used: RecapData["used"] = [];
	const week: RecapData["week"] = [];
	// What the tasks themselves used of each plan meanwhile: the share to say when a window reset in between.
	const tasksUsed = (provider: string) =>
		views
			.filter(changedSince)
			.flatMap((view) => view.arms)
			.filter((arm) => (arm.plan?.provider ?? arm.name) === provider)
			.reduce((sum, arm) => sum + (arm.usage5hPct ?? 0), 0);
	for (const now of input.board?.planUsage ?? []) {
		if (now.weekPct !== undefined) week.push({ provider: now.provider, pct: Math.round(now.weekPct) });
		const before = input.usageBefore?.find((each) => each.provider === now.provider);
		if (now.fiveHourPct === undefined || before?.fiveHourPct === undefined) continue;
		const gained = Math.round(now.fiveHourPct - before.fiveHourPct);
		if (gained < 0) used.push({ provider: now.provider, pct: Math.round(tasksUsed(now.provider)), reset: true });
		else if (gained > 0) used.push({ provider: now.provider, pct: gained, reset: false });
	}
	if (rows.length === 0 && used.every((each) => each.reset || each.pct === 0)) return undefined;
	const proven = rows.filter((view) => view.state === "proven");
	const touched = proven.map((view) => view.proof?.testsTouched);
	return {
		awayMs: summary.awayMs,
		since: summary.since,
		rows,
		counts: {
			proven: proven.length,
			needsYou: rows.filter((view) => view.state === "needs-answer").length,
			stopped: rows.filter((view) => view.state === "stopped").length,
		},
		used,
		week,
		...(proven.length > 0 && touched.every((count) => count !== undefined)
			? { testsTouched: touched.reduce((sum: number, count) => sum + (count ?? 0), 0) }
			: {}),
		choices: [...rows]
			.sort((left, right) => choiceRank(left) - choiceRank(right))
			.slice(0, MAX_CHOICES)
			.map(choiceOf),
	};
}

/**
 * Whether a proven task's pull request can be merged now: it is open and ready, and it waits on nobody's review. One
 * that waits on a reviewer (P3 "review from @api-team", P4 "merge once @api-team approves") is read, not merged.
 */
export function readyToMerge(view: TaskView): boolean {
	return !!view.pullRequest && !view.pullRequest.draft && !awaitsReview(view);
}

/** The reviewer a proven pull request still waits on for L3: P3 "@api-team". Undefined once approved (L3) or when none. */
export function awaitsReview(view: TaskView): string | undefined {
	return view.proof?.approver && view.proof.level !== "L3" ? view.proof.approver : undefined;
}

/** P3's order: answer first, then what is ready to merge, then the proofs to read, then the stops to decide on. */
function choiceRank(view: TaskView): number {
	if (view.state === "needs-answer") return 0;
	if (view.state === "proven") return readyToMerge(view) ? 1 : 2;
	return 3;
}

/** P3's choices: answer a question, decide on a stop, merge a proven pull request, or read the proof. */
export function choiceOf(view: TaskView): RecapChoice {
	const ref = taskRef(view);
	switch (view.state) {
		case "needs-answer":
			return {
				label: `Answer ${view.name}`,
				detail: "it picks up in ~1 minute",
				verb: "answer",
				args: `${ref} `,
				kind: "prefill",
			};
		case "stopped":
			return { label: `Decide on ${view.name}`, verb: "why", args: ref, kind: "run" };
		default:
			// P3 → P4: choosing "Merge PR #233" in the box is the person's own go, so it merges and P4 opens on the result
			// ("✓ Merged PR #233 · …"); the merge itself refuses anything not proven.
			if (view.pullRequest && readyToMerge(view)) {
				return { label: `Merge PR #${view.pullRequest.number}`, verb: "merge", args: ref, kind: "run" };
			}
			return {
				label: `Read the proof for ${view.pullRequest ? `PR #${view.pullRequest.number}` : view.name}`,
				verb: "why",
				args: ref,
				kind: view.pullRequest ? "proof" : "run",
			};
	}
}

function clockOf(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** "42m", or "yesterday 17:52 → now" after a long stretch away. */
export function awayWords(awayMs: number, since: number, now: number): string {
	if (awayMs < LONG_AWAY_MS) return formatAwayDuration(awayMs);
	const left = new Date(since);
	const today = new Date(now);
	const startOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const days = Math.round((startOf(today) - startOf(left)) / 86_400_000);
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][left.getMonth()];
	const day = days === 0 ? "" : days === 1 ? "yesterday " : `${left.getDate()} ${month} `;
	return `${day}${clockOf(since)} → now`;
}

/** M03's one line: "✓ 1 proven · ? 1 needs you · ✗ 1 stopped · claude 5h +9% · codex 5h +6%", zero counts dropped. */
export function recapCountWords(data: RecapData): string {
	const parts: string[] = [];
	if (data.counts.proven > 0) parts.push(`✓ ${data.counts.proven} proven`);
	if (data.counts.needsYou > 0) parts.push(`? ${data.counts.needsYou} needs you`);
	if (data.counts.stopped > 0) parts.push(`✗ ${data.counts.stopped} stopped`);
	for (const each of data.used) if (!each.reset) parts.push(`${each.provider} 5h +${each.pct}%`);
	return parts.join(" · ");
}

function cutTo(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

/** P3's glyphs: the question in amber, a stop in red, a proof in green. */
function glyphOf(view: TaskView): string {
	if (view.state === "needs-answer") return theme.fg("warning", "?");
	if (view.state === "stopped") return theme.fg("error", "✗");
	return theme.fg("success", "✓");
}

function providerWord(provider: string): string {
	return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** M03's line, coloured: "While you were away 42m · ✓ 1 proven · ? 1 needs you · ✗ 1 stopped · claude 5h +9%". */
export function awayLine(data: RecapData, now: number): string {
	const sep = theme.fg("muted", " · ");
	const parts: string[] = [];
	if (data.counts.proven > 0) parts.push(theme.fg("success", `✓ ${data.counts.proven} proven`));
	if (data.counts.needsYou > 0) parts.push(theme.fg("warning", `? ${data.counts.needsYou} needs you`));
	if (data.counts.stopped > 0) parts.push(theme.fg("error", `✗ ${data.counts.stopped} stopped`));
	for (const each of data.used) if (!each.reset) parts.push(theme.fg("muted", `${each.provider} 5h +${each.pct}%`));
	const head = `${theme.bold(theme.fg("text", "While you were away"))} ${theme.fg("muted", awayWords(data.awayMs, data.since, now))}`;
	return parts.length > 0 ? `${head}${sep}${parts.join(sep)}` : head;
}

/** M03: the one line back in the open chat. It clears on the next key. */
export class AwayLine implements Component {
	private cleared = false;

	constructor(
		private readonly host: ChatSurfaceHost,
		readonly data: RecapData,
	) {}

	isShowing(): boolean {
		return !this.cleared;
	}

	clear(): void {
		if (this.cleared) return;
		this.cleared = true;
		this.host.requestRender();
	}

	render(width: number): string[] {
		if (this.cleared) return [];
		return ["", truncateToWidth(awayLine(this.data, this.host.now()), width, "")];
	}

	invalidate(): void {}
}

/** The name column of P3's rows: "#230 export timezones", or a task's own name. */
const P3_NAME = 24;
/** Where P3's question and stop cause start, after the state word and three spaces. */
const P3_STATE = 28;

/** P3's block: the heading, one row per task, what was used, and what Relay did not do. */
export function recapLines(data: RecapData, width: number, now: number): string[] {
	const lines: string[] = [
		`${theme.bold(theme.fg("text", "While you were away"))} ${theme.fg("muted", `· ${awayWords(data.awayMs, data.since, now)}`)}`,
	];
	if (data.rows.length > 0) lines.push("");
	for (const view of data.rows) {
		const name = view.name.startsWith("#") && view.title ? `${view.name} ${view.title}` : view.name;
		const lead = `  ${glyphOf(view)} ${theme.bold(theme.fg("text", padTo(cutTo(name, P3_NAME - 2), P3_NAME)))}`;
		switch (view.state) {
			case "needs-answer": {
				const question = view.question ? `   ${theme.fg("text", `"${view.question.text}"`)}` : "";
				lines.push(cutTo(`${lead}${theme.fg("warning", "needs your answer")}${question}`, width));
				const asking = view.arms.find((arm) => arm.name === view.question?.arm);
				const parts = [
					...(view.question?.arm ? [view.question.arm] : []),
					`parked${asking?.usage5hPct === undefined ? "" : ` at ${asking.usage5hPct}% of ${providerWord(asking.plan?.provider ?? asking.name)}`}`,
					"nothing else waited on it",
					// Decision 11: the bell only, until phone push exists.
					"bell sent",
				];
				if (width >= WIDE) {
					lines.push(cutTo(`${" ".repeat(P3_STATE + 21)}${theme.fg("muted", parts.join(" · "))}`, width));
				}
				break;
			}
			case "stopped":
				lines.push(
					cutTo(
						`${lead}${theme.fg("error", "stopped")}${theme.fg("text", view.stop?.cause ? `   ${view.stop.cause}` : "")}`,
						width,
					),
				);
				break;
			default: {
				const pr = view.pullRequest ? `PR #${view.pullRequest.number}` : "";
				const level = view.proof?.level;
				const how = level === "L2" || level === "L3" ? "Relay's tests + your CI" : "Relay's tests";
				const reviewer = awaitsReview(view);
				const ready = reviewer
					? ` · review from ${reviewer}`
					: view.pullRequest && !view.pullRequest.draft
						? " · ready to merge"
						: "";
				lines.push(
					cutTo(
						`${lead}${theme.fg("text", padTo(pr, 10))}${theme.fg("success", "proven")}${theme.fg("text", `${level ? ` ${level}` : ""} · ${how}${ready}`)}`,
						width,
					),
				);
			}
		}
	}
	const facts: string[] = [];
	if (data.used.length > 0 || data.week.length > 0) {
		const allReset = data.used.length > 0 && data.used.every((each) => each.reset);
		const used = data.used.map(
			(each) => `${each.provider} ${each.pct}%${each.reset && !allReset ? " (reset since)" : ""}`,
		);
		const week = data.week.map((each) => `${each.provider} ${each.pct}%`);
		facts.push(
			[
				...(used.length > 0
					? [`Used: ${used.join(" · ")}${allReset ? `, ${used.length === 2 ? "both" : "all"} reset since` : ""}`]
					: []),
				...(week.length > 0 ? [`weekly: ${week.join(", ")}`] : []),
			].join(" · "),
		);
	}
	if (data.rows.length > 0) {
		facts.push(
			[
				"Nothing pushed to main",
				...(data.testsTouched === 0 ? ["no tests were changed to pass"] : []),
				...(data.testsTouched !== undefined && data.testsTouched > 0
					? [
							`${data.testsTouched} existing ${data.testsTouched === 1 ? "test was" : "tests were"} changed · /why shows which`,
						]
					: []),
				`every command is in ${APP_NAME} log`,
			].join(" · "),
		);
	}
	if (facts.length > 0) lines.push("", ...facts.map((fact) => cutTo(`  ${theme.fg("muted", fact)}`, width)));
	// One blank row before the prompt (or P3's choices in its place).
	lines.push("");
	return lines;
}

/**
 * P3's choices, in the prompt's place: a box in the accent colour, "❯" on the chosen one. ↑↓ and enter or 1–9
 * choose; esc dismisses. `onDone` gives the prompt back.
 */
export class RecapChoices implements Component, Focusable {
	focused = false;
	private selected = 0;

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly choices: readonly RecapChoice[],
		private readonly onDone: () => void,
	) {}

	handleInput(data: string): void {
		const count = this.choices.length;
		if (matchesKey(data, "escape")) {
			this.onDone();
			return;
		}
		if (matchesKey(data, "up")) {
			this.selected = (this.selected + count - 1) % count;
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.selected = (this.selected + 1) % count;
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			void this.choose(this.selected);
			return;
		}
		const digit = /^[1-9]$/u.test(data) ? Number(data) - 1 : -1;
		if (digit >= 0 && digit < count) void this.choose(digit);
	}

	render(width: number): string[] {
		const inner = Math.max(4, width - 2);
		const border = (text: string) => theme.fg("success", text);
		const rows = this.choices.map((choice, index) => {
			const mark = index === this.selected ? "❯" : " ";
			const label = `${mark} ${index + 1}. ${choice.label}`;
			const text =
				index === this.selected ? border(label) : `${mark} ${theme.fg("text", `${index + 1}. ${choice.label}`)}`;
			const detail = choice.detail ? theme.fg("muted", choice.detail) : "";
			const body = detail ? `${padTo(` ${text}`, 38)}${detail}` : ` ${text}`;
			return `${border("│")}${padTo(cutTo(body, inner), inner)}${border("│")}`;
		});
		return [border(`╭${"─".repeat(inner)}╮`), ...rows, border(`╰${"─".repeat(inner)}╯`)];
	}

	invalidate(): void {}

	private async choose(index: number): Promise<void> {
		const choice = this.choices[index];
		if (!choice) return;
		this.onDone();
		if (choice.kind === "prefill") {
			this.host.setEditorText(`/${choice.verb} ${choice.args}`);
			return;
		}
		if (choice.kind === "proof" && showProofCheckFor(this.host, choice.args)) return;
		await this.host.runTaskVerb(choice.verb, choice.args);
	}
}

/** "1 needs you" (P3) and the keys while the choices show: "enter choose · esc dismiss". */
export const RECAP_KEYS = "enter choose · esc dismiss";

/** Where the part hears that the person came back. The chat's notify hub by default; tests give their own. */
export interface ReturnSource {
	onReturn(listener: (summary: AwaySummary) => void): () => void;
}

/**
 * The part: samples the board's plan readings, and on each return reads the tasks once more and puts the recap into
 * the chat. While its choices show and the prompt is empty, it takes the keys it uses.
 */
export function recapPart(options: { returns?: () => ReturnSource | undefined } = {}): ChatSurfacePart {
	return {
		id: "recap",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			const samples: UsageSample[] = [];
			let line: AwayLine | undefined;
			const stopBoard = surface.onBoard((board) => {
				if (!board?.planUsage?.length) return;
				// A new sample only when a reading changed, so the one from before the person left is never written over.
				const last = samples[samples.length - 1];
				if (last && JSON.stringify(last.usage) === JSON.stringify(board.planUsage)) return;
				samples.push({ at: host.now(), usage: board.planUsage });
				if (samples.length > SAMPLES_KEPT) samples.splice(0, samples.length - SAMPLES_KEPT);
			});
			const source = (options.returns ?? getNotifyHub)();
			const stopReturns = source?.onReturn((summary) => {
				const usageBefore = usageAt(samples, summary.since);
				void host
					.refreshBoard()
					.catch(() => host.board())
					.then((board) => {
						const data = recapOf({ board, summary, ...(usageBefore ? { usageBefore } : {}) });
						if (!data) return;
						line?.clear();
						line = new AwayLine(host, data);
						host.appendToChat(line);
					});
			});
			// M03: the line clears on the next key; the key itself goes on to the prompt.
			const stopKeys = surface.addKeyHandler({
				id: "recap.clear",
				handle() {
					if (line?.isShowing()) line.clear();
					return false;
				},
			});
			return () => {
				stopKeys();
				stopReturns?.();
				stopBoard();
			};
		},
	};
}
