/**
 * THE RECAP (P3, M03, C12's first line; wave 2 C-h, 30 Oct 2026). When the person comes back to the chat after three
 * minutes or more away (`NotifyHub.onReturn`: a focus-out, or no key for three minutes), one block goes into the chat
 * with what happened meanwhile, read from the board (the same `TaskView`s `relay status` prints):
 *
 *     ● While you were away · 42m   ✓ 1 proven · ? 1 needs you · ✗ 1 stopped · claude 5h +9% · codex 5h +6%
 *
 *       ? #230      Export timezones       needs your answer · "UTC or the viewer's timezone?"
 *       ✗ #224      CSV unicode            stopped · fix needs a new package (iconv-lite) you haven't allowed
 *       ✓ PR #231   upload-limits          proven L2 · codex · 419 passed · PR #231
 *
 *       Used while away: claude 9% · codex 6% of 5h · this week: claude 54% · codex 32%
 *       No tests were changed to pass · every command is in relay log
 *
 *     ❯ 1. Answer #230
 *       2. Decide on #224
 *       3. Merge PR #231
 *
 * - **Rows** are the tasks that need an answer now, and those that were proven or stopped while the person was away,
 *   in M02's order. Nothing new and no plan used means no block: a screen at rest shows only news (T00 rule 6).
 * - **Usage** is what each plan's 5-hour window gained since the person left, from the board's own plan readings
 *   (kept as they change); a window that reset meanwhile says so. Never dollars.
 * - **Choices** each run a slash command the chat already has: answering and merging put the command in the prompt to
 *   send, reading the proof or the stop (`/why`) runs at once. 1–9 or ↑↓ and enter choose; esc dismisses; any other
 *   key clears the choices and goes to the prompt (M03: "it clears on the next key"). The summary stays in the chat.
 * - At 80 columns the titles narrow and the question's second line goes; nothing wraps (T23).
 */

import { type Component, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard, TaskVerb } from "../../../cli/task-verbs.js";
import { boardOrder, taskRef, taskRow } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { type AwaySummary, formatAwayDuration, getNotifyHub } from "../../../core/notify/index.js";
import type { PlanUsage, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";

/** Away this long or more reads "yesterday 17:52 → now" rather than "42m". */
const LONG_AWAY_MS = 6 * 60 * 60 * 1000;
/** Plan readings are kept as they change, the last this many, to say what was used while away. */
const SAMPLES_KEPT = 24 * 60;
const MAX_CHOICES = 9;
const NAME_COLUMN = 10;
const WIDE = 100;

/** One choice under the recap: a slash command, put in the prompt (`prefill`) or run now (`run`). */
export interface RecapChoice {
	label: string;
	verb: TaskVerb;
	args: string;
	kind: "prefill" | "run";
}

export interface RecapData {
	awayMs: number;
	since: number;
	rows: TaskView[];
	counts: { proven: number; needsYou: number; stopped: number };
	/** What each plan's 5-hour window gained while away; `reset` when it went down (the window reset meanwhile). */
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
	for (const now of input.board?.planUsage ?? []) {
		if (now.weekPct !== undefined) week.push({ provider: now.provider, pct: Math.round(now.weekPct) });
		const before = input.usageBefore?.find((each) => each.provider === now.provider);
		if (now.fiveHourPct === undefined || before?.fiveHourPct === undefined) continue;
		const gained = Math.round(now.fiveHourPct - before.fiveHourPct);
		if (gained < 0) used.push({ provider: now.provider, pct: Math.round(now.fiveHourPct), reset: true });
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
		choices: rows.slice(0, MAX_CHOICES).map(choiceOf),
	};
}

/** P3's choices: answer a question, decide on a stop, merge a proven pull request, or read the proof. */
export function choiceOf(view: TaskView): RecapChoice {
	const ref = taskRef(view);
	switch (view.state) {
		case "needs-answer":
			return { label: `Answer ${view.name}`, verb: "answer", args: `${ref} `, kind: "prefill" };
		case "stopped":
			return { label: `Decide on ${view.name}`, verb: "why", args: ref, kind: "run" };
		default:
			if (view.pullRequest && !view.pullRequest.draft) {
				return { label: `Merge PR #${view.pullRequest.number}`, verb: "merge", args: ref, kind: "prefill" };
			}
			return {
				label: `Read the proof for ${view.pullRequest ? `PR #${view.pullRequest.number}` : view.name}`,
				verb: "why",
				args: ref,
				kind: "run",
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

/** "upload-limits" of "Upload limits": how a title becomes a task's name. */
function slugOf(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
}

function glyphOf(view: TaskView): string {
	if (view.state === "needs-answer") return theme.inverse("?");
	if (view.state === "stopped") return theme.fg("error", "✗");
	return theme.fg("success", "✓");
}

/** The recap block. The summary stays in the chat; the choices go once the person dismisses them or moves on. */
export class RecapBlock implements Component {
	private selected = 0;
	private dismissed = false;

	constructor(
		private readonly host: ChatSurfaceHost,
		readonly data: RecapData,
	) {
		if (data.choices.length === 0) this.dismissed = true;
	}

	/** True while its choices are showing and take keys. */
	isOpen(): boolean {
		return !this.dismissed;
	}

	dismiss(): void {
		if (this.dismissed) return;
		this.dismissed = true;
		this.host.requestRender();
	}

	/** A key from the chat, while the prompt is empty. True when the recap took it. */
	handleKey(data: string): boolean {
		if (this.dismissed) return false;
		const count = this.data.choices.length;
		if (matchesKey(data, "escape")) {
			this.dismiss();
			return true;
		}
		if (matchesKey(data, "up")) {
			this.selected = (this.selected + count - 1) % count;
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "down")) {
			this.selected = (this.selected + 1) % count;
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "enter")) {
			void this.choose(this.selected);
			return true;
		}
		const digit = /^[1-9]$/u.test(data) ? Number(data) - 1 : -1;
		if (digit >= 0 && digit < count) {
			void this.choose(digit);
			return true;
		}
		// Any other key: the choices clear, the key goes to the prompt.
		this.dismiss();
		return false;
	}

	render(width: number): string[] {
		const data = this.data;
		const wide = width >= WIDE;
		const lines: string[] = [""];
		const counts = recapCountWords(data);
		const head = `${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", `While you were away · ${awayWords(data.awayMs, data.since, this.host.now())}`))}`;
		lines.push(counts ? `${head}   ${theme.fg("muted", counts)}` : head);
		if (data.rows.length > 0) lines.push("");
		const titleWidth = wide ? 24 : 18;
		for (const view of data.rows) {
			const row = taskRow(view, this.host.now(), clockOf);
			const label = view.pullRequest && view.state === "proven" ? `PR #${view.pullRequest.number}` : view.name;
			// A task named by its own title ("upload-limits") says it once, across both columns, as Home does.
			const once = label === view.name && slugOf(view.title) === view.name;
			const names = once
				? padTo(cutTo(view.name, NAME_COLUMN + 2 + titleWidth), NAME_COLUMN + 2 + titleWidth)
				: `${padTo(cutTo(label, NAME_COLUMN), NAME_COLUMN)}  ${padTo(cutTo(view.title, titleWidth), titleWidth)}`;
			const lead = `  ${glyphOf(view)} ${theme.fg("text", names)}  `;
			const room = width - visibleWidth(lead) - 1;
			lines.push(`${lead}${theme.fg("muted", cutTo(row.detail, room))}`);
			if (wide && view.state === "needs-answer" && view.question?.arm) {
				const indent = " ".repeat(visibleWidth(lead));
				lines.push(`${indent}${theme.fg("dim", `${view.question.arm} · parked · nothing else waits on it`)}`);
			}
		}
		const facts: string[] = [];
		if (data.used.length > 0 || data.week.length > 0) {
			const used = data.used.map((each) =>
				each.reset ? `${each.provider} reset since, now ${each.pct}%` : `${each.provider} ${each.pct}%`,
			);
			const week = data.week.map((each) => `${each.provider} ${each.pct}%`);
			facts.push(
				[
					...(used.length > 0 ? [`Used while away: ${used.join(" · ")} of 5h`] : []),
					...(week.length > 0 ? [`this week: ${week.join(" · ")}`] : []),
				].join(" · "),
			);
		}
		if (data.testsTouched !== undefined) {
			facts.push(
				data.testsTouched === 0
					? `No tests were changed to pass · every command is in ${APP_NAME} log`
					: `${data.testsTouched} existing ${data.testsTouched === 1 ? "test was" : "tests were"} changed, skipped or deleted · /why shows which · every command is in ${APP_NAME} log`,
			);
		} else if (data.rows.length > 0) {
			facts.push(`Every command is in ${APP_NAME} log`);
		}
		if (facts.length > 0) lines.push("", ...facts.map((fact) => `  ${theme.fg("dim", fact)}`));
		if (!this.dismissed) {
			lines.push("");
			for (const [index, choice] of data.choices.entries()) {
				const mark = index === this.selected ? theme.fg("accent", "❯") : " ";
				const text = `${index + 1}. ${choice.label}`;
				lines.push(`${mark} ${index === this.selected ? theme.fg("accent", text) : theme.fg("text", text)}`);
			}
			lines.push(
				"",
				`  ${theme.fg("dim", "enter choose · 1–9 pick · esc dismiss · any other key goes to the prompt")}`,
			);
		}
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {}

	private async choose(index: number): Promise<void> {
		const choice = this.data.choices[index];
		if (!choice) return;
		this.dismiss();
		if (choice.kind === "prefill") {
			this.host.setEditorText(`/${choice.verb} ${choice.args}`);
			return;
		}
		await this.host.runTaskVerb(choice.verb, choice.args);
	}
}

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
			let open: RecapBlock | undefined;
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
						open?.dismiss();
						open = new RecapBlock(host, data);
						host.appendToChat(open);
					});
			});
			const stopKeys = surface.addKeyHandler({
				id: "recap.choices",
				handle(data, context) {
					if (!open?.isOpen()) return false;
					if (!host.isLatestInChat(open) || !context.editorEmpty) {
						open.dismiss();
						return false;
					}
					return open.handleKey(data);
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
