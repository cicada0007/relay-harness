/**
 * T09 · WATCHING A TASK'S LOG (`/watch`, `w`; wave 2 of the redesign, C-f, 30 Oct 2026). An Esc overlay over the chat
 * with the task's own log (E1's per-task log, through `relay log`'s port), as it happens:
 *
 *     watch upload-limits  ⠹ Working 7m 03s · 31.2k tok · claude 11% of 5h       1 codex   2 claude   3 relay   0 all
 *     ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
 *     0039  07:01  claude  Bash pnpm typecheck                                       exit 0
 *     0040  07:02  relay   codex said done · not verified yet
 *   › 0042  07:03  claude  Edit src/middleware/rateLimit.ts
 *     ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
 *     › to upload-limits  use the existing redis client
 *     enter send · each agent reads it when its turn ends   ↑↓ move   0–3 filter   end follow   esc back to the chat
 *
 * - **Numbered lines**, one per thing that happened; who did it, then what. An exit code is only coloured on Relay's
 *   own commands (green only ever comes from Relay's checks, T00).
 * - **Filters**: 1…n each agent in start order, then Relay's own lines; 0 all. Digits filter only while the composer
 *   is empty, so a number can still be typed into it.
 * - **It follows the end** while the selection is on the last line; moving up holds the place, End follows again.
 * - **The composer** sends through the existing steer verb (`task-follow-up.ts`): Claude Code and Codex cannot be
 *   steered mid-turn, so each reads it as one more round when its current turn ends, and the hint says so (M04: never
 *   interrupt to fake a steer). A stopped task takes it as `relay retry`'s note instead. Esc keeps the draft for the
 *   next time this task is watched.
 * - It reads the log again once a second while open, and stops when closed. Under reduced motion the running glyph is
 *   a still ●; nothing else moves.
 */

import type { TaskLogEntry } from "@relay/supervisor";
import { formatCount, formatElapsed, matchesKey, runningGlyph, visibleWidth } from "@relay/tui";
import type { TaskLogLine } from "../../../cli/task-log.js";
import { matchTask } from "../../../cli/task-verbs.js";
import { boardOrder } from "../../../cli/task-words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { bodyRows, EscOverlay, frame, hints, keyChar, LineDraft, overlayHeight, scrollTop } from "./overlay-frame.js";
import type { OverlayPorts } from "./overlay-ports.js";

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
			const words = entry.phase === "said-done" ? "said done · not verified yet" : (entry.phase ?? entry.state);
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
			return { ...base, text: `${formatCount(entry.tokens)} tok` };
		case "stall":
			return { ...base, text: `no output for ${Math.round(entry.quietMs / 1000)}s` };
		case "active":
			return { ...base, text: "working again" };
		case "said":
			return { ...base, text: "said done · not verified yet · Relay checks it on a clean copy" };
		case "check": {
			const mark = entry.passed === true ? "✓" : entry.passed === false ? "✗" : "○";
			return { ...base, text: `${about}${mark} ${entry.name}${entry.detail ? ` · ${entry.detail}` : ""}` };
		}
		case "verdict":
			return {
				...base,
				text:
					entry.verdict === "proven"
						? `${about}proven ✓${entry.level ? ` ${entry.level}` : ""}${entry.requirements ? ` · ${entry.requirements}` : ""}`
						: `${about}proof failed ✗${entry.failed?.length ? ` · ${entry.failed.join(", ")}` : ""}`,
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

/** How often the overlay reads the log again while it is open. */
export const WATCH_REFRESH_MS = 1000;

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

/** Who a line is by, as filters name them: an agent, or "relay" for Relay's own lines. */
function whoOf(line: TaskLogLine): string {
	return line.who ?? "relay";
}

/** The filters: each agent in start order, then "relay". Filter 0 is all of them. */
export function watchFilters(view: TaskView | undefined, lines: readonly TaskLogLine[]): string[] {
	const names = view ? view.arms.map((arm) => arm.name) : [];
	for (const line of lines) {
		const who = whoOf(line);
		if (who !== "relay" && who !== "you" && !names.includes(who)) names.push(who);
	}
	return [...names.filter((name) => name !== "relay").slice(0, 8), "relay"];
}

export interface WatchOverlayOptions {
	host: ChatSurfaceHost;
	ports: OverlayPorts;
	taskId: string;
	/** Tests drive the refresh themselves. */
	refreshMs?: number;
}

export class WatchOverlay extends EscOverlay {
	private readonly ports: OverlayPorts;
	private readonly taskId: string;
	private lines: TaskLogLine[] = [];
	private loaded = false;
	/** "" is all; else one agent's name, or "relay". */
	private filter = "";
	private selected = 0;
	private top = 0;
	private following = true;
	private readonly draft: LineDraft;
	private notice: string | undefined;
	private sending = false;
	private timer: NodeJS.Timeout | undefined;
	private ticks = 0;
	private readonly refreshMs: number;

	constructor(options: WatchOverlayOptions) {
		super(options.host);
		this.ports = options.ports;
		this.taskId = options.taskId;
		this.draft = new LineDraft(drafts.get(options.taskId) ?? "");
		this.refreshMs = options.refreshMs ?? WATCH_REFRESH_MS;
	}

	/** The task as the board last read it. */
	view(): TaskView | undefined {
		const board = this.ports.board();
		return board ? matchTask(board.views, this.taskId) : undefined;
	}

	/** Reads the log again; the selection follows the end while it is on the last line. */
	async refresh(): Promise<void> {
		try {
			const lines = await this.ports.logLines(this.taskId);
			this.lines = lines;
		} catch {
			// The log being rewritten mid-read is retried on the next tick.
		}
		this.loaded = true;
		this.ticks += 1;
		if (this.following) this.selected = Math.max(0, this.shown().length - 1);
		this.host.requestRender();
	}

	protected override onOpen(): void {
		void this.refresh();
		if (this.refreshMs > 0) {
			this.timer = setInterval(() => void this.refresh(), this.refreshMs);
			this.timer.unref?.();
		}
	}

	protected override onClose(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		if (this.draft.text.trim()) drafts.set(this.taskId, this.draft.text);
		else drafts.delete(this.taskId);
	}

	/** The lines the filter lets through, each with its number in the whole log. */
	shown(): Array<{ number: number; line: TaskLogLine }> {
		return this.lines
			.map((line, index) => ({ number: index + 1, line }))
			.filter(({ line }) => this.filter === "" || whoOf(line) === this.filter);
	}

	protected handleKey(data: string): boolean {
		const shown = this.shown();
		const last = Math.max(0, shown.length - 1);
		const move = (to: number) => {
			this.selected = Math.max(0, Math.min(last, to));
			this.following = this.selected === last;
		};
		if (matchesKey(data, "up") || matchesKey(data, "alt+up")) {
			move(this.selected - 1);
			return true;
		}
		if (matchesKey(data, "down") || matchesKey(data, "alt+down")) {
			move(this.selected + 1);
			return true;
		}
		if (matchesKey(data, "pageUp")) {
			move(this.selected - this.pageRows());
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			move(this.selected + this.pageRows());
			return true;
		}
		if (matchesKey(data, "home")) {
			move(0);
			return true;
		}
		if (matchesKey(data, "end")) {
			this.following = true;
			this.selected = last;
			return true;
		}
		if (matchesKey(data, "enter")) {
			void this.send();
			return true;
		}
		const char = keyChar(data);
		if (char !== undefined && /^[0-9]$/u.test(char) && this.draft.text === "") {
			const filters = watchFilters(this.view(), this.lines);
			const index = Number(char);
			if (index === 0) this.filter = "";
			else if (index <= filters.length) this.filter = filters[index - 1]!;
			else return true;
			this.following = true;
			this.selected = Math.max(0, this.shown().length - 1);
			return true;
		}
		if (this.draft.handle(data)) {
			this.notice = undefined;
			return true;
		}
		return false;
	}

	/** Sends the composer's text to the task through the steer (or retry) verb, and says what happened. */
	async send(): Promise<void> {
		const text = this.draft.text.trim();
		const view = this.view();
		if (!text || this.sending) return;
		if (!view) {
			this.notice = theme.fg("warning", "This task is no longer on the board, so there is nothing to send it to.");
			return;
		}
		this.sending = true;
		try {
			const sent = await this.ports.send(view, text);
			this.draft.clear();
			drafts.delete(this.taskId);
			this.notice = theme.fg("muted", sent.said);
		} catch (error) {
			this.notice = theme.fg("warning", error instanceof Error ? error.message : String(error));
		} finally {
			this.sending = false;
			this.host.requestRender();
		}
	}

	private pageRows(): number {
		return Math.max(1, bodyRows(overlayHeight(this.host), 2) - 1);
	}

	render(width: number): string[] {
		const view = this.view();
		const height = overlayHeight(this.host);
		const rows = bodyRows(height, 2);
		const shown = this.shown();
		this.selected = Math.min(this.selected, Math.max(0, shown.length - 1));
		this.top = scrollTop(this.top, this.selected, rows, shown.length);
		const wide = width >= 100;
		const body: string[] = [];
		if (!this.loaded) body.push(theme.fg("dim", "  Reading the log…"));
		else if (shown.length === 0) {
			body.push(
				theme.fg(
					"dim",
					this.lines.length === 0
						? "  Nothing has happened on this task yet."
						: `  No lines from ${this.filter} yet · 0 shows every line`,
				),
			);
		} else {
			for (const { number, line } of shown.slice(this.top, this.top + rows)) {
				body.push(this.row(number, line, shown[this.selected]?.number === number, wide, width));
			}
		}
		while (body.length < rows) body.push("");
		return frame({
			width,
			title: this.title(view, width),
			body,
			footer: [this.composer(view, width), ...(this.notice ? [`  ${this.notice}`] : [])],
			keys: this.keys(view, width),
		}).slice(0, height);
	}

	private row(number: number, line: TaskLogLine, selected: boolean, wide: boolean, width: number): string {
		const mark = selected ? theme.fg("accent", "›") : " ";
		const no = theme.fg("dim", String(number).padStart(4, "0"));
		const time = wide ? `${theme.fg("dim", this.ports.clock(line.at))}  ` : "";
		const who = whoOf(line);
		const whoCell = who === "relay" ? theme.fg("muted", who) : theme.fg("text", who);
		const pad = " ".repeat(Math.max(1, 8 - who.length));
		const exit =
			line.exit === undefined
				? ""
				: line.exit === 0
					? who === "relay"
						? theme.fg("success", "exit 0")
						: theme.fg("dim", "exit 0 · its own run, not proof")
					: theme.fg(who === "relay" ? "error" : "dim", `exit ${line.exit ?? "?"}`);
		const text = selected ? theme.bold(theme.fg("text", line.text)) : theme.fg("text", line.text);
		const left = `${mark} ${no}  ${time}${whoCell}${pad}${text}`;
		if (!exit) return left;
		// The exit code sits at the right edge when there is room, else right after the text.
		const room = width - visibleWidth(left) - visibleWidth(exit) - 2;
		return room > 0 ? `${left}${" ".repeat(room)}${exit}` : `${left}  ${exit}`;
	}

	private title(view: TaskView | undefined, width: number): string {
		if (!view) return `${theme.bold("watch")} ${theme.fg("dim", this.taskId)}`;
		const state = stateWords(view, this.host.now(), this.ticks);
		const filters = watchFilters(view, this.lines);
		const chips = [
			...filters.map((name, index) => chip(`${index + 1}`, name, this.filter === name)),
			chip("0", "all", this.filter === ""),
		].join("   ");
		const left = `${theme.bold("watch")} ${theme.fg("text", view.name)}  ${state}`;
		const room = width - visibleWidth(left) - visibleWidth(chips) - 2;
		return room > 0 ? `${left}${" ".repeat(room)}${chips}` : left;
	}

	private composer(view: TaskView | undefined, width: number): string {
		const to = view ? `to ${view.name}` : "to this task";
		return this.draft.render(
			`${theme.fg("accent", "›")} ${theme.fg("muted", to)}  `,
			"type to steer it",
			width,
			true,
		);
	}

	private keys(view: TaskView | undefined, width: number): string {
		const sendWords =
			view?.state === "stopped"
				? "send · it runs again with your words"
				: "send · each agent reads it when its current turn ends";
		const filters = watchFilters(view, this.lines).length;
		const all: Array<readonly [string, string]> = [
			["enter", sendWords],
			["↑↓", "move"],
			[`0–${filters}`, "filter"],
			["end", "follow"],
			["esc", "back to the chat"],
		];
		const line = hints(all);
		return visibleWidth(line) <= width ? line : hints([all[0]!, all[1]!, all[4]!]);
	}
}

/** "⠹ Working 7m 03s · 31.2k tok · claude 11% of 5h": the task's state, as the title row says it. */
function stateWords(view: TaskView, now: number, tick: number): string {
	const started = view.times.startedAt;
	const elapsed = started === undefined ? "" : ` ${formatElapsed(now - started)}`;
	const tokens = view.arms.reduce((sum, arm) => sum + (arm.tokens ?? 0), 0);
	const usage = view.arms
		.filter((arm) => arm.usage5hPct !== undefined)
		.map((arm) => `${arm.name} ${arm.usage5hPct}% of 5h`)
		.join(" · ");
	const extra = [...(tokens > 0 ? [`${formatCount(tokens)} tok`] : []), ...(usage ? [usage] : [])].join(" · ");
	const tail = extra ? theme.fg("dim", ` · ${extra}`) : "";
	switch (view.state) {
		case "running": {
			if (view.phase === "stalled") return `${theme.fg("warning", "◌ no output for a while")}${tail}`;
			if (view.phase === "said-done") return `${theme.fg("muted", "◇ said done · not verified yet")}${tail}`;
			const word = view.phase === "verifying" ? "Verifying" : "Working";
			return `${theme.fg("working", `${runningGlyph(tick)} ${word}${elapsed}`)}${tail}`;
		}
		case "needs-answer":
			return `${theme.inverse("?")} ${theme.fg("text", "needs your answer")}${tail}`;
		case "waiting":
			return `${theme.fg("dim", "◷ waiting for a plan's limit to reset")}${tail}`;
		case "stopped":
			return `${theme.fg("error", "✗ stopped")}${tail}`;
		case "proven":
			return `${theme.fg("success", `✓ proven${view.proof?.level ? ` ${view.proof.level}` : ""}`)}${tail}`;
		case "queued":
			return theme.fg("dim", "○ queued");
	}
}

function chip(key: string, name: string, active: boolean): string {
	return active
		? theme.bold(`${theme.fg("accent", key)} ${theme.fg("text", name)}`)
		: `${theme.fg("dim", key)} ${theme.fg("muted", name)}`;
}
