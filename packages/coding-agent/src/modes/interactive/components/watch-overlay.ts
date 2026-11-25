/**
 * T09 · WATCHING A TASK'S LOG (`/watch`, `w`; rebuilt full screen to match the canvas, decision 12, 30 Oct 2026). The
 * task's own log (E1), numbered, as it happens, over the whole terminal:
 *
 *     watch claude · upload-limits  ⠹ Working 7m 03s · Claude 11% of 5h · esc to interrupt   1 codex   2 claude   3 relay   0 all
 *     0031  06:52  claude  Read     src/api/upload.ts, src/lib/redis.ts +3
 *     0040  07:02  relay   note     codex said done                         Checking the work… · on a clean copy
 *   › 0042  07:03  claude  Edit     src/middleware/rateLimit.ts             +22 −1
 *                 │  12    export function rateLimit(opts: Opts) {
 *                 │ 14 +    const key = `rl:${req.session.userId}`
 *     0048  07:07  claude  Bash     pnpm test tests/api                     ⠴ Running tests 14s
 *                                                                                                     □ ······ HEAD · NOW
 *     ctrl+o full transcript   alt+↑↓ move   alt+0–3 filter   esc interrupt claude   /stop   /attach claude's own screen · ctrl+] then d back
 *     › to claude      enter steer (at the next tool call) · tab queue (after this turn) · claude: enter queues to the end of this turn
 *     scriptonia main · upload-limits · watching claude                              claude 5h 33% · wk 51%  │  codex 5h 18% · wk 30%    ? keys
 *
 * - **One row per thing that happened**: its number in the log, when, who, what and its detail. Reads in a row fold into
 *   one. An agent's own command says "its own run, not Relay's check"; only Relay's checks may be green (T00). Token
 *   counts are a row of the log, never on the title (craft spec §1.6: only on request).
 * - **Filters**: 1…n each agent in start order (with Relay's own lines, which are about them), then Relay alone; 0 all.
 *   alt+digit always, a plain digit while the composer is empty. It opens on the agent still working.
 * - **The selected row unfolds its edit** inline (its first lines; ctrl+o opens the agent's whole transcript, C05).
 * - **It follows the end** while the selection is on the last row (the scrubber reads HEAD · NOW); moving up holds it.
 * - **The composer** writes to the agent watched: enter steers it at its next tool call, tab queues it after its turn,
 *   each as its harness allows (claude takes both at the end of its turn). `/stop` asks to stop it (T10), `/attach`
 *   opens its own screen (M06). Esc, with the composer empty, asks before interrupting it; `ctrl+]` then `d` goes back.
 * - It reads the log again once a second while open, and stops when closed.
 */

import { TASK_LOG_HUNK_LINES, type TaskLogEntry } from "@relay/supervisor";
import { formatCount, formatElapsed, formatSilence, matchesKey, runningGlyph, visibleWidth } from "@relay/tui";
import type { TaskLogLine } from "../../../cli/task-log.js";
import { matchTask } from "../../../cli/task-verbs.js";
import { boardOrder, taskRef } from "../../../cli/task-words.js";
import { planSharesShortWords } from "../../../core/plan-usage/words.js";
import { modelsFailingLogWords } from "../../../core/queue/models-trouble.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { askStopInChat, latestAttemptLines, workedTaskOf } from "./arm-blocks.js";
import { ArmTranscript } from "./arm-transcript.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { FullView, type LeaderAction, statusRow } from "./full-view.js";
import { CHECKING_WORK } from "./loop-words.js";
import { keyChar, LineDraft } from "./overlay-frame.js";
import type { OverlayPorts } from "./overlay-ports.js";
import { liveWord } from "./race-rows.js";
import { needYouWords } from "./status-line.js";

/**
 * One line of the per-task log (E1, `<queue>/tasks/<id>/log.jsonl`) as watch shows it: who, then what, with the exit
 * code of a command. Every kind has a line, an agent's own runs and edits included (T09 shows them; `relay log` reads
 * the queue's coarser run log until E1's log is everywhere).
 */
export function watchLineOf(entry: TaskLogEntry): TaskLogLine {
	const base = { at: entry.at, taskId: entry.taskId, ...(entry.actor === "relay" ? {} : { who: entry.actor }) };
	const about = entry.about ? `${entry.about} · ` : "";
	switch (entry.kind) {
		case "state": {
			const words = entry.phase === "said-done" ? `said done · ${CHECKING_WORK}` : (entry.phase ?? entry.state);
			return { ...base, text: `${words}${entry.reason ? ` · ${entry.reason}` : ""}` };
		}
		case "start":
			return { ...base, text: `started · ${entry.model}${entry.sandbox ? ` · sandbox ${entry.sandbox}` : ""}` };
		case "run": {
			const summary = entry.summary ? ` · ${entry.summary}` : "";
			const clean = entry.clean ? " · on a clean copy" : "";
			return {
				...base,
				text: `${entry.clean ? "Check" : "Bash"}  ${entry.command}${summary}${clean}`,
				exit: entry.timedOut ? null : entry.exitCode,
			};
		}
		case "edit": {
			const verb = entry.deleted ? "Delete" : entry.write ? "Write" : "Edit";
			const size = `${entry.added ? ` +${entry.added}` : ""}${entry.removed ? ` −${entry.removed}` : ""}`;
			return { ...base, text: `${verb}  ${entry.path}${size}` };
		}
		case "plan":
			return { ...base, text: `plan ${entry.index}/${entry.of} · ${entry.text}` };
		case "read":
			return { ...base, text: `Read  ${entry.path}${entry.lines === undefined ? "" : ` · ${entry.lines} lines`}` };
		case "search":
			return {
				...base,
				text: `Grep  "${entry.pattern}"${entry.matches === undefined ? "" : ` · ${entry.matches} matches`}`,
			};
		case "think":
			return { ...base, text: `think "${entry.text}"` };
		case "tool":
			return { ...base, text: `${entry.verb}  ${entry.target}` };
		case "tokens":
			return { ...base, text: `${formatCount(entry.tokens)} tokens` };
		case "stall":
			return { ...base, text: `no output for ${Math.round(entry.quietMs / 1000)}s` };
		case "active":
			return { ...base, text: "working again" };
		case "models-failing":
			return { ...base, text: `${modelsFailingLogWords(entry)}` };
		case "models-answering":
			return { ...base, text: "working again" };
		case "said":
			return { ...base, text: `said done · ${CHECKING_WORK} · on a clean copy` };
		case "check": {
			const mark = entry.passed === true ? "✓" : entry.passed === false ? "✗" : "○";
			return { ...base, text: `${about}${mark} ${entry.name}${entry.detail ? ` · ${entry.detail}` : ""}` };
		}
		case "verdict":
			return {
				...base,
				text:
					entry.verdict === "proven"
						? `${about}✓ tests pass${entry.requirements ? ` · ${entry.requirements}` : ""}`
						: `${about}✗ checks failed${entry.failed?.length ? ` · ${entry.failed.join(", ")}` : ""}`,
			};
		case "ended":
			return { ...base, text: `ended · ${entry.ending}${entry.why ? ` · ${entry.why}` : ""}` };
		case "question":
			return { ...base, text: `asks: ${entry.text}` };
		case "answer":
			return { ...base, who: "you", text: `answered: ${entry.text}` };
		case "closed":
			// E7 (D-108): the question closed unanswered (another attempt proven first, or nobody answered in time).
			return { ...base, text: `question closed · ${entry.reason}` };
	}
}

/** How often the view reads the log again while it is open. */
export const WATCH_REFRESH_MS = 1000;
/** The selected edit unfolds this many of its lines. */
export const WATCH_HUNK_LINES = 4;

/** Drafts typed in the composer and left with Esc, by task id, for the next time it is watched. */
const drafts = new Map<string, string>();

/** The task `/watch` opens with no task named: the first one being worked, else the most urgent on the board. */
export function defaultWatchTask(views: readonly TaskView[]): TaskView | undefined {
	const ordered = boardOrder(views);
	return (
		ordered.find((view) => view.state === "running" || view.state === "needs-answer" || view.state === "waiting") ??
		ordered[0]
	);
}

/** The filters: each agent in start order, then "relay". Filter 0 is all of them. */
export function watchFilters(view: TaskView | undefined, lines: readonly { who?: string }[]): string[] {
	const names = view ? view.arms.map((arm) => arm.name) : [];
	for (const line of lines) {
		const who = line.who ?? "relay";
		if (who !== "relay" && who !== "you" && !names.includes(who)) names.push(who);
	}
	return [...names.filter((name) => name !== "relay").slice(0, 8), "relay"];
}

/** One row of the watch view. */
export interface WatchRow {
	seq: number;
	at: number;
	who: string;
	verb: string;
	target: string;
	detail?: string;
	/** How the detail is drawn: an agent's claim is quiet; Relay's ✓ is green. */
	mark?: "proven" | "failed" | "live";
	/** Relay's own rows, the agent's latest plan step and what it is doing now read brighter. */
	bright: boolean;
	hunk?: { start: number; lines: string[] };
	/** The whole change, for "⋯ 18 more lines". */
	changed?: number;
}

/** The log's lines as watch rows: reads in a row by one agent fold into one; a call still running is the last row. */
export function watchRows(entries: readonly TaskLogEntry[], now: number): WatchRow[] {
	const rows: Array<WatchRow & { paths?: string[] }> = [];
	const latestPlan = new Map<string, number>();
	const live = new Map<string, TaskLogEntry & { kind: "tool" }>();
	for (const entry of entries) {
		if (entry.kind === "plan") latestPlan.set(entry.actor, entry.seq);
		if (entry.kind === "tool") live.set(entry.actor, entry);
		else if (entry.kind === "run" || entry.kind === "edit" || entry.kind === "read" || entry.kind === "search") {
			live.delete(entry.actor);
		}
	}
	const base = (entry: TaskLogEntry) => ({ seq: entry.seq, at: entry.at, who: entry.actor });
	for (const entry of entries) {
		const last = rows.at(-1);
		switch (entry.kind) {
			case "read": {
				const paths = entry.paths ?? [entry.path];
				if (last && last.verb === "Read" && last.who === entry.actor && last.paths) {
					last.paths.push(...paths);
					last.target = foldPaths(last.paths);
					continue;
				}
				rows.push({ ...base(entry), verb: "Read", target: foldPaths(paths), bright: false, paths: [...paths] });
				continue;
			}
			case "search": {
				const where = entry.paths?.length ? ` in ${foldPaths(entry.paths, 1)}` : "";
				rows.push({
					...base(entry),
					verb: "Grep",
					target: `"${entry.pattern}"${where}`,
					...(entry.matches === undefined ? {} : { detail: `${entry.matches} matches` }),
					bright: false,
				});
				continue;
			}
			case "plan":
				rows.push({
					...base(entry),
					verb: "plan",
					target: `${entry.index}/${entry.of} · ${entry.text}`,
					bright: latestPlan.get(entry.actor) === entry.seq,
				});
				continue;
			case "edit": {
				const verb = entry.deleted ? "Delete" : entry.write ? "Write" : "Edit";
				const size = [entry.added === undefined ? "" : `+${entry.added}`, entry.removed ? `−${entry.removed}` : ""]
					.filter(Boolean)
					.join(" ");
				rows.push({
					...base(entry),
					verb,
					target: entry.path,
					...(size ? { detail: size } : {}),
					bright: false,
					...(entry.hunk ? { hunk: entry.hunk } : {}),
					changed: (entry.added ?? 0) + (entry.removed ?? 0),
				});
				continue;
			}
			case "run":
				if (entry.clean) {
					rows.push({
						...base(entry),
						who: "relay",
						verb: "check",
						target: entry.command,
						detail: entry.exitCode === 0 ? "✓ exit 0 on a clean copy" : `✗ exit ${entry.exitCode ?? "?"}`,
						mark: entry.exitCode === 0 ? "proven" : "failed",
						bright: true,
					});
					continue;
				}
				rows.push({
					...base(entry),
					verb: "Bash",
					target: entry.command,
					detail: entry.timedOut
						? "timed out · its own run, not Relay's check"
						: `exit ${entry.exitCode ?? "?"} · its own run, not Relay's check`,
					bright: false,
				});
				continue;
			case "think":
				rows.push({ ...base(entry), verb: "think", target: `"${entry.text.split("\n")[0]}"`, bright: false });
				continue;
			case "tool": {
				if (live.get(entry.actor) !== entry) continue;
				rows.push({
					...base(entry),
					verb: entry.verb,
					target: entry.target,
					detail: `${liveWord({ kind: "tool", at: entry.at, verb: entry.verb, target: entry.target })} ${formatElapsed(now - entry.at)}`,
					mark: "live",
					bright: true,
				});
				continue;
			}
			case "said":
				rows.push({
					...base(entry),
					who: "relay",
					verb: "note",
					target: `${entry.actor === "relay" ? "Relay's agent" : entry.actor} said done`,
					detail: `${CHECKING_WORK} · on a clean copy`,
					bright: true,
				});
				continue;
			case "check": {
				const reproduce = /^reproduce$/iu.test(entry.name);
				rows.push({
					...base(entry),
					who: "relay",
					verb: reproduce ? "reproduce" : "check",
					target: reproduce
						? (entry.detail ?? entry.name)
						: `${entry.about ? `${entry.about} · ` : ""}${entry.name}`,
					detail:
						entry.passed === true
							? reproduce
								? "✓ the task is real"
								: `✓ ${entry.detail ?? "passed"}`
							: entry.passed === false
								? `✗ ${entry.detail ?? "failed"}`
								: "○ could not run",
					...(entry.passed === true
						? { mark: "proven" as const }
						: entry.passed === false
							? { mark: "failed" as const }
							: {}),
					bright: true,
				});
				continue;
			}
			case "verdict":
				rows.push({
					...base(entry),
					who: "relay",
					verb: "verdict",
					target: `${entry.about ?? "the work"} ${entry.verdict === "proven" ? "tests pass" : "checks failed"}`,
					detail:
						entry.verdict === "proven"
							? `✓ ${entry.requirements ?? ""}`.trim()
							: `✗ ${(entry.failed ?? []).join(", ")}`.trim(),
					mark: entry.verdict === "proven" ? "proven" : "failed",
					bright: true,
				});
				continue;
			case "start":
				rows.push({
					...base(entry),
					verb: "start",
					target: `${entry.model}${entry.sandbox ? ` · sandbox ${entry.sandbox}` : ""}`,
					bright: false,
				});
				continue;
			case "stall":
				rows.push({
					...base(entry),
					verb: "quiet",
					target: `no output for ${formatSilence(entry.quietMs)}`,
					bright: false,
				});
				continue;
			case "models-failing":
				rows.push({ ...base(entry), verb: "wait", target: modelsFailingLogWords(entry), bright: true });
				continue;
			case "state":
				// The attempt's own start is the title's "Working"; a row says only what changed after it.
				if (entry.state === "running" && !entry.phase && !entry.reason) continue;
				rows.push({
					...base(entry),
					verb: "state",
					target: `${entry.phase ?? entry.state}${entry.reason ? ` · ${entry.reason}` : ""}`,
					bright: true,
				});
				continue;
			case "ended":
				rows.push({
					...base(entry),
					verb: "ended",
					target: `${entry.ending}${entry.why ? ` · ${entry.why}` : ""}`,
					bright: false,
				});
				continue;
			case "question":
				rows.push({ ...base(entry), verb: "asks", target: `"${entry.text}"`, bright: true });
				continue;
			case "answer":
				rows.push({ ...base(entry), who: "you", verb: "answer", target: `"${entry.text}"`, bright: true });
				continue;
			case "closed":
				rows.push({ ...base(entry), verb: "closed", target: entry.reason, bright: false });
				continue;
			default:
				continue;
		}
	}
	return rows.map((row) => {
		const { paths: _paths, ...rest } = row as WatchRow & { paths?: string[] };
		return rest;
	});
}

/** How many lines an edit changed: its hunk's, or more when the log kept only the first `TASK_LOG_HUNK_LINES`. */
export function hunkTotal(hunk: { lines: readonly string[] }, changed: number | undefined): number {
	return hunk.lines.length < TASK_LOG_HUNK_LINES ? hunk.lines.length : Math.max(hunk.lines.length, changed ?? 0);
}

/** "a, b +3": the first two of several paths, and how many more. */
function foldPaths(paths: readonly string[], keep = 2): string {
	if (paths.length <= keep) return paths.join(", ");
	return `${paths.slice(0, keep).join(", ")} +${paths.length - keep}`;
}

/** "07:03", local time. */
function clock(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function pad(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export interface WatchOverlayOptions {
	host: ChatSurfaceHost;
	ports: OverlayPorts;
	taskId: string;
	/** Tests drive the refresh themselves. */
	refreshMs?: number;
	/** The shared clock's tick, for the moving cells. */
	tick?: () => number;
}

export class WatchOverlay extends FullView {
	private readonly ports: OverlayPorts;
	private readonly taskId: string;
	private entries: TaskLogEntry[] = [];
	/** The queue's coarser run log, for a task with no log of its own. */
	private lines: TaskLogLine[] = [];
	private loaded = false;
	/** "" is all; else one agent's name, or "relay". */
	private filter: string | undefined;
	private selected = 0;
	private following = true;
	private readonly draft: LineDraft;
	private notice: string | undefined;
	private asking = false;
	private timer: NodeJS.Timeout | undefined;
	private readonly refreshMs: number;

	constructor(options: WatchOverlayOptions) {
		super(options.host);
		this.ports = options.ports;
		this.taskId = options.taskId;
		this.draft = new LineDraft(drafts.get(options.taskId) ?? "");
		this.refreshMs = options.refreshMs ?? WATCH_REFRESH_MS;
		this.tickOf = options.tick ?? (() => 0);
	}

	private readonly tickOf: () => number;

	/** The task as the board last read it. */
	view(): TaskView | undefined {
		const board = this.ports.board();
		return board ? matchTask(board.views, this.taskId) : undefined;
	}

	/** The filter on now: an agent, "relay", or "" for all. */
	filterOn(): string {
		if (this.filter !== undefined) return this.filter;
		const working = this.view()?.arms.find(
			(arm) => !arm.ended && arm.phase !== "said-done" && arm.phase !== "verifying",
		);
		return working?.name ?? "";
	}

	/** Reads the log again; the selection follows the end while it is on the last row. */
	async refresh(): Promise<void> {
		try {
			const entries = this.ports.taskLog ? await this.ports.taskLog(this.taskId) : [];
			this.entries = latestAttemptLines(entries, this.taskId);
			if (this.entries.length === 0) this.lines = await this.ports.logLines(this.taskId);
		} catch {
			// The log being rewritten mid-read is retried on the next tick.
		}
		this.loaded = true;
		if (this.following) this.selected = Math.max(0, this.shown().length - 1);
		this.host.requestRender();
	}

	protected override opened(): void {
		void this.refresh();
		if (this.refreshMs > 0) {
			this.timer = setInterval(() => void this.refresh(), this.refreshMs);
			this.timer.unref?.();
		}
	}

	protected override closing(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		if (this.draft.text.trim()) drafts.set(this.taskId, this.draft.text);
		else drafts.delete(this.taskId);
	}

	/** The rows the filter lets through: an agent's own, with Relay's; Relay's alone; or all. */
	shown(): WatchRow[] {
		const rows: WatchRow[] =
			this.entries.length > 0
				? watchRows(this.entries, this.host.now())
				: this.lines.map((line, index) => ({
						seq: index + 1,
						at: line.at,
						who: line.who ?? "relay",
						verb: "",
						target: line.text,
						bright: (line.who ?? "relay") === "relay",
					}));
		const filter = this.filterOn();
		if (filter === "") return rows;
		if (filter === "relay") return rows.filter((row) => row.who === "relay");
		return rows.filter((row) => row.who === filter || row.who === "relay");
	}

	private watched(): string | undefined {
		const filter = this.filterOn();
		return filter && filter !== "relay" ? filter : undefined;
	}

	protected top(width: number): string[] {
		const view = this.view();
		const watched = this.watched();
		const name = view?.name ?? this.taskId;
		const head = watched
			? `${theme.bold(theme.fg("text", `watch ${watched}`))} ${theme.fg("muted", `· ${name}`)}`
			: theme.bold(theme.fg("text", `watch ${name}`));
		const state = view ? this.stateWords(view, watched) : { word: "", tail: "" };
		const filters = [
			...watchFilters(
				view,
				this.entries.map((entry) => ({ who: entry.actor })),
			),
			"",
		];
		const on = this.filterOn();
		const chips = filters.map(
			(filter, index) => `${filter === "" ? 0 : index + 1} ${filter === "" ? "all" : filter}`,
		);
		const active = filters.indexOf(on);
		let strip = "";
		chips.forEach((chip, index) => {
			const before = index === 0 ? "" : index === active || index - 1 === active ? "  " : "   ";
			strip += theme.fg("muted", before);
			strip += index === active ? theme.inverse(` ${chip} `) : theme.fg("muted", chip);
		});
		const title = `${head}  ${theme.fg("text", state.word)}${theme.fg("muted", state.tail)}${theme.fg("muted", "   ")}${strip}`;
		return [title, theme.fg("muted", "─".repeat(Math.max(0, width - 9)))];
	}

	/** "⠹ Working 7m 03s" and " · Claude 11% of 5h · esc to interrupt": no token count (§1.6), the log rows have it. */
	private stateWords(view: TaskView, watched: string | undefined): { word: string; tail: string } {
		const now = this.host.now();
		const arms = watched ? view.arms.filter((arm) => arm.name === watched) : view.arms;
		const usage = planSharesShortWords(
			arms
				.filter((arm) => arm.usage5hPct !== undefined)
				.map((arm) => [arm.plan?.provider ?? arm.name, arm.usage5hPct ?? 0] as const),
		);
		const tail = usage ? [usage] : [];
		const elapsed = view.times.startedAt === undefined ? "" : ` ${formatElapsed(now - view.times.startedAt)}`;
		if (view.state === "running" || view.state === "needs-answer") {
			const glyph = runningGlyph(this.tickOf(), { offset: 2 });
			return { word: `${glyph} Working${elapsed}`, tail: ` · ${[...tail, "esc to interrupt"].join(" · ")}` };
		}
		return { word: view.state, tail: tail.length > 0 ? ` · ${tail.join(" · ")}` : "" };
	}

	protected body(width: number, height: number): string[] {
		if (!this.loaded) return [theme.fg("muted", "Reading the log…")];
		const rows = this.shown();
		if (rows.length === 0) return [theme.fg("muted", "Nothing has happened on this task yet.")];
		this.selected = Math.min(this.selected, rows.length - 1);
		const drawn: string[] = [];
		let selectedAt = 0;
		rows.forEach((row, index) => {
			const selected = index === this.selected;
			if (selected) selectedAt = drawn.length;
			drawn.push(this.row(row, selected, width));
			if (selected && row.hunk) drawn.push(...this.hunk(row));
		});
		// The scrubber: the log runs from the selection (□) to its head, which is now.
		drawn.push(`${" ".repeat(Math.max(0, width - 37))}${theme.fg("muted", "□ ······ HEAD · NOW")}`);
		// Keep the selected row in view; the end when following.
		const room = Math.max(1, height);
		if (drawn.length <= room) return drawn;
		const start = this.following
			? drawn.length - room
			: Math.min(Math.max(0, selectedAt - Math.floor(room / 2)), drawn.length - room);
		return drawn.slice(start, start + room);
	}

	private row(row: WatchRow, selected: boolean, width: number): string {
		const colour = row.bright || selected ? "text" : "muted";
		const verbWidth = Math.max(9, visibleWidth(row.verb) + 1);
		const left = `${String(row.seq).padStart(4, "0")}  ${clock(row.at)}  ${pad(row.who, 8)}${pad(row.verb, verbWidth)}${pad(row.target, 40)}`;
		let detail = "";
		if (row.detail) {
			if (row.mark === "proven") detail = `${theme.fg("success", "✓")}${theme.fg("muted", row.detail.slice(1))}`;
			else if (row.mark === "failed") detail = `${theme.fg("error", "✗")}${theme.fg("muted", row.detail.slice(1))}`;
			else if (row.mark === "live") {
				detail = `${theme.fg("text", runningGlyph(this.tickOf(), { offset: 5 }))} ${theme.fg("muted", row.detail)}`;
			} else detail = theme.fg(row.bright && row.verb !== "note" ? "text" : "muted", row.detail);
		}
		if (selected) {
			const line = `› ${left}${row.detail ?? ""}`;
			return theme.bg("selectedBg", theme.fg("text", pad(line, Math.min(width, Math.max(visibleWidth(line), 118)))));
		}
		return `${theme.fg(colour, left)}${detail}`;
	}

	/** The selected edit's first lines, under it: context "│  12    code", a change "│ 14 +    code". */
	private hunk(row: WatchRow): string[] {
		const hunk = row.hunk!;
		const indent = " ".repeat(12);
		const bar = theme.fg("muted", "│");
		let line = hunk.start;
		const out: string[] = [];
		for (const text of hunk.lines.slice(0, WATCH_HUNK_LINES)) {
			const sign = text[0];
			const number = String(line);
			if (sign !== "-") line += 1;
			if (sign === " ") {
				out.push(`${indent}${bar}  ${theme.fg("text", `${number}   ${text}`)}`);
				continue;
			}
			const colour = sign === "+" ? "success" : "error";
			const band = `${number} ${theme.fg(colour, sign ?? "")}${text.slice(1)}`;
			out.push(
				`${indent}${bar} ${theme.bg(sign === "+" ? "toolDiffAddedBg" : "toolDiffRemovedBg", theme.fg("text", pad(band, 76)))}`,
			);
		}
		const more = hunkTotal(hunk, row.changed) - Math.min(WATCH_HUNK_LINES, hunk.lines.length);
		if (more > 0) out.push(`${indent}${bar}${theme.fg("muted", `  ⋯ ${more} more lines · ctrl+o full transcript`)}`);
		return out;
	}

	protected bottom(width: number): string[] {
		const view = this.view();
		const watched = this.watched();
		const key = (label: string, verb: string) => `${theme.fg("text", label)} ${theme.fg("muted", verb)}`;
		const filters = watchFilters(
			view,
			this.entries.map((entry) => ({ who: entry.actor })),
		).length;
		const keys = [
			key("ctrl+o", "full transcript"),
			key("alt+↑↓", "move"),
			key(`alt+0–${filters}`, "filter"),
			watched ? key("esc", `interrupt ${watched}`) : key("esc", "back"),
			watched
				? `${theme.fg("text", "/stop   /attach")} ${theme.fg("muted", `${watched}'s own screen · ctrl+] then d back`)}`
				: theme.fg("muted", "ctrl+] then d back"),
		].join("   ");
		const to = watched ?? view?.name ?? "this task";
		const said = this.asking
			? `${theme.bold(theme.fg("text", `? Stop ${watched}?`))}   ${key("y", "stop")}   ${key("N", "keep running")}   ${key("esc", "cancel")}`
			: this.notice
				? this.notice
				: `${theme.fg("text", "› ")}${theme.fg("muted", `to ${to}`)}  ${this.draft.text ? theme.fg("text", this.draft.text) : ""}${theme.inverse(" ")}   ${theme.fg("text", "enter")} ${theme.fg("muted", "steer (at the next tool call) · ")}${theme.fg("text", "tab")} ${theme.fg("muted", "queue (after this turn)")}${watched === "claude" ? `${theme.fg("muted", " · ")}${theme.fg("text", "claude: enter queues to the end of this turn")}` : ""}`;
		const board = this.host.board();
		// The needs-you count as everywhere else: its number inverse, "1 needs you", "3 need you", and hidden at 0
		// (design spec K17, 1 Nov 2026; the canvas's T09 says "0 need you").
		const needs = needYouWords(board);
		const left = `${theme.fg("text", board?.repo ?? "")} ${theme.fg(
			"muted",
			[this.host.branch?.(), view?.name, watched ? `watching ${watched}` : "watching"].filter(Boolean).join(" · "),
		)}${needs ? `${theme.fg("muted", " · ")}${needs}` : ""}`;
		return [
			keys,
			theme.fg("dim", "─".repeat(width)),
			said,
			theme.fg("dim", "─".repeat(width)),
			statusRow(this.host, left, width),
		];
	}

	protected key(data: string): boolean {
		const rows = this.shown();
		const last = Math.max(0, rows.length - 1);
		const move = (to: number) => {
			this.selected = Math.max(0, Math.min(last, to));
			this.following = this.selected === last;
		};
		if (this.asking) {
			this.asking = false;
			const view = this.view();
			const watched = this.watched();
			if ((data === "y" || data === "Y") && view && watched) {
				void this.host.runTaskVerb("stop", `${taskRef(view)} ${watched}`);
				return true;
			}
			// N, ↵ and esc keep it running; any other key was typing, and goes on to the composer.
			if (data === "n" || data === "N" || matchesKey(data, "enter") || matchesKey(data, "escape")) return true;
		}
		if (matchesKey(data, "up") || matchesKey(data, "alt+up")) {
			move(this.selected - 1);
			return true;
		}
		if (matchesKey(data, "down") || matchesKey(data, "alt+down")) {
			move(this.selected + 1);
			return true;
		}
		if (matchesKey(data, "end")) {
			this.following = true;
			this.selected = last;
			return true;
		}
		if (matchesKey(data, "ctrl+o")) {
			// C05: the watched agent's whole transcript, over this view; closing it comes back here.
			const view = this.view();
			if (!view) return true;
			const worked = workedTaskOf(view, this.entries);
			const tab = Math.max(
				0,
				worked.arms.findIndex((activity) => activity.arm.name === this.watched()),
			);
			new ArmTranscript({ host: this.host, task: () => worked, tab, tick: this.tickOf }).open();
			return true;
		}
		const alt = data.length === 2 && data.startsWith("\x1b") ? data[1] : undefined;
		const digit = alt && /^[0-9]$/u.test(alt) ? alt : this.draft.text === "" ? keyChar(data) : undefined;
		if (digit !== undefined && /^[0-9]$/u.test(digit)) {
			const filters = watchFilters(
				this.view(),
				this.entries.map((entry) => ({ who: entry.actor })),
			);
			const index = Number(digit);
			if (index === 0) this.filter = "";
			else if (index <= filters.length) this.filter = filters[index - 1]!;
			else return true;
			this.following = true;
			this.selected = Math.max(0, this.shown().length - 1);
			return true;
		}
		if (matchesKey(data, "escape")) {
			if (this.draft.text) {
				this.draft.clear();
				return true;
			}
			const view = this.view();
			if (this.watched() && view && (view.state === "running" || view.state === "needs-answer")) {
				this.asking = true;
				return true;
			}
			return false;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "tab")) {
			void this.send();
			return true;
		}
		if (this.draft.handle(data)) {
			this.notice = undefined;
			return true;
		}
		return false;
	}

	protected override leader(action: LeaderAction): void {
		if (action === "stop" && this.watched()) {
			this.asking = true;
			return;
		}
		super.leader(action);
	}

	/** M06: the agent's own screen in a PTY, the chat handed over until it detaches; or why not, on the status row. */
	private async attach(view: TaskView, agent: string): Promise<void> {
		const { attachTaskAgent, attachRefusal, bunPty } = await import("../../../cli/attach-agent.js");
		const arm = view.arms.find((each) => each.name === agent);
		const early = attachRefusal({
			task: view.name,
			agent,
			running: !!arm && !arm.ended && (view.state === "running" || view.state === "needs-answer"),
			copy: "unchecked",
			pty: bunPty() !== undefined,
		});
		if (early || !this.host.handOver) {
			this.notice = theme.fg("muted", early ?? `relay attach ${view.name} ${agent} opens its screen from a shell.`);
			this.host.requestRender();
			return;
		}
		const attached = await this.host.handOver(() => attachTaskAgent(view.name, agent, this.host.cwd()));
		if ("refused" in attached) this.notice = theme.fg("muted", attached.refused);
		this.host.requestRender();
	}

	/** Sends the composer's words: `/stop` and `/attach` act on the agent; anything else goes to the task. */
	async send(): Promise<void> {
		const text = this.draft.text.trim();
		const view = this.view();
		if (!text) return;
		if (!view) {
			this.notice = theme.fg("warning", "This task is no longer on the board, so there is nothing to send it to.");
			return;
		}
		const watched = this.watched();
		if ((text === "/stop" || text.startsWith("/stop ")) && watched) {
			this.draft.clear();
			// T10: the chat asks which agent, the watched one chosen, and says what stopping keeps ("/stop codex" picks
			// codex). Without the chat's question, this view asks about the watched agent itself.
			const named = text
				.split(/\s+/u)
				.slice(1)
				.find((word) => view.arms.some((arm) => arm.name === word));
			if (askStopInChat(view.id, named ?? watched)) {
				this.close();
				return;
			}
			this.asking = true;
			return;
		}
		if (text === "/attach" && watched) {
			this.draft.clear();
			await this.attach(view, watched);
			return;
		}
		try {
			const sent = await this.ports.send(view, text);
			this.draft.clear();
			drafts.delete(this.taskId);
			this.notice = theme.fg("muted", sent.said);
		} catch (error) {
			this.notice = theme.fg("warning", error instanceof Error ? error.message : String(error));
		} finally {
			this.host.requestRender();
		}
	}
}
