/**
 * THE HOME BLOCK (C01, T03, T04, T23; wave 2 C-a, 30 Oct 2026). Home is not a screen (decision 2): it is one block in
 * the chat, right after the top, with this repository's tasks by what they need:
 *
 *     Needs you
 *       ? #230      Export timezones         needs your answer · "UTC or the viewer's timezone?"       ↵ answer
 *       ✗ #214      Login loops on Safari    stopped · your snapshot has no WebKit                      ↵ see why
 *       ✓ PR #231   upload-limits            proven L2 · codex · 14 passed · PR #231            o open   d diff
 *
 *     Running
 *       ⠼ stream-exports                     Working 6m 03s · 2 agents · claude 8% · codex 5% of 5h  w watch   s stop
 *           codex    ⠹ Verifying · said done · not verified yet
 *
 *     Waiting / Queued …
 *
 * - **Order** is M02's urgency order (needs an answer, stopped, proven, running, waiting, queued), re-sorted at most
 *   once a second. The status line's counts change first; rows move after.
 * - **Selection** is pinned to a task, not a row: when the rows re-sort, the same task stays selected. ↓ on an empty
 *   prompt moves into the block; ↑↓ choose, the row's keys act, ↑ past the top or Esc goes back to the prompt.
 *   Actions that change something (answer, stop, merge, retry) put the command in the prompt to send; the ones that
 *   only show something (why, watch, diff) run at once. Every key is a slash command the chat already has.
 * - **Live, then still.** The block follows the tasks while it is the last thing in the chat. Once anything is said
 *   after it, it keeps the rows it last showed and stops moving (M07: finished output goes to scrollback once).
 * - **80×24** (T23): the agents column and the key hints go (the selected row keeps its keys), titles are cut with
 *   "…", and past `foldAfter` rows the rest folds into "… 4 more · /status shows all". Nothing wraps.
 * - One moving cell per running row, on the shared clock (M01); reduced motion draws ● and never freezes timers.
 *
 * It reads tasks only through the chat surface's board (`TaskView`s from `queueTaskPorts`, D-104).
 */

import {
	type Component,
	type Focusable,
	matchesKey,
	motionClock,
	runningGlyph,
	STALLED_GLYPH,
	truncateToWidth,
	visibleWidth,
} from "@relay/tui";
import type { TaskBoard, TaskVerb } from "../../../cli/task-verbs.js";
import { boardOrder, taskRef, taskRow } from "../../../cli/task-words.js";
import type { ArmView, TaskState, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";

/** The block's sections, in M02's order. Proven tasks need the person too: a merge. */
const SECTIONS: ReadonlyArray<{ title: string; states: readonly TaskState[] }> = [
	{ title: "Needs you", states: ["needs-answer", "stopped", "proven"] },
	{ title: "Running", states: ["running"] },
	{ title: "Waiting", states: ["waiting"] },
	{ title: "Queued", states: ["queued"] },
];

/** At this width and above, rows carry the agents column, every row's key hints, and running agents' own rows. */
export const HOME_WIDE = 100;
const NAME_COLUMN = 10;
const TITLE_COLUMN = 24;
const NARROW_TITLE_COLUMN = 20;
/** Rows re-sort at most this often (M02). */
export const RESORT_MS = 1000;

/** One thing a row's key does. `run` shows something now; `prefill` puts a command in the prompt to send. */
export interface RowAction {
	key: string;
	/** The key as hints spell it: "↵", "o". */
	label: string;
	verb: string;
	kind: "run" | "prefill" | "open";
	/** For run and prefill: the task verb and its arguments. For open: the URL. */
	taskVerb?: TaskVerb;
	args?: string;
	url?: string;
}

/** What each state's row offers, the first one on ↵ (T04). */
export function rowActions(view: TaskView): RowAction[] {
	const ref = taskRef(view);
	const run = (key: string, label: string, verb: string, taskVerb: TaskVerb): RowAction => ({
		key,
		label,
		verb,
		kind: "run",
		taskVerb,
		args: ref,
	});
	const prefill = (key: string, label: string, verb: string, taskVerb: TaskVerb, args = ref): RowAction => ({
		key,
		label,
		verb,
		kind: "prefill",
		taskVerb,
		args,
	});
	switch (view.state) {
		case "needs-answer":
			return [prefill("enter", "↵", "answer", "answer", `${ref} `), run("y", "y", "why", "why")];
		case "stopped":
			return [run("enter", "↵", "see why", "why"), prefill("r", "r", "retry", "retry")];
		case "proven": {
			const actions: RowAction[] = [];
			if (view.pullRequest) {
				actions.push({ key: "o", label: "o", verb: "open", kind: "open", url: view.pullRequest.url });
			}
			actions.push(run("d", "d", "diff", "diff"));
			if (view.pullRequest) actions.push(prefill("m", "m", "merge", "merge"));
			// ↵ does the first: open the pull request, or show the diff when there is none yet.
			return actions.map((action, index) => (index === 0 ? { ...action, key: "enter" } : action));
		}
		case "running":
			return [{ ...run("w", "w", "watch", "watch"), key: "enter", label: "w" }, prefill("s", "s", "stop", "stop")];
		case "waiting":
		case "queued":
			return [run("enter", "↵", "why", "why")];
	}
	return [];
}

/** The glyph a row starts with, coloured (T00): inverse means "needs you", green only from Relay's own proof. */
function rowGlyph(view: TaskView, tick: number, live: boolean, offset: number): string {
	switch (view.state) {
		case "needs-answer":
			return theme.inverse("?");
		case "stopped":
			return theme.fg("error", "✗");
		case "proven":
			return theme.fg("success", "✓");
		case "waiting":
			return theme.fg("dim", "◷");
		case "queued":
			return theme.fg("dim", "○");
		case "running":
			if (view.phase === "stalled") return theme.fg("warning", STALLED_GLYPH);
			if (view.phase === "said-done") return theme.fg("dim", "◇");
			return theme.fg("working", live ? runningGlyph(tick, { offset }) : "●");
	}
	return "·";
}

function armWords(arm: ArmView): string {
	if (arm.ended) return arm.ended.proven ? "proven" : arm.ended.ending;
	const words: string[] = [];
	if (arm.phase === "verifying") words.push("Verifying");
	else if (arm.phase === "said-done") words.push("said done · not verified yet");
	else if (arm.phase === "stalled") words.push("no output");
	else words.push("Working");
	if (arm.step) words.push(`${arm.step.index}/${arm.step.of} · ${arm.step.text}`);
	return words.join(" · ");
}

function armGlyph(arm: ArmView, tick: number, live: boolean, offset: number): string {
	if (arm.ended) return arm.ended.proven ? theme.fg("success", "✓") : theme.fg("dim", "·");
	if (arm.phase === "stalled") return theme.fg("warning", STALLED_GLYPH);
	if (arm.phase === "said-done") return theme.fg("dim", "◇");
	return theme.fg("working", live ? runningGlyph(tick, { offset }) : "●");
}

function clockOf(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function cutTo(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

/** "stream-exports" of "Stream exports": how a title becomes a task's name. */
function slugOf(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export interface HomeBlockOptions {
	/** Rows after which the rest folds into "… N more"; by default from the terminal's height. */
	foldAfter?: number;
	/** Drawn under the rows while the block shows them (C01's What's new). */
	footer?: Component;
}

/** The Home block. One per chat; `homePart` puts it into the chat. */
export class HomeBlock implements Component, Focusable {
	focused = false;
	private board: TaskBoard | undefined;
	/** Task ids in the order rows show them; re-sorted at most once per `RESORT_MS`. */
	private order: string[] = [];
	private sortedAt = Number.NEGATIVE_INFINITY;
	private selectedId: string | undefined;
	private frozen = false;
	private tick = 0;
	private stopClock: (() => void) | undefined;

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly options: HomeBlockOptions = {},
	) {}

	/** A new board: counts change now, rows re-sort when it is time. */
	setBoard(board: TaskBoard | undefined): void {
		if (this.frozen) return;
		this.board = board;
		this.resort(false);
		this.syncClock();
	}

	/** The tasks the rows show, in their order. */
	views(): TaskView[] {
		const byId = new Map((this.board?.views ?? []).map((view) => [view.id, view]));
		return this.order.map((id) => byId.get(id)).filter((view): view is TaskView => !!view);
	}

	selected(): TaskView | undefined {
		return this.views().find((view) => view.id === this.selectedId);
	}

	isFrozen(): boolean {
		return this.frozen;
	}

	/** Stops following the tasks: keeps the rows it shows and stops the clock. */
	freeze(): void {
		if (this.frozen) return;
		this.frozen = true;
		this.selectedId = undefined;
		if (this.focused) this.host.focusEditor();
		this.syncClock();
	}

	/** True when ↓ from the prompt may move into the block. */
	canTakeFocus(): boolean {
		return !this.frozen && this.views().length > 0;
	}

	/** Takes the keyboard, the pinned task selected or else the first row. */
	enter(): boolean {
		if (!this.canTakeFocus()) return false;
		const views = this.views();
		if (!views.some((view) => view.id === this.selectedId)) this.selectedId = views[0]?.id;
		this.host.focus(this);
		this.host.requestRender();
		return true;
	}

	handleInput(data: string): void {
		const views = this.views();
		const index = views.findIndex((view) => view.id === this.selectedId);
		if (matchesKey(data, "escape")) {
			this.leave();
			return;
		}
		if (matchesKey(data, "up")) {
			if (index <= 0) {
				this.leave();
				return;
			}
			this.selectedId = views[index - 1]?.id;
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			if (index < views.length - 1) this.selectedId = views[index + 1]?.id;
			this.host.requestRender();
			return;
		}
		const view = views[index];
		if (!view) {
			this.leave();
			return;
		}
		const actions = rowActions(view);
		const action = matchesKey(data, "enter")
			? actions.find((each) => each.key === "enter")
			: actions.find((each) => each.key === data || each.label === data);
		if (action) {
			void this.act(action);
			return;
		}
		// Anything else is typing: hand it to the prompt, with the key.
		this.leave();
		this.host.typeIntoEditor(data);
	}

	render(width: number): string[] {
		if (!this.frozen && !this.host.isLatestInChat(this)) this.freeze();
		const board = this.board;
		if (!board) return [];
		const wide = width >= HOME_WIDE;
		const views = this.views();
		const lines: string[] = [];
		if (views.length === 0) {
			lines.push(` ${theme.fg("text", "Nothing needs you. Nothing is running.")}`);
		} else {
			const fold = this.options.foldAfter ?? (this.host.rows() < 30 ? 6 : 14);
			let shown = 0;
			let hidden = 0;
			for (const section of SECTIONS) {
				const inSection = views.filter((view) => section.states.includes(view.state));
				if (inSection.length === 0) continue;
				const rows: string[] = [];
				for (const view of inSection) {
					if (shown >= fold) {
						hidden += 1;
						continue;
					}
					shown += 1;
					rows.push(...this.rowLines(view, views.indexOf(view), width, wide));
				}
				if (rows.length > 0) lines.push(` ${theme.bold(theme.fg("text", section.title))}`, ...rows, "");
			}
			if (lines[lines.length - 1] === "") lines.pop();
			if (hidden > 0) {
				lines.push("", ` ${theme.fg("dim", `… ${hidden} more · /status shows all`)}`);
			}
		}
		if (this.focused) {
			lines.push("", ` ${theme.fg("dim", "↑↓ choose · keys act on the row · esc back to the prompt")}`);
		}
		lines.unshift("");
		if (this.options.footer) lines.push(...this.options.footer.render(width));
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {
		this.options.footer?.invalidate();
	}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
	}

	private rowLines(view: TaskView, index: number, width: number, wide: boolean): string[] {
		const selected = this.focused && view.id === this.selectedId;
		const live = !this.frozen;
		const row = taskRow(view, this.host.now(), clockOf);
		const glyph = rowGlyph(view, this.tick, live, index);
		const nameWidth = NAME_COLUMN;
		const titleWidth = wide ? TITLE_COLUMN : NARROW_TITLE_COLUMN;
		const label = view.pullRequest && view.state === "proven" ? `PR #${view.pullRequest.number}` : view.name;
		// A task named by its own title ("stream-exports") says it once, across both columns (T04).
		const once = label === view.name && slugOf(view.title) === view.name;
		const name = once
			? padTo(cutTo(view.name, nameWidth + 2 + titleWidth), nameWidth + 2 + titleWidth)
			: padTo(cutTo(label, nameWidth), nameWidth);
		const title = once ? "" : `  ${padTo(cutTo(view.title, titleWidth), titleWidth)}`;
		const lead = selected ? theme.fg("accent", "›") : " ";
		const head = `${lead} ${glyph} ${theme.fg(selected ? "accent" : "text", name)}${theme.fg("text", title)}  `;
		const keys =
			live && (wide || selected)
				? rowActions(view)
						.map((action) => `${theme.fg("muted", action.label)} ${theme.fg("dim", action.verb)}`)
						.join("   ")
				: "";
		const room = width - visibleWidth(head) - (keys ? visibleWidth(keys) + 3 : 0) - 1;
		const detail = theme.fg("muted", cutTo(row.detail, Math.max(0, room)));
		const left = `${head}${detail}`;
		const line = keys
			? `${left}${" ".repeat(Math.max(3, width - 1 - visibleWidth(left) - visibleWidth(keys)))}${keys}`
			: left;
		const lines = [cutTo(line, width)];
		if (wide && view.state === "running") {
			for (const [armIndex, arm] of view.arms.slice(0, 3).entries()) {
				const armName = padTo(cutTo(arm.name, 8), 8);
				lines.push(
					cutTo(
						`      ${theme.fg("muted", armName)} ${armGlyph(arm, this.tick, live, index + armIndex + 1)} ${theme.fg("dim", armWords(arm))}`,
						width,
					),
				);
			}
		}
		return lines;
	}

	private async act(action: RowAction): Promise<void> {
		if (action.kind === "open" && action.url) {
			this.leave();
			this.host.openUrl(action.url);
			return;
		}
		if (!action.taskVerb) return;
		this.leave();
		if (action.kind === "prefill") {
			this.host.setEditorText(action.args ? `/${action.taskVerb} ${action.args}` : `/${action.taskVerb}`);
			return;
		}
		await this.host.runTaskVerb(action.taskVerb, action.args);
	}

	private leave(): void {
		this.host.focusEditor();
		this.host.requestRender();
	}

	private resort(force: boolean): void {
		const views = this.board?.views ?? [];
		const now = this.host.now();
		const ids = new Set(views.map((view) => view.id));
		if (force || now - this.sortedAt >= RESORT_MS) {
			this.order = boardOrder(views).map((view) => view.id);
			this.sortedAt = now;
		} else {
			// Too soon to move rows: keep the order, drop what went, add what is new at the end.
			this.order = [
				...this.order.filter((id) => ids.has(id)),
				...views.filter((view) => !this.order.includes(view.id)).map((view) => view.id),
			];
		}
		if (this.selectedId && !ids.has(this.selectedId)) {
			// The pinned task went: keep the selection on the row where it was.
			this.selectedId = this.order[0];
		}
	}

	/** One shared clock (M01), subscribed only while a live row moves. */
	private syncClock(): void {
		const moving = !this.frozen && (this.board?.views ?? []).some((view) => view.state === "running");
		if (moving && !this.stopClock) {
			this.stopClock = motionClock.subscribe((tick) => {
				this.tick = tick.tick;
				if (tick.mode === "full" || tick.timers) {
					// Re-sort on the timer beat so a waiting re-order lands within a second.
					if (tick.timers) this.resort(false);
					this.host.requestRender();
				}
			});
		} else if (!moving && this.stopClock) {
			this.stopClock();
			this.stopClock = undefined;
		}
	}
}

/**
 * The part that puts Home into the chat: the block after what the chat already shows, fed each board, and ↓ on an
 * empty prompt to move into it. `interactive-mode.ts` lists it in `chat-surface-parts.ts`.
 */
export function homePart(options: { footer?: () => Component | undefined } = {}): ChatSurfacePart {
	return {
		id: "home",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			const block = new HomeBlock(host, { footer: options.footer?.() });
			host.appendToChat(block);
			const stopBoard = surface.onBoard((board) => block.setBoard(board));
			const stopKeys = surface.addKeyHandler({
				id: "home.enter",
				handle(data, context) {
					if (!context.editorEmpty || !matchesKey(data, "down")) return false;
					return block.enter();
				},
			});
			return () => {
				stopKeys();
				stopBoard();
				block.dispose();
			};
		},
	};
}
