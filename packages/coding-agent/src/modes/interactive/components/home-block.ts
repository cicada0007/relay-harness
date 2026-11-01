/**
 * THE HOME BLOCK (C01, T03, T04, T23; wave 2 C-a, 30 Oct 2026; drawn exactly as the canvas draws it since the "match
 * the canvas" pass of the same day). Home is one block in the chat, right after the top, with this repository's tasks
 * by what they need (T04), the empty Home with what Relay found here (T03), or, on the first run and after an update,
 * C01's welcome banner with Needs you and Running inside it. How each row reads is `home-render.ts`:
 *
 *     Needs you
 *       ? #230      Export timezones         needs your answer · claude · "UTC or the viewer's timezone?"     ↵ answer
 *                   parked 12m ago at 4% of Claude · nothing else waited on it · bell sent
 *       ✗ #214      Login loops on Safari    stopped · your snapshot has no WebKit                            ↵ see why
 *       ✓ PR #231   upload-limits            proven · codex · 14 passed · 0 failed · +74 −2 · Codex 8%        o open   d diff
 *
 *     Running / Waiting / Queued / Since yesterday / This week …
 *
 * - **Order** is M02's urgency order (needs an answer, stopped, proven, running, waiting, queued), re-sorted at most
 *   once a second. The status line's counts change first; rows move after.
 * - **Selection** is pinned to a task, not a row: when the rows re-sort, the same task stays selected. ↓ on an empty
 *   prompt moves into the block; ↑↓ choose, the row's keys act, ↑ past the top or Esc goes back to the prompt.
 *   Actions that change something (answer, stop, merge, retry) put the command in the prompt to send; the ones that
 *   only show something (why, watch, diff) run at once. Every key is a slash command the chat already has.
 * - **Live, then still.** The block follows the tasks while it is the last thing in the chat. Once anything is said
 *   after it, it keeps the rows it last showed and stops moving (M07: finished output goes to scrollback once).
 * - **80×24** (T23): the agents' rows and the key hints go (the selected row keeps its keys), titles are cut with "…",
 *   and the finished week folds into "… 4 more proven this week · /status shows all". Nothing wraps.
 * - **Nothing going on** (T03): 1–3 on an empty prompt put one of "From this repo" in the prompt to send.
 * - One moving cell per running row, on the shared clock (M01); reduced motion draws ● and never freezes timers.
 *
 * It reads tasks only through the chat surface's board (`TaskView`s from `queueTaskPorts`, D-104).
 */

import { type Component, type Focusable, matchesKey, motionClock, truncateToWidth } from "@relay/tui";
import type { TaskBoard, TaskVerb } from "../../../cli/task-verbs.js";
import { boardOrder, taskRef } from "../../../cli/task-words.js";
import { AWAY_THRESHOLD_MS } from "../../../core/notify/away.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { RECAP_KEYS, RecapChoices, type RecapData, recapLines, recapOf } from "./away-recap.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import {
	boardLines,
	emptyLines,
	HOME_WIDE,
	type HomeHistory,
	type HomeSuggestion,
	historyOf,
	isMerged,
	type WelcomeData,
	welcomeLines,
} from "./home-render.js";
import type { Seen } from "./home-seen.js";
import { numberedKeys, type PromptKey } from "./prompt-answers.js";

export { HOME_WIDE } from "./home-render.js";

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

export interface HomeBlockOptions {
	/** Rows after which the rest folds into "… N more"; by default from the terminal's height. */
	foldAfter?: number;
	/** C01: the welcome banner, drawn instead of the sections on the first run and after an update. */
	welcome?: () => WelcomeData | undefined;
	/** O09: Home draws nothing while this says so (first run just ended on its first task, which is the screen). */
	quiet?: () => boolean;
	/** T03: what Relay found here, read once when the board turns out empty. */
	suggestions?: () => Promise<readonly HomeSuggestion[]>;
	/** T04's Since yesterday and This week; by default what the board itself says (`historyOf`). */
	history?: (views: readonly TaskView[], now: number) => HomeHistory;
	/**
	 * P3: when the person last looked at these tasks (and what the plans read then). On a start three minutes or more
	 * after it, with news since, Home draws "While you were away" instead of its sections, and its choices take the
	 * prompt's place. `markSeen` is told the time and readings as the board is shown, at most once a minute.
	 */
	lastSeen?: () => Seen | undefined;
	markSeen?: (seen: Seen) => void;
}

/** How often Home tells `markSeen` it is still being looked at. */
const SEEN_EVERY_MS = 60_000;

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
	private suggestions: readonly HomeSuggestion[] = [];
	private suggestionsAsked = false;
	/** P3: decided on the first board, then kept. */
	private recap: RecapData | undefined;
	private recapDecided = false;
	private choices: RecapChoices | undefined;
	private seenAt = Number.NEGATIVE_INFINITY;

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
		if (board && !this.recapDecided) this.decideRecap(board);
		if (board && this.views().length === 0) this.askSuggestions();
		if (board) this.markSeen(board);
	}

	/** True while P3's choices hold the prompt's place. */
	choicesOpen(): boolean {
		return this.choices !== undefined;
	}

	/** When P3's choices were put in the prompt's place (`prompt-answers.ts`). */
	choicesAt = 0;

	/** P3's choices as keys for typed answers: their digits, yes and no read from their words. */
	choiceKeys(): PromptKey[] {
		return this.choices ? numberedKeys(this.choices.labels()) : [];
	}

	/** A typed answer to P3's choices. */
	answerChoice(key: string): void {
		this.choices?.answer(key);
	}

	private decideRecap(board: TaskBoard): void {
		this.recapDecided = true;
		const seen = this.options.lastSeen?.();
		const now = this.host.now();
		if (!seen || now - seen.at < AWAY_THRESHOLD_MS) return;
		const data = recapOf({
			board,
			summary: { awayMs: now - seen.at, since: seen.at },
			...(seen.usage ? { usageBefore: seen.usage } : {}),
		});
		if (!data || data.rows.length === 0) return;
		this.recap = data;
		if (data.choices.length > 0 && this.host.replacePrompt) {
			this.choices = new RecapChoices(this.host, data.choices, () => this.closeChoices());
			this.choicesAt = this.host.now();
			this.host.replacePrompt(this.choices);
		}
	}

	private closeChoices(): void {
		if (!this.choices) return;
		this.choices = undefined;
		this.host.replacePrompt?.(undefined);
		this.host.requestRender();
	}

	private markSeen(board: TaskBoard): void {
		const now = this.host.now();
		if (!this.options.markSeen || now - this.seenAt < SEEN_EVERY_MS) return;
		this.seenAt = now;
		this.options.markSeen({ at: now, ...(board.planUsage ? { usage: board.planUsage } : {}) });
	}

	/** T03's "From this repo", shown while nothing is going on. */
	shownSuggestions(): readonly HomeSuggestion[] {
		return !this.frozen && this.views().length === 0 && !this.options.welcome?.() ? this.suggestions.slice(0, 3) : [];
	}

	/** 1–3 on an empty prompt: the suggestion goes into the prompt, for the person to send. */
	pickSuggestion(number: number): boolean {
		const suggestion = this.shownSuggestions()[number - 1];
		if (!suggestion) return false;
		this.host.setEditorText(suggestion.prompt);
		this.host.requestRender();
		return true;
	}

	private askSuggestions(): void {
		if (this.suggestionsAsked || !this.options.suggestions) return;
		this.suggestionsAsked = true;
		void this.options
			.suggestions()
			.then((found) => {
				if (this.frozen) return;
				this.suggestions = found;
				this.host.requestRender();
			})
			.catch(() => {
				// Nothing found is said as nothing: Home stays "Nothing needs you. Nothing is running."
			});
	}

	/** The tasks the rows show, in their order. */
	views(): TaskView[] {
		const byId = new Map((this.board?.views ?? []).map((view) => [view.id, view]));
		return this.order.map((id) => byId.get(id)).filter((view): view is TaskView => !!view && !isMerged(view));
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
		this.closeChoices();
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
		const now = this.host.now();
		const motion = { tick: this.tick, live: !this.frozen };
		if (this.options.quiet?.()) return [];
		const welcome = this.options.welcome?.();
		if (welcome) {
			return ["", ...welcomeLines(welcome, this.views(), { now, width, motion })];
		}
		if (!board) return [];
		if (this.recap)
			return ["", ...recapLines(this.recap, width, now)].map((line) => truncateToWidth(line, width, ""));
		const views = this.views();
		const lines: string[] = [];
		if (views.length === 0) {
			lines.push(...emptyLines(this.shownSuggestions(), width));
		} else {
			const wide = width >= HOME_WIDE;
			const history = (this.options.history ?? historyOf)(board.views, now);
			lines.push(
				...boardLines(views, {
					now,
					width,
					motion,
					foldAfter: this.options.foldAfter ?? (this.host.rows() < 30 ? 6 : 14),
					...(this.focused && this.selectedId ? { selectedId: this.selectedId } : {}),
					hints: !this.frozen,
					history,
				}),
			);
			if (this.focused) {
				lines.push(
					"",
					theme.fg(
						"muted",
						wide ? "↑↓ choose · keys act on the row · esc back to the prompt" : "↑↓ choose · esc back",
					),
				);
			}
		}
		lines.unshift("");
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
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
export function homePart(options: Omit<HomeBlockOptions, "foldAfter"> = {}): ChatSurfacePart {
	return {
		id: "home",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			const block = new HomeBlock(host, options);
			host.appendToChat(block);
			// T04, T23: while Home is live at the end of the chat, its Running section is the only one drawn.
			surface.setHomeLive(() => !block.isFrozen() && host.isLatestInChat(block));
			const stopBoard = surface.onBoard((board) => block.setBoard(board));
			// P3: while its choices hold the prompt's place, the status line says the keys.
			const stopSegment = surface.addStatusSegment({
				id: "home.recap",
				side: "keys",
				order: 20,
				render: () => (block.choicesOpen() ? theme.fg("muted", RECAP_KEYS) : undefined),
			});
			// P3's choices answer to a typed digit or "yes" in the prompt as well (1 Nov 2026, `prompt-answers.ts`).
			const stopPrompt = surface.addPrompt({
				id: "home.recap",
				asking: () => block.choicesOpen(),
				askedAt: () => block.choicesAt,
				keys: () => block.choiceKeys(),
				answer: (key) => block.answerChoice(key),
				state: () => String(block.choicesOpen()),
			});
			const stopKeys = surface.addKeyHandler({
				id: "home.enter",
				handle(data, context) {
					if (!context.editorEmpty) return false;
					if (/^[1-3]$/u.test(data) && host.isLatestInChat(block)) return block.pickSuggestion(Number(data));
					if (!matchesKey(data, "down")) return false;
					return block.enter();
				},
			});
			return () => {
				surface.setHomeLive(undefined);
				stopPrompt();
				stopKeys();
				stopSegment();
				stopBoard();
				block.dispose();
			};
		},
	};
}
