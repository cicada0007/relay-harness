/**
 * THE CHAT SURFACE HOOKS (wave 2 of the redesign, C-a; 30 Oct 2026). One small registry through which every piece of
 * the redesigned chat (C01–C12) plugs into `interactive-mode.ts` without editing it:
 *
 *   - **Parts** (`ChatSurfacePart`): one per screen piece, each in its own component file, listed once in
 *     `chat-surface-parts.ts`. The chat installs every part when it starts and disposes them when it stops.
 *   - **Live blocks** (`addLiveBlock`): rows drawn just above the prompt while something is happening, such as C04's
 *     racing agents. M07: the live region stays small (at most `LIVE_REGION_MAX_ROWS`), and what is finished goes into
 *     the chat once, with `host.appendToChat`.
 *   - **Chat blocks** (`host.appendToChat`): a card placed in the transcript, such as C08's proven card. It scrolls
 *     with the chat and stays where it was put. `host.isLatestInChat` says whether anything came after it, so a block
 *     can keep itself live until then and freeze after.
 *   - **Status-line segments** (`addStatusSegment`): words on the status line under the prompt (M03). The left side
 *     (repo, branch, counts, mode) is never cut; the right side (plan usage, then the rest) drops what does not fit.
 *   - **Key handlers** (`addKeyHandler`): told every key before the prompt is. A handler that returns true takes the
 *     key. Each gets whether the prompt has focus and whether it is empty, so single letters stay the prompt's.
 *   - **The board** (`host.board`, `onBoard`): this repository's tasks as `TaskView`s (D-104), read through the task
 *     verbs' own port (`queueTaskPorts`), the same data `relay status` prints. No part reads the queue itself.
 *
 * Nothing here draws anything; it only holds what parts registered and hands it to the chat. Parts are told the
 * board as it changes, so none of them polls.
 */

import type { Component, OverlayHandle, OverlayOptions } from "@relay/tui";
import { truncateToWidth } from "@relay/tui";
import type { TaskBoard, TaskVerb } from "../../../cli/task-verbs.js";
import { type AskingPrompt, PromptAnswers } from "./prompt-answers.js";

/** M07: the live region above the prompt is at most this many rows; anything past it is cut. */
export const LIVE_REGION_MAX_ROWS = 12;

/** What the chat gives every part. Real ones come from `interactive-mode.ts`; tests give their own. */
export interface ChatSurfaceHost {
	/** Asks for a frame. Frames coalesce (M01), so asking often is cheap. */
	requestRender(): void;
	/** The terminal's width and height now. */
	columns(): number;
	rows(): number;
	/** The folder the chat works in. */
	cwd(): string;
	now(): number;
	/** This repository's tasks as last read, or undefined before the first read and outside a git repository. */
	board(): TaskBoard | undefined;
	/** Reads the tasks again now, rather than at the next refresh. */
	refreshBoard(): Promise<TaskBoard | undefined>;
	/** Puts a component into the chat transcript, after everything said so far. */
	appendToChat(component: Component): void;
	/** True while nothing has been added to the chat after `component`. */
	isLatestInChat(component: Component): boolean;
	/** Gives a component the keyboard (it gets `handleInput`); `focusEditor` gives it back to the prompt. */
	focus(component: Component): void;
	focusEditor(): void;
	/** The prompt's text, and a way to put a command into it for the person to send. */
	editorText(): string;
	setEditorText(text: string): void;
	/** Gives the prompt the keyboard and hands it this key, as if typed there. */
	typeIntoEditor(data: string): void;
	/**
	 * Puts a component where the prompt is, with the keyboard (P3's choices), or the prompt back with `undefined`.
	 * Optional: a host without it leaves the prompt where it is.
	 */
	replacePrompt?(component: Component | undefined): void;
	/**
	 * Added 30 Oct 2026 (the canvas stack's wiring): the component in the prompt's place now, if any, so a part does not
	 * take the place while another part holds it (P3's choices, a card's menu, T10's question).
	 */
	promptReplacement?(): Component | undefined;
	/** Opens a link in the person's browser (a pull request). */
	openUrl(url: string): void;
	/**
	 * Runs a task verb in the chat exactly as its slash command does: `/why 214` prints into the chat. Resolves false
	 * when the verb failed (1 Nov 2026), so a chain of verbs stops there; void or true is success.
	 */
	// biome-ignore lint/suspicious/noConfusingVoidType: hosts and fakes that predate the result still resolve void.
	runTaskVerb(verb: TaskVerb, args?: string): Promise<boolean | void>;
	/** Shows an overlay (C-f's Esc overlays). The component closes it with the handle. */
	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
	/** One dim line in the status area, for a moment. */
	showStatus(text: string): void;
	/** True while the chat's own agent is answering. */
	isStreaming(): boolean;
	/**
	 * Added 30 Oct 2026 (the canvas match, lane "while it runs"). The plan meter of the status line's right side (M03),
	 * at most `room` columns on a line `columns` wide, so a full-screen view (T09, C05, T14) keeps the status line as
	 * drawn. Unset where there is no meter (tests that do not need one).
	 */
	planMeter?(columns: number, room: number): string | undefined;
	/** Added 30 Oct 2026 (same): the branch the chat's folder is on, for a view's status line ("⎇ main"). */
	branch?(): string | undefined;
	/**
	 * Added 30 Oct 2026 (same, M06): stops drawing the chat and hands the terminal to `run` (an agent's own screen in a
	 * PTY), then draws the chat again exactly as it was.
	 */
	handOver?<T>(run: () => Promise<T>): Promise<T>;
	/**
	 * Added 1 Nov 2026 (T20, decision 15): asks one /chat turn of the chat's own model, on read-only tools. `onEvent`
	 * hears it running (the answer and tool calls so far), then how it ended. Unset where there is no model.
	 */
	askChat?(turn: ChatTurnRequest, onEvent: (event: ChatTurnUpdate) => void): Promise<void>;
	/** Stops a /chat turn that is still answering. */
	abortChat?(id: string): void;
	/** The chat's own model, for /chat's header: "codex (gpt-6.1-sol, your ChatGPT plan)". */
	chatModel?(): { provider: string; id: string; name?: string } | undefined;
}

/** One /chat question, with the turns before it in this /chat. */
export interface ChatTurnRequest {
	id: string;
	question: string;
	previousTurns?: Array<{ question: string; answer: string }>;
}

/** A /chat turn as it runs: the answer and the read-only tool calls so far. */
export interface ChatTurnUpdate {
	id: string;
	answer: string;
	status: "running" | "complete" | "cancelled" | "error";
	errorMessage?: string;
	tools?: Array<{ name: string; target: string }>;
}

/** A block in the live region just above the prompt. Blocks draw in `order`, lowest first. */
export interface LiveBlock {
	id: string;
	order: number;
	component: Component;
	/**
	 * Where it draws: just above the prompt (the default, the live region M07 keeps small), or just below it, between
	 * the prompt and the status line. Below is for what C11 draws there, the / palette while it is open; it has no
	 * row cap of its own, so only a block that goes away when its question is answered belongs there.
	 */
	place?: "above" | "below";
	/**
	 * A menu the person opened (T18's palette, T19's keys): drawn after the live blocks, just above the prompt, and
	 * not counted against `LIVE_REGION_MAX_ROWS`. It goes when the person closes it.
	 */
	menu?: boolean;
}

export interface StatusSegmentContext {
	/** The whole status line's width. M03's tiers: full at 76 and up, compact 52–75, minimal under 52. */
	columns: number;
	board: TaskBoard | undefined;
}

/**
 * A run of words on the status line. Left segments are part of the side that is never cut (M03: repo, branch, counts,
 * mode), so keep them short. Right segments follow the plan meter and are dropped, last first, when they do not fit.
 *
 * **Amendment, 31 Oct 2026 (canvas round 2, decision 13).** A third side, `keys`: a menu's key hint ("↑↓ or 1–4
 * choose · enter answer · esc answer later"). It is drawn where T05 draws one, after the plan meter and before "? keys",
 * and it is the first thing to give way: its items go, last first, before the meter loses a column (M03 never lists a
 * hint among what is never cut). A left segment can also speak for the task in focus (T12 "upload-limits ⠧ verifying",
 * T15 "#214 stopped"): `focus` puts it where "1 running" would be.
 *
 * **Amendment, 31 Oct 2026 (round 2b).** From 100 columns a `keys` hint is drawn on the LEFT, after the needs-you
 * count and in place of the counts and any `focus` words, with no "? keys", as every C and P screen that has one draws
 * it (C03, C06, P1, P4, P5); its items still go, last first, before the meter would drop. See status-line.ts.
 */
export interface StatusSegment {
	id: string;
	side: "left" | "right" | "keys";
	/** Reading order on its side, lowest first. The built-in ones use 0–30 on the left and 0 (the meter) on the right. */
	order: number;
	/** The segment's text, already coloured, for this width; undefined or "" when it has nothing to say. */
	render(context: StatusSegmentContext): string | undefined;
	/**
	 * A left segment about the one task in front of the person (T06 "upload-limits · not started, your call", T12
	 * "upload-limits ⠧ verifying", T15 "#214 stopped"). While it says something it stands in for the running, waiting
	 * and queued counts, right after the branch, and the needs-you count follows it.
	 */
	focus?: boolean;
}

export interface KeyContext {
	/** The prompt has the keyboard. */
	editorFocused: boolean;
	/** The prompt has the keyboard and nothing typed in it. */
	editorEmpty: boolean;
	/** The chat's own agent is answering. */
	streaming: boolean;
}

/** Told each key before the prompt is. Return true to take it. Handlers are asked newest first. */
export interface ChatKeyHandler {
	id: string;
	handle(data: string, context: KeyContext): boolean;
}

/**
 * What the chat's own agent did, as parts are told it (added 30 Oct 2026 for C02's answer line): a reply started,
 * a tool call ended, the reply ended with its messages. Only the fields parts read; the chat passes its events as
 * they are.
 */
export interface ChatAgentEvent {
	type: string;
	toolName?: string;
	isError?: boolean;
	messages?: ReadonlyArray<{
		role?: string;
		provider?: string;
		model?: string;
		/** An assistant message's end: "error" when the provider refused or failed (the answer line reads it). */
		stopReason?: string;
		errorMessage?: string;
		diagnostics?: readonly { type: string; details?: Record<string, unknown> }[];
	}>;
	/** `turn_end`: the turn's assistant message and its tool results (the answer line counts the files they changed). */
	message?: unknown;
	toolResults?: readonly unknown[];
}

/** One piece of the redesigned chat. `install` registers what it needs and may return its own clean-up. */
export interface ChatSurfacePart {
	id: string;
	install(surface: ChatSurface, host: ChatSurfaceHost): undefined | (() => void);
}

type Dispose = () => void;

/** The registry. `interactive-mode.ts` owns one; parts reach it through `install`. */
export class ChatSurface {
	private readonly blocks: LiveBlock[] = [];
	private readonly segments: StatusSegment[] = [];
	private readonly keys: ChatKeyHandler[] = [];
	private readonly answers = new PromptAnswers();
	private readonly boardListeners = new Set<(board: TaskBoard | undefined) => void>();
	private readonly agentListeners = new Set<(event: ChatAgentEvent) => void>();
	private readonly disposers: Dispose[] = [];
	private host: ChatSurfaceHost | undefined;
	private taskInFocus: string | undefined;
	private homeLive: (() => boolean) | undefined;

	/** Installs each part once, in order. A part that throws is skipped; the chat never fails for one. */
	attach(host: ChatSurfaceHost, parts: readonly ChatSurfacePart[]): void {
		this.host = host;
		for (const part of parts) {
			try {
				const dispose = part.install(this, host);
				if (dispose) this.disposers.push(dispose);
			} catch {
				// One broken part leaves the rest of the chat as it was.
			}
		}
	}

	addLiveBlock(block: LiveBlock): Dispose {
		this.blocks.push(block);
		this.blocks.sort((left, right) => left.order - right.order);
		this.host?.requestRender();
		return () => this.remove(this.blocks, block);
	}

	addStatusSegment(segment: StatusSegment): Dispose {
		this.segments.push(segment);
		this.segments.sort((left, right) => left.order - right.order);
		this.host?.requestRender();
		return () => this.remove(this.segments, segment);
	}

	addKeyHandler(handler: ChatKeyHandler): Dispose {
		this.keys.push(handler);
		return () => this.remove(this.keys, handler);
	}

	/**
	 * Added 1 Nov 2026 (developer-grade round): a question in the chat that waits for the person. While it asks, a word
	 * typed into the prompt that names one of its keys ("yes", "no", "2", "queue") answers it on Enter, and the rest of
	 * a word whose first key already answered ("es" after `y`) is not typed into the prompt (`prompt-answers.ts`).
	 */
	addPrompt(prompt: AskingPrompt): Dispose {
		return this.answers.add(prompt);
	}

	/** The newest question that asks now, if any. */
	askingPrompt(): AskingPrompt | undefined {
		return this.answers.asking();
	}

	/**
	 * Every key from the terminal comes here first (the chat's input listener): the answer layer, then the parts'
	 * handlers (`dispatchKey`). True when either took it.
	 */
	routeKey(data: string, context: KeyContext): boolean {
		const host = this.host;
		if (host) {
			try {
				if (this.answers.route(data, context, host)) {
					host.requestRender();
					return true;
				}
			} catch {
				// The answer layer never stops a key reaching the parts.
			}
		}
		return this.dispatchKey(data, context);
	}

	/** Told each new board, and once now with the latest. */
	onBoard(listener: (board: TaskBoard | undefined) => void): Dispose {
		this.boardListeners.add(listener);
		const board = this.host?.board();
		if (board) listener(board);
		return () => this.boardListeners.delete(listener);
	}

	/** Told each event of the chat's own agent (C02's answer line). */
	onAgentEvent(listener: (event: ChatAgentEvent) => void): Dispose {
		this.agentListeners.add(listener);
		return () => this.agentListeners.delete(listener);
	}

	/** The chat calls this with each event of its own agent. */
	publishAgentEvent(event: ChatAgentEvent): void {
		for (const listener of [...this.agentListeners]) {
			try {
				listener(event);
			} catch {
				// A listener that throws misses this event.
			}
		}
	}

	/** The chat calls this after each read of the tasks. */
	publishBoard(board: TaskBoard | undefined): void {
		for (const listener of [...this.boardListeners]) {
			try {
				listener(board);
			} catch {
				// A listener that throws misses this board; the next one reaches it again.
			}
		}
		this.host?.requestRender();
	}

	/** The blocks drawn on one side of the prompt, in order. */
	liveBlocks(place: "above" | "below" = "above"): readonly LiveBlock[] {
		return this.blocks.filter((block) => (block.place ?? "above") === place);
	}

	/**
	 * The task this chat is about now (C11's "ON THIS TASK · upload-limits"): the last one a part said the chat turned
	 * to, by a card put in the chat or a task verb run here. Undefined until then, and the / palette shows T18's.
	 */
	noteTask(taskId: string | undefined): void {
		this.taskInFocus = taskId;
	}

	notedTask(): string | undefined {
		return this.taskInFocus;
	}

	/**
	 * Added 30 Oct 2026 (the canvas stack's wiring): Home says when it is live at the end of the chat, showing its own
	 * Running section (T04, T23), so the arm blocks do not draw the same tasks again under it.
	 */
	setHomeLive(check: (() => boolean) | undefined): void {
		this.homeLive = check;
	}

	/** True while Home is the live block at the end of the chat. */
	homeShowing(): boolean {
		try {
			return this.homeLive?.() ?? false;
		} catch {
			return false;
		}
	}

	statusSegments(side: StatusSegment["side"]): StatusSegment[] {
		return this.segments.filter((segment) => segment.side === side);
	}

	/** Offers a key to the handlers, newest first. True when one took it. */
	dispatchKey(data: string, context: KeyContext): boolean {
		for (const handler of [...this.keys].reverse()) {
			try {
				if (handler.handle(data, context)) return true;
			} catch {
				// A handler that throws does not take the key.
			}
		}
		return false;
	}

	dispose(): void {
		for (const dispose of this.disposers.splice(0).reverse()) {
			try {
				dispose();
			} catch {
				// Clean-up is best effort.
			}
		}
		this.blocks.length = 0;
		this.segments.length = 0;
		this.keys.length = 0;
		this.boardListeners.clear();
		this.taskInFocus = undefined;
		this.homeLive = undefined;
		this.agentListeners.clear();
		this.host = undefined;
	}

	private remove<T>(list: T[], item: T): void {
		const index = list.indexOf(item);
		if (index >= 0) list.splice(index, 1);
		this.host?.requestRender();
	}
}

/**
 * The live region: every live block on its side of the prompt, in order, nothing wider than the line. Above the
 * prompt it is at most `LIVE_REGION_MAX_ROWS` rows, then any menu the person opened; below the prompt it is as tall as
 * its blocks.
 */
export class LiveRegionComponent implements Component {
	constructor(
		private readonly surface: ChatSurface,
		private readonly place: "above" | "below" = "above",
	) {}

	render(width: number): string[] {
		const cap = this.place === "above" ? LIVE_REGION_MAX_ROWS : Number.POSITIVE_INFINITY;
		const draw = (blocks: readonly LiveBlock[], limit: number): string[] => {
			const lines: string[] = [];
			for (const block of blocks) {
				try {
					lines.push(...block.component.render(width));
				} catch {
					continue;
				}
				if (lines.length >= limit) break;
			}
			return lines.slice(0, limit);
		};
		const blocks = this.surface.liveBlocks(this.place);
		const out = [
			...draw(
				blocks.filter((block) => !block.menu),
				cap,
			),
			...draw(
				blocks.filter((block) => block.menu),
				Number.POSITIVE_INFINITY,
			),
		].map((line) => truncateToWidth(line, width, ""));
		return out;
	}

	invalidate(): void {
		for (const block of this.surface.liveBlocks(this.place)) block.component.invalidate();
	}
}
