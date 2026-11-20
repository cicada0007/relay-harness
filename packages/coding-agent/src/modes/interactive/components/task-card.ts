/**
 * THE TASK CARD AND ITS GATE (C03, T06, T07, P1; wave 2 C-b, redrawn to the canvas 30 Oct 2026). When a chat message
 * reads as a task, the chat does not send it to its own agent: it reads it the way Relay will test it and shows the
 * card, inline, in the chat. The canvas draws that moment three ways, and the card draws each exactly
 * (`task-card-views.ts`); which one is `chooseLayout`:
 *
 * - **C03, the card**, when the task comes out of a conversation in this chat ("yes do that, …" after a question) on a
 *   terminal of at least 140 columns: the green card and the numbered question "❯ 1. Yes, start both · 2. Edit the
 *   requirements first · 3. Just codex · 4. Queue it and keep chatting". ↑↓ or 1–4 choose, ↵ confirms, and typing
 *   goes to the prompt as a change to the requirements ("or type a change to the requirements").
 * - **P1, the hand-off**, when the task is the first thing said (at least 139 columns): what "done" means, each plan's
 *   bars, and "❯ 1. Go — I'll be away · 2. Change what "done" means" (P1 is drawn at 139 columns; T06, the same moment
 *   at 137, is the fields).
 * - **T06, the fields**, on a narrower terminal: the labelled rows and "? Start 2 agents with these requirements?
 *   Y yes   n no   c send as chat   e edit requirements   r change route   q queue it"; ctrl+o shows every file read.
 *
 * The letter keys of T06 work on every layout, so a person who knows them never has to look. Behind every choice:
 * - **Starts on its own** (amended 6 Nov 2026, founder: asking every time was the friction; it reversed T20's "never
 *   auto-start"). Once the requirements are written the card shows them and starts the task, unless the repository's
 *   `[tasks] ask_to_start` says to ask (`ask-to-start.ts`: `never` by default, `hard`, `every`). When it asks, nothing
 *   is added to the queue until the person says yes or queue; `n` starts nothing and sends nothing, the words back in
 *   the prompt (20 Nov 2026; it used to send them to the chat), as Esc does; `c` sends the message to the chat as it was. A task said in /chat always asks (there the question is whether it is a task).
 * - **Editing** (T07, "2." or `e`): the card folds to one line; the selected line takes typing, ↑↓ move, ⌫ on an empty
 *   line removes it, the last row adds one, ctrl+g puts the list in your editor, ↵ saves and starts, Esc goes back to
 *   the question with the edits kept. A changed line is restated as a test by the model that wrote the list ("checked
 *   R4 is still testable: …"), when one is signed in. A changed list is the person's.
 * - **"Just codex"** starts the task with the first agent alone: the card keeps the choice with the task's
 *   understanding (`onlyAgents`), and the meta-harness's queue runner cuts the router's plan to it.
 * - **Starting** goes through the queue (`task-card-ports.ts`): yes adds the task and starts the queue's run, attached
 *   to this chat; queue only adds it. Once answered the card stays in the scrollback with the answer in place of the
 *   question.
 */

import { existsSync } from "node:fs";
import {
	type Component,
	decodeKittyPrintable,
	type Focusable,
	matchesKey,
	motionClock,
	runningGlyph,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@relay/tui";
import { topUpLines } from "../../../cli/plan-screens/credits-sheet.js";
import { paintLine, themePaint } from "../../../cli/plan-screens/paint.js";
import { APP_NAME } from "../../../config.js";
import { logClientError } from "../../../core/friendly-errors.js";
import { isRelayModelProvider } from "../../../core/relay-credits/gateway.js";
import { gitFailureLine, type RepoIssue, repoIssueWords } from "../../../core/repo-preflight.js";
import { SettingsManager } from "../../../core/settings-manager.js";
import {
	acceptsOffer,
	afterAcceptance,
	editDraft,
	looksLikeTask,
	needsClarifying,
	offeredTask,
	pointsElsewhere,
	type TaskDraft,
	understandRequest,
} from "../../../core/tasks/draft.js";
import type { TaskRequirement } from "../../../core/tasks/view.js";
import { displayFolder, findGitPaths } from "../../../utils/git.js";
import { theme } from "../theme/theme.js";
import { type AskToStart, readAskToStart, startsOnItsOwn } from "./ask-to-start.js";
import { rule } from "./card-frame.js";
import { chatModeOf } from "./chat-mode.js";
import { chatTaskQuestion, chatTaskView, relayLine, youRows } from "./chat-mode-views.js";
import type { ChatAgentEvent, ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import type { CreditsGate } from "./credits-card.js";
import { CreditsLines } from "./credits-part.js";
import { numberedKeys, type PromptKey } from "./prompt-answers.js";
import type { TaskStartPorts } from "./task-card-ports.js";
import {
	CARD_BOX_MIN_WIDTH,
	type CardChoice,
	cardMenu,
	cardView,
	changedWords,
	cutLine,
	type EditingState,
	editingKeys,
	editingView,
	fieldsQuestion,
	fieldsView,
	HANDOFF_MENU,
	HANDOFF_MIN_WIDTH,
	handoffView,
	requestRow,
} from "./task-card-views.js";

/** `chat`: T20, the task offered from /chat (`chat-mode.ts`), on any width. */
export type CardLayout = "card" | "handoff" | "fields" | "chat";

/**
 * Which drawing of the moment the chat shows (the canvas draws three): C03's card after a conversation, P1's hand-off
 * for a task said first, and T06's fields on terminals too narrow for either.
 */
export function chooseLayout(width: number, afterConversation: boolean): CardLayout {
	if (afterConversation) return width >= CARD_BOX_MIN_WIDTH ? "card" : "fields";
	return width >= HANDOFF_MIN_WIDTH ? "handoff" : "fields";
}

type Phase =
	| { kind: "understanding" }
	| { kind: "gate"; selected: number; note?: string; problem?: string; fullRead?: boolean }
	| { kind: "editing"; state: EditingState; original: TaskRequirement[] }
	| { kind: "starting"; how: "start" | "queue" }
	| { kind: "settled"; line: string; more?: string[]; folded?: boolean; stopped?: string }
	/** Added 1 Nov 2026: Understand found nothing Relay could check; the card asks one question instead of offering. */
	| { kind: "unclear"; line: string }
	| { kind: "failed"; line: string }
	/** The folder is not ready for a task (repo-preflight.ts): one sentence and its keys; nothing changes without one. */
	| { kind: "not-ready"; how: "start" | "queue"; only?: string; issue: RepoIssue; fixing?: boolean; note?: string }
	/** Added 17 Nov 2026 (D-118): AtZero, the credits are at zero; the task is saved and the person picks how to run it. */
	| { kind: "at-zero"; selected: number; note?: string; waiting?: AbortController };

/**
 * What the card says when not one requirement could be checked (developer-grade round, 1 Nov 2026): "update it in
 * github" read as a task whose one requirement was the sentence. Relay asks what done looks like instead.
 */
export const UNCLEAR_LINE =
	"What should be different when it's done? Relay needs something it can test: a file, a behaviour, a number. Your words are back in the prompt.";

/** What `n` says (20 Nov 2026): nothing started, nothing sent, the words back in the prompt. */
export const CANCELLED_LINE = "Not started. Your message is in the prompt to edit or send.";

export interface TaskCardDeps {
	/** Reads the request the way Relay will test it. */
	understand(request: string): Promise<TaskDraft>;
	start: TaskStartPorts;
	/** Sends the message to the chat's own agent as it was typed (`c`; `n` in /chat). */
	sendToChat(text: string): void;
	/** Restates a changed requirement as the test Relay would run (T07 "checked"); undefined without a model. */
	check?(requirement: string): Promise<string | undefined>;
	/** True when the task comes out of a conversation in this chat (C03), not as its first words (P1). */
	afterConversation?: boolean;
	/**
	 * Added 1 Nov 2026 (T20): the task was said in /chat. The card draws T20's rows ("That's a task, not a question.
	 * From this conversation:") and asks "? Start it as a task?   Y start   e edit requirements   n keep chatting";
	 * `n` sends the words to /chat as a question (`sendToChat` is /chat's then).
	 */
	chat?: boolean;
	/** Added 6 Nov 2026: whether the card asks before starting (`ask-to-start.ts`). Unset: it always asks. */
	askToStart?(): AskToStart;
	/**
	 * Added 17 Nov 2026 (pricing v5, D-118): how a task on Relay's models will run and what it may cost, or that the
	 * credits are at zero (`credits-card.ts`). Undefined for a task on the person's own plan or key.
	 */
	credits?(draft: TaskDraft): CreditsGate | undefined | Promise<CreditsGate | undefined>;
	/**
	 * Added 17 Nov 2026 (D-118): AtZero's "Top up and run it": opens the top-up page and waits for the credits; the
	 * dollars added, or undefined when the person stopped waiting or none arrived. `signal` stops the wait.
	 */
	topUp?(signal: AbortSignal): Promise<number | undefined>;
	/** Added 17 Nov 2026 (D-118): the task saved at zero, so a top-up made in the shell (`relay topup`) starts it. */
	saveWaiting?(task: { taskId: string; name: string }): void;
}

/** One task card in the chat. */
export class TaskCard implements Component, Focusable {
	focused = false;
	private phase: Phase = { kind: "understanding" };
	private draft: TaskDraft | undefined;
	/**
	 * The task this card added, once it is in the queue (3 Nov 2026): a start whose run did not take it is tried again
	 * with y without adding it a second time.
	 */
	private added: { taskId: string; name: string } | undefined;
	/** The card started the task without asking (6 Nov 2026): the requirements stay shown above "Started". */
	private startedOnItsOwn = false;
	/** D-118: how a task on Relay's models runs, once read; undefined for every other task. */
	private credits: CreditsGate | undefined;
	private tick = 0;
	private stopClock: (() => void) | undefined;
	private readonly startedAt: number;
	/** When the question was first asked: the newest question takes a typed answer (`prompt-answers.ts`). */
	private gateAt = 0;
	private checkTimer: ReturnType<typeof setTimeout> | undefined;
	private width = 0;
	/** What this card put in the prompt's place while P1 asks. */
	private promptHold: Component | undefined;
	/** T06, T07 rows 37–39: the question, or the editing keys, in the prompt's place while the card holds it. */
	private inPrompt: TaskCardPrompt | undefined;

	constructor(
		private readonly host: ChatSurfaceHost,
		public request: string,
		private readonly deps: TaskCardDeps,
	) {
		this.startedAt = host.now();
	}

	/** Reads the request, then asks. */
	async open(): Promise<void> {
		this.stopClock = motionClock.subscribe((tick) => {
			this.tick = tick.tick;
			if (tick.mode === "full" || tick.timers) this.host.requestRender();
		});
		try {
			const draft = await this.deps.understand(this.request);
			this.draft = draft;
			// D-118: a task on Relay's models: its rows, its limit, and whether the credits are at zero.
			// Asked only of a task on Relay's models: anything else answers at once, so the card does not wait a tick.
			const gate = needsClarifying(draft) ? undefined : this.deps.credits?.(draft);
			this.credits = gate instanceof Promise ? await gate.catch(() => undefined) : gate;
			if (this.credits?.kind === "zero" && !this.deps.chat) {
				// AtZero: nothing starts and nothing is charged; the task is saved and the person picks how it runs.
				this.phase = { kind: "at-zero", selected: 0 };
				this.gateAt = this.host.now();
				void this.saveAtZero();
				if (this.host.editorText() === "") this.host.focus(this);
			} else if (needsClarifying(draft)) {
				// Nothing Relay could test: one short question, the words back in the prompt to add to, no card.
				this.phase = { kind: "unclear", line: UNCLEAR_LINE };
				if (this.host.editorText() === "") this.host.setEditorText(this.request);
				else this.host.focusEditor();
			} else if (
				!this.deps.chat &&
				this.deps.askToStart !== undefined &&
				startsOnItsOwn(this.deps.askToStart(), draft.profile.difficulty) &&
				// D-118: a task whose estimate is over $1 asks first, whatever ask_to_start says.
				!(this.credits?.kind === "run" && this.credits.asks)
			) {
				// No question: the requirements are shown and the task starts (6 Nov 2026). A folder that is not ready,
				// or a start that fails, still stops at the card with what to do.
				this.startedOnItsOwn = true;
				this.phase = { kind: "gate", selected: 0 };
				this.gateAt = this.host.now();
				void this.go("start");
			} else {
				this.phase = { kind: "gate", selected: 0 };
				this.gateAt = this.host.now();
				// Typed into the prompt while it was read: the words stay there (↵ answers with them); else the card asks.
				if (this.host.editorText() === "") this.host.focus(this);
			}
		} catch (error) {
			this.phase = {
				kind: "failed",
				line: `I couldn't read that as a task: ${messageOf(error)}. It's back in the prompt.`,
			};
			this.host.setEditorText(this.request);
		} finally {
			this.stopClock?.();
			this.stopClock = undefined;
		}
		this.host.requestRender();
	}

	/** C03's "or type a change to the requirements": the request with the change, read again. */
	async revise(change: string): Promise<void> {
		this.request = `${this.request.replace(/[.\s]+$/u, "")}. ${change.trim()}`;
		this.phase = { kind: "understanding" };
		this.host.requestRender();
		await this.open();
	}

	/** T07's ctrl+g: the list as the person's editor left it, one requirement a line. */
	applyEditorText(text: string): void {
		if (this.phase.kind !== "editing") return;
		const texts = text
			.split("\n")
			.map((line) => line.replace(/^\s*R\d+\s+/u, "").trim())
			.filter(Boolean);
		this.updateEditing({ ...this.phase.state, texts, index: Math.min(this.phase.state.index, texts.length) });
		this.host.focus(this);
	}

	/** When the card started asking, or 0 before. */
	askedAt(): number {
		return this.gateAt;
	}

	/**
	 * The keys the card answers to while it asks, for typed answers (`prompt-answers.ts`): T06's letters on every
	 * layout (y is the yes, n the no, "edit", "queue" and "route" their words), and the numbered menu's digits on C03's
	 * card and P1's hand-off.
	 */
	answerKeys(): PromptKey[] {
		const draft = this.draft;
		if (this.phase.kind === "not-ready" && draft && !this.phase.fixing) return notReadyAnswerKeys(this.phase.issue);
		if (this.phase.kind === "at-zero" && this.credits?.kind === "zero" && !this.phase.waiting) {
			return this.credits.choices.map((_choice, index) => ({ key: String(index + 1) }));
		}
		if (this.phase.kind !== "gate" || !draft) return [];
		const keys: PromptKey[] = [
			{ key: "y", yes: true, words: ["start", "go"] },
			{ key: "n", no: true },
			{ key: "c", words: ["chat"] },
			{ key: "e", words: ["edit", "change"] },
			{ key: "r", words: ["route"] },
			{ key: "q", words: ["queue", "later"] },
		];
		const layout = this.layout();
		if (layout === "card" || layout === "handoff") {
			const labels =
				layout === "card" ? cardMenu(draft).map((item) => item.words) : HANDOFF_MENU.map((item) => item.words);
			for (const each of numberedKeys(labels)) keys.push({ key: each.key });
		}
		return keys;
	}

	/** The person chose `key` (typed as a word, or pressed): a digit picks that choice and confirms it. */
	answer(key: string): void {
		const draft = this.draft;
		if ((this.phase.kind === "not-ready" || this.phase.kind === "at-zero") && draft) {
			this.handleInput(key);
			return;
		}
		if (this.phase.kind !== "gate" || !draft) return;
		if (/^[1-9]$/u.test(key)) {
			const choice = this.choices(draft)[Number(key) - 1];
			if (choice) this.choose(choice);
			this.syncPrompt();
			return;
		}
		this.handleInput(key);
	}

	/** The draft as it stands, once read. */
	current(): TaskDraft | undefined {
		return this.draft;
	}

	state(): Phase["kind"] {
		return this.phase.kind;
	}

	/** The layout at the width last drawn. */
	layout(width = this.width || this.host.columns()): CardLayout {
		if (this.deps.chat) return "chat";
		return chooseLayout(width, this.deps.afterConversation === true);
	}

	/** P1 is asking: the hand-off's own box stands where the prompt would be, with only the status line under it. */
	private wantsPromptPlace(): boolean {
		return this.phase.kind === "gate" && this.layout() === "handoff";
	}

	/**
	 * Takes the prompt's place while P1 asks (an empty stand-in that passes keys to this card), or gives it back. Only
	 * when the place is free and the prompt is empty; only what this card put there is given back.
	 */
	syncPromptPlace(): void {
		const replace = this.host.replacePrompt;
		if (!replace) return;
		if (this.wantsPromptPlace()) {
			if (this.promptHold || this.host.promptReplacement?.() !== undefined || this.host.editorText() !== "") return;
			const hold: Component = {
				render: () => [],
				invalidate: () => {},
				handleInput: (data) => this.handleInput(data),
			};
			this.promptHold = hold;
			replace(hold);
			return;
		}
		const held = this.promptHold;
		if (!held) return;
		this.promptHold = undefined;
		if (this.host.promptReplacement === undefined || this.host.promptReplacement() === held) replace(undefined);
	}

	/** True while the card waits for the person: it has the keyboard then. */
	isOpen(): boolean {
		return (
			this.phase.kind === "understanding" ||
			this.phase.kind === "gate" ||
			this.phase.kind === "editing" ||
			this.phase.kind === "at-zero"
		);
	}

	/**
	 * The status line's words for the task while the card asks, in the activity's place (T06 "upload-limits · not
	 * started, your call", T07 "… · not started · editing requirements"). **Amendment, 31 Oct 2026 (canvas round 2,
	 * decision 13).** Every drawing says these now; C03's and P1's keys moved to `keyHint`, which the status line draws
	 * where T05 draws a hint.
	 */
	statusWords(): string | undefined {
		// T20: /chat's own words stay on the status line ("chat · 1 running").
		if (this.deps.chat && this.phase.kind !== "editing") return undefined;
		if (this.phase.kind === "editing") return `${this.draft?.name ?? "task"} · not started · editing requirements`;
		if (this.phase.kind === "at-zero") return `${this.draft?.name ?? "task"} · saved, out of credits`;
		if (this.phase.kind !== "gate") return undefined;
		return `${this.draft?.name ?? "task"} · not started, your call`;
	}

	/** The menu's keys while the card asks: C03's "↑↓ or 1–4 choose · …", P1's "enter go · esc cancel"; T06 says its own. */
	keyHint(): string | undefined {
		if (this.phase.kind === "at-zero") {
			return this.phase.waiting ? "esc stops waiting" : "↑↓ choose · enter pick · esc later";
		}
		if (this.phase.kind !== "gate") return undefined;
		const layout = this.layout();
		if (layout === "card") {
			const count = this.draft ? cardMenu(this.draft).length : 4;
			return `↑↓ or 1–${count} choose · enter confirm · esc back to chat, draft kept`;
		}
		if (layout === "handoff") return "enter go · esc cancel";
		return undefined;
	}

	handleInput(data: string): void {
		if (this.phase.kind === "at-zero") {
			this.atZeroKey(data, this.phase);
			return;
		}
		if (this.phase.kind === "not-ready") {
			this.notReadyKey(data, this.phase);
			this.syncPrompt();
			return;
		}
		if (this.phase.kind === "gate") this.gateKey(data, this.phase);
		else if (this.phase.kind === "editing") this.editKey(data, this.phase);
		else if (this.phase.kind === "understanding") {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.back();
			// Typing while it reads goes into the prompt, never lost: ↵ there answers once the card asks.
			else if (!matchesKey(data, "enter") && typedText(data)) this.host.typeIntoEditor(data);
		}
		this.syncPrompt();
	}

	/**
	 * The row that stands in the prompt's place now: T06's question on the fields, T07's keys while editing; none on
	 * C03's card and P1's hand-off (their numbered questions are in the card), or once answered.
	 */
	promptRow(width: number): string | undefined {
		const draft = this.draft;
		if (!draft) return undefined;
		if (this.phase.kind === "editing") return editingKeys(width);
		if (this.phase.kind === "not-ready") return this.notReadyKeys(this.phase, width);
		if (this.phase.kind === "gate" && this.layout(width) === "fields") return fieldsQuestion(draft, width);
		if (this.phase.kind === "gate" && this.layout(width) === "chat") return chatTaskQuestion(width);
		return undefined;
	}

	/** Takes the prompt's place while there is a row for it and the place is free; gives it back after. */
	syncPrompt(): void {
		const wanted = this.promptRow(this.width || this.host.columns()) !== undefined;
		const replace = this.host.replacePrompt;
		if (!replace) return;
		if (wanted && !this.inPrompt) {
			if (this.host.promptReplacement?.() !== undefined || this.host.editorText() !== "") return;
			this.inPrompt = new TaskCardPrompt(this);
			replace.call(this.host, this.inPrompt);
		} else if (!wanted && this.inPrompt) {
			const held = this.inPrompt;
			this.inPrompt = undefined;
			const now = this.host.promptReplacement?.();
			if (now === undefined || now === held) replace.call(this.host, undefined);
		}
	}

	render(width: number): string[] {
		this.width = width;
		// P1: while the hand-off asks, its box is the bottom of the screen; the prompt gives way (after this frame).
		if (this.wantsPromptPlace() !== (this.promptHold !== undefined)) queueMicrotask(() => this.syncPromptPlace());
		const draft = this.draft;
		if (this.phase.kind === "unclear") {
			const words = theme.fg("text", this.phase.line);
			return this.deps.chat
				? ["", ...youRows(this.request, width), "", relayLine(words, width)]
				: [
						"",
						cutLine(`${theme.fg("muted", "›")} ${theme.fg("text", this.request)}`, width),
						"",
						...wrapRows(`${theme.fg("accent", "●")} ${words}`, width),
					];
		}
		if ((this.phase.kind === "understanding" || !draft) && this.deps.chat) return this.chatReading(width);
		if (this.phase.kind === "understanding" || !draft) {
			const lines: string[] = [
				"",
				cutLine(`${theme.fg("muted", "›")} ${theme.fg("text", this.request)}`, width),
				"",
			];
			if (this.phase.kind === "understanding") {
				const seconds = Math.floor((this.host.now() - this.startedAt) / 1000);
				const glyph = theme.fg("working", runningGlyph(this.tick));
				lines.push(
					cutLine(
						`${glyph} ${theme.fg("text", "That reads as a task.")} ${theme.fg("dim", `Reading it the way Relay will test it · ${seconds}s · esc back to chat`)}`,
						width,
					),
				);
			} else if (this.phase.kind === "failed") lines.push(cutLine(theme.fg("warning", this.phase.line), width));
			return lines;
		}
		// The row in the prompt's place is not drawn twice (and the place is taken after this frame).
		if (this.promptRow(width) !== undefined) queueMicrotask(() => this.syncPrompt());
		if (this.phase.kind === "editing") {
			const editing = editingView(draft, this.phase.state, width);
			return ["", ...(this.inPrompt ? editing.slice(0, -2) : editing)];
		}
		// Started and attached to this chat: the request alone; the race block under it says the rest (T08, C04).
		if (this.phase.kind === "settled" && this.phase.folded) {
			const request = ["", cutLine(theme.fg("text", `› ${draft.request}`), width)];
			// Its run stopped after the card folded (3 Nov 2026): said under the request, never a silent vanish.
			return this.phase.stopped
				? [...request, "", ...wrapRows(theme.fg("warning", this.phase.stopped), width)]
				: request;
		}
		if (this.phase.kind === "at-zero" && this.credits?.kind === "zero") {
			const paint = themePaint(theme);
			const rows = [
				"",
				cutLine(`${theme.fg("muted", "›")} ${theme.fg("text", this.request)}`, width),
				"",
				...this.credits.lines(this.phase.waiting ? -1 : this.phase.selected).map((line) => paintLine(line, paint)),
			];
			if (this.phase.note) rows.push("", ...wrapRows(theme.fg("dim", this.phase.note), width));
			return rows.map((line) => truncateToWidth(line, width, ""));
		}
		const lines = ["", ...this.body(draft, width)];
		// D-118: FirstTask's rows for a task on Relay's models: the model, about what it costs, and where it stops.
		if (this.credits?.kind === "run" && this.phase.kind !== "failed" && this.phase.kind !== "not-ready") {
			const paint = themePaint(theme);
			lines.push("", ...this.credits.rows.map((line) => paintLine(line, paint)));
		}
		switch (this.phase.kind) {
			case "gate":
				if (this.phase.note) lines.push(cutLine(`  ${theme.fg("muted", this.phase.note)}`, width));
				if (this.phase.problem) lines.push("", ...wrapRows(theme.fg("warning", this.phase.problem), width));
				break;
			case "starting":
				lines.push(
					"",
					cutLine(
						theme.fg("dim", this.phase.how === "start" ? `Starting ${draft.name}…` : `Queueing ${draft.name}…`),
						width,
					),
				);
				break;
			case "settled":
				// What happens next and where to watch it: wrapped, never cut, so the command is always whole.
				lines.push("", ...wrapRows(this.phase.line, width));
				for (const more of this.phase.more ?? []) lines.push(...wrapRows(more, width));
				break;
			case "failed":
				lines.push("", cutLine(theme.fg("warning", this.phase.line), width));
				break;
			case "not-ready":
				lines.push("", ...this.notReadyLines(this.phase, width));
				break;
		}
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {}

	dispose(): void {
		const held = this.promptHold;
		this.promptHold = undefined;
		if (held && this.host.promptReplacement?.() === held) this.host.replacePrompt?.(undefined);
		this.stopClock?.();
		this.stopClock = undefined;
		if (this.checkTimer) clearTimeout(this.checkTimer);
		this.checkTimer = undefined;
	}

	/** The drawing for the layout; once answered, the drawing without its question. */
	private body(draft: TaskDraft, width: number): string[] {
		const asking = this.phase.kind === "gate";
		const selected = this.phase.kind === "gate" ? this.phase.selected : -1;
		switch (this.layout(width)) {
			case "card": {
				const lines = [requestRow(draft.request, width), "", ...cardView(draft, width, selected)];
				// The numbered question's box goes once it is answered: the last (items + 3) rows.
				return asking ? lines : lines.slice(0, lines.length - (cardMenu(draft).length + 3));
			}
			case "handoff": {
				const lines = handoffView(draft, width, selected, this.host.now());
				return asking ? lines : lines.slice(0, lines.length - (HANDOFF_MENU.length + 3));
			}
			case "chat": {
				const lines = chatTaskView(draft, width, runningNow(this.host));
				// Without a prompt to stand in (a host that cannot replace it), the question closes the rows.
				return asking && !this.inPrompt ? [...lines, "", chatTaskQuestion(width)] : lines;
			}
			default:
				return fieldsView(draft, width, {
					question: asking && !this.inPrompt,
					fullRead: this.phase.kind === "gate" && this.phase.fullRead === true,
				});
		}
	}

	/** T20 while the request is read: the person's words, then Relay's "That reads as a task." line. */
	private chatReading(width: number): string[] {
		const lines = ["", ...youRows(this.request, width), ""];
		if (this.phase.kind === "understanding") {
			const seconds = Math.floor((this.host.now() - this.startedAt) / 1000);
			const glyph = theme.fg("working", runningGlyph(this.tick));
			lines.push(
				relayLine(
					`${glyph} ${theme.fg("text", "That reads as a task.")} ${theme.fg("dim", `Reading it the way Relay will test it · ${seconds}s · esc back to chat`)}`,
					width,
				),
			);
		} else if (this.phase.kind === "failed") lines.push(relayLine(theme.fg("warning", this.phase.line), width));
		return lines;
	}

	/** The choices of the layout shown, in order. */
	private choices(draft: TaskDraft): CardChoice[] {
		const layout = this.layout();
		if (layout === "card") return cardMenu(draft).map((item) => item.choice);
		if (layout === "handoff") return HANDOFF_MENU.map((item) => item.choice);
		return ["start"];
	}

	private gateKey(data: string, phase: Extract<Phase, { kind: "gate" }>): void {
		const draft = this.draft;
		if (!draft) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.back();
			return;
		}
		const choices = this.choices(draft);
		if (matchesKey(data, "up") || matchesKey(data, "down")) {
			const step = matchesKey(data, "up") ? -1 : 1;
			this.phase = { ...phase, selected: (phase.selected + step + choices.length) % choices.length };
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.choose(choices[phase.selected] ?? "start");
			return;
		}
		if (matchesKey(data, "ctrl+o")) {
			this.phase = { ...phase, fullRead: !phase.fullRead };
			this.host.requestRender();
			return;
		}
		const key = decodeKittyPrintable(data) ?? data;
		if (/^[1-9]$/u.test(key) && this.layout() !== "fields") {
			const index = Number(key) - 1;
			if (index < choices.length) {
				this.phase = { ...phase, selected: index };
				this.host.requestRender();
			}
			return;
		}
		switch (key) {
			case "y":
			case "Y":
				this.choose("start");
				return;
			case "q":
			case "Q":
				this.choose("queue");
				return;
			case "e":
			case "E":
				this.choose("edit");
				return;
			case "n":
			case "N":
				// T20: in /chat, n is "keep chatting", the words asked there as a question.
				if (this.deps.chat) {
					this.sendAsChat();
					return;
				}
				// 20 Nov 2026: no means nothing starts and nothing is sent; the words wait in the prompt.
				this.settle(theme.fg("dim", CANCELLED_LINE));
				this.host.setEditorText(this.request);
				return;
			case "c":
			case "C":
				this.sendAsChat();
				return;
			case "r":
			case "R":
				this.phase = { ...phase, note: routeNote(draft) };
				this.host.requestRender();
				return;
		}
		// C03: anything else typed is a change to the requirements, written in the prompt.
		const typed = typedText(data);
		if (typed && this.layout() === "card") this.host.typeIntoEditor(data);
	}

	private choose(choice: CardChoice): void {
		const draft = this.draft;
		if (!draft) return;
		if (choice === "edit") {
			this.phase = {
				kind: "editing",
				state: { texts: draft.requirements.map((each) => each.text), index: 0, changed: [], checked: [] },
				original: draft.requirements,
			};
			this.host.requestRender();
			return;
		}
		if (choice === "queue") void this.go("queue");
		else if (choice === "start-first") void this.go("start", draft.route[0]?.agent);
		else void this.go("start");
	}

	private editKey(data: string, phase: Extract<Phase, { kind: "editing" }>): void {
		const draft = this.draft;
		if (!draft) return;
		const texts = [...phase.state.texts];
		let index = phase.state.index;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.keepEdits(texts);
			this.phase = { kind: "gate", selected: 0 };
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+g")) {
			// The list goes to the person's editor through the prompt's own ctrl+g; ↵ there brings it back.
			this.host.setEditorText(texts.join("\n"));
			this.host.typeIntoEditor("\x07");
			return;
		}
		if (matchesKey(data, "enter")) {
			this.keepEdits(texts);
			if (this.draft && this.draft.requirements.length === 0) {
				this.updateEditing({ ...phase.state, texts: [], index: 0 });
				this.host.showStatus("A task needs at least one requirement for Relay to test.");
				return;
			}
			void this.go("start");
			return;
		}
		if (matchesKey(data, "up")) index = Math.max(0, index - 1);
		else if (matchesKey(data, "down")) index = Math.min(texts.length, index + 1);
		else if (matchesKey(data, "backspace")) {
			const text = texts[index];
			if (text === undefined) {
				// On "+ add": nothing to delete.
			} else if (text.length === 0) {
				texts.splice(index, 1);
				index = Math.max(0, index - 1);
			} else {
				texts[index] = [...text].slice(0, -1).join("");
			}
		} else {
			const typed = typedText(data);
			if (typed) {
				if (index === texts.length) texts.push(typed);
				else texts[index] = `${texts[index] ?? ""}${typed}`;
			}
		}
		this.updateEditing({ ...phase.state, texts, index });
	}

	/** The edit as it stands, its "changed" lines now and its "checked" lines once the model has restated them. */
	private updateEditing(state: EditingState): void {
		if (this.phase.kind !== "editing") return;
		const original = this.phase.original;
		const changed = changedWords(original, state.texts);
		const checked = changed.length === 0 ? [] : state.checked;
		this.phase = { kind: "editing", original, state: { ...state, changed, checked } };
		this.host.requestRender();
		this.scheduleCheck();
	}

	/** Each changed line restated as a test, 600 ms after the last key (T07's "checked R4 is still testable: …"). */
	private scheduleCheck(): void {
		if (!this.deps.check) return;
		if (this.checkTimer) clearTimeout(this.checkTimer);
		this.checkTimer = setTimeout(() => {
			this.checkTimer = undefined;
			void this.runCheck();
		}, 600);
		this.checkTimer.unref?.();
	}

	private async runCheck(): Promise<void> {
		if (this.phase.kind !== "editing" || !this.deps.check) return;
		const { original, state } = this.phase;
		const lines: string[] = [];
		for (const [index, text] of state.texts.entries()) {
			const words = text.replace(/\s+/gu, " ").trim();
			if (!words || original[index]?.text === words) continue;
			const test = await this.deps.check(words).catch(() => undefined);
			if (test) lines.push(`R${index + 1} is still testable: ${test}`);
		}
		if (this.phase.kind !== "editing" || this.phase.state.texts !== state.texts) return;
		this.phase = { ...this.phase, state: { ...this.phase.state, checked: lines } };
		this.host.requestRender();
	}

	private keepEdits(texts: readonly string[]): void {
		if (!this.draft) return;
		this.draft = editDraft(this.draft, texts);
	}

	/** The sentence, wrapped, and the keys that answer it (each one does what it says; Esc goes back to the card). */
	private notReadyLines(phase: Extract<Phase, { kind: "not-ready" }>, width: number): string[] {
		const words = repoIssueWords(phase.issue);
		const lines = wrapTextWithAnsi(theme.fg("warning", words.sentence), Math.max(20, width - 2)).map((line) =>
			cutLine(line, width),
		);
		if (phase.note) lines.push(cutLine(theme.fg("warning", phase.note), width));
		// In the prompt's place when the card holds it (T06/T20 layouts); under the sentence otherwise.
		if (!this.inPrompt) lines.push(this.notReadyKeys(phase, width));
		return lines;
	}

	private notReadyKeys(phase: Extract<Phase, { kind: "not-ready" }>, width: number): string {
		const words = repoIssueWords(phase.issue);
		if (phase.fixing) return cutLine(theme.fg("dim", `${words.key?.does ?? "Fixing"}…`), width);
		const keys = [
			...(words.key ? [`${words.key.key} ${words.key.does}`] : []),
			...(words.startAnyway ? [`enter ${phase.how === "start" ? "start" : "queue"} anyway`] : []),
			"esc back",
		];
		return cutLine(theme.fg("dim", keys.join(" · ")), width);
	}

	private notReadyKey(data: string, phase: Extract<Phase, { kind: "not-ready" }>): void {
		if (phase.fixing) return;
		const words = repoIssueWords(phase.issue);
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "n" || data === "N") {
			this.phase = { kind: "gate", selected: 0 };
			this.host.requestRender();
			return;
		}
		const yes = matchesKey(data, "enter") || data === "y" || data === "Y";
		if (words.startAnyway && yes) {
			void this.go(phase.how, phase.only, true);
			return;
		}
		// y, "yes" or Enter right after the card's own "y start" (the founder's habit, screenshots 1 and 4): never a
		// dead end, and never a commit or a `git init` without its own key. It says which key does what.
		if (yes) {
			this.phase = {
				...phase,
				note: words.key
					? `Press ${words.key.key} to ${words.key.does}, or esc to go back.`
					: "Esc goes back to the card.",
			};
			this.host.requestRender();
			return;
		}
		if (words.key && data.toLowerCase() === words.key.key) {
			this.phase = { ...phase, fixing: true, note: undefined };
			this.host.requestRender();
			void (async () => {
				try {
					await this.deps.start.fix?.(phase.issue);
				} catch (error) {
					this.phase = { ...phase, fixing: false, note: `git said: ${gitFailureLine(error)}` };
					this.host.requestRender();
					return;
				}
				await this.go(phase.how, phase.only);
			})();
		}
	}

	private async go(how: "start" | "queue", only?: string, skipPreflight = false): Promise<void> {
		const draft = this.draft;
		if (!draft || this.phase.kind === "starting") return;
		// The answer is taken the moment it is given, before the folder is checked (integration, 1 Nov 2026): while
		// the preflight ran the card still asked, so the "e" and "s" of a typed "yes" reached the card as "edit" and a
		// letter of the requirement ("header rows"), and the task was added twice.
		this.phase = { kind: "starting", how };
		this.host.requestRender();
		if (!skipPreflight && this.deps.start.preflight) {
			const ready = await this.deps.start.preflight().catch(() => undefined);
			if (ready?.issue) {
				this.phase = { kind: "not-ready", how, ...(only ? { only } : {}), issue: ready.issue };
				// A card that started on its own never had the keyboard: it takes it now, for the fix's key.
				if (this.startedOnItsOwn && this.host.editorText() === "") this.host.focus(this);
				this.syncPrompt();
				this.host.requestRender();
				return;
			}
		}
		this.host.focusEditor();
		this.host.requestRender();
		try {
			// D-118: a task on Relay's models carries its spend limit as its budget, so the queue stops it there.
			const budgetUsd = this.credits?.kind === "run" ? this.credits.limitUsd : undefined;
			const choice = {
				...(only ? { only: [only] } : {}),
				...(budgetUsd !== undefined ? { budgetUsd } : {}),
			};
			const added =
				this.added ?? (await this.deps.start.add(draft, Object.keys(choice).length > 0 ? choice : undefined));
			this.added = added;
			if (how === "queue") {
				this.settle(`${theme.fg("dim", "○")} ${theme.fg("text", `Queued ${added.name}, not started.`)}`, false, [
					theme.fg("dim", `  /status shows it · ${APP_NAME} queue run starts it · keep chatting here`),
				]);
			} else {
				const run = await this.deps.start.run({
					taskId: added.taskId,
					stopped: (error) => this.stoppedLater(error),
				});
				const agents = only ? [only] : draft.route.map((row) => row.agent);
				const who =
					agents.length > 1
						? `${agents.length} agents`
						: agents[0] === "relay"
							? "Relay's own agent"
							: (agents[0] ?? "one agent");
				if (run === "already-running") {
					// What happens next and where to watch it, each on its own row so the command is never cut.
					this.settle(
						`${theme.fg("working", "●")} ${theme.fg("text", `Started ${added.name}`)} ${theme.fg("dim", `· ${who} · the run already working this repo's queue took it`)}`,
						false,
						[
							theme.fg(
								"dim",
								`  /watch ${added.name} follows it · /status shows every task · keep chatting here`,
							),
						],
					);
				} else if (this.startedOnItsOwn) {
					// Started without a question (6 Nov 2026): the requirements stay on the card, since nobody was asked to
					// read them, and the line says how to stop it and how to be asked next time.
					this.settle(
						`${theme.fg("working", "●")} ${theme.fg("text", `Started ${added.name}`)} ${theme.fg("dim", `· ${who} · attached to this chat · /watch ${added.name}`)}`,
						false,
						[
							theme.fg(
								"dim",
								`  Started on its own · /stop ${added.name} stops it · /settings › ask to start to be asked first`,
							),
						],
					);
				} else {
					// Attached to this chat: the card folds to the request, and the race block in the chat draws the
					// steps and the agents (canvas round 2, 31 Oct 2026: T08 "● Understood … ● Started", C04 "● Task …").
					this.settle(
						`${theme.fg("working", "●")} ${theme.fg("text", `Started ${added.name}`)} ${theme.fg("dim", `· ${who} · attached to this chat · /watch ${added.name}`)}`,
						true,
					);
				}
			}
			void this.host.refreshBoard();
		} catch (error) {
			// Not a dead end (1 Nov 2026): the card asks again with one plain sentence on what went wrong, so the person
			// can fix it and press y again, and nothing raw (git's own output, a stack) reaches the chat; the raw detail
			// goes to the client log (decision 21).
			logClientError(`couldn't ${how} a task`, error);
			this.phase = { kind: "gate", selected: 0, problem: startProblem(how, error) };
			if (this.host.editorText() === "") this.host.focus(this);
			this.host.requestRender();
		}
	}

	/** The run started for this card stopped without the task after the card folded: one line under the request. */
	private stoppedLater(error: unknown): void {
		logClientError("a started task's run stopped before it took the task", error);
		if (this.phase.kind !== "settled") return;
		this.phase = { ...this.phase, stopped: laterStopProblem(error) };
		this.host.requestRender();
	}

	/** Esc: the card closes, the message goes back in the prompt as a draft. */
	/** `c` (and `n` in /chat): not a task; the words go to the chat as they were typed. */
	private sendAsChat(): void {
		this.settle(theme.fg("dim", "Sent to the chat as you wrote it, not as a task."));
		this.deps.sendToChat(this.request);
	}

	private back(): void {
		this.settle(theme.fg("dim", "Back to the chat. Your message is in the prompt."));
		this.host.setEditorText(this.request);
	}

	/** AtZero: the task is saved in the queue, not started, so a top-up made anywhere can start it. */
	private async saveAtZero(): Promise<void> {
		const draft = this.draft;
		if (!draft || this.added) return;
		try {
			this.added = await this.deps.start.add(draft);
			this.deps.saveWaiting?.(this.added);
		} catch (error) {
			if (this.phase.kind === "at-zero")
				this.phase = { ...this.phase, note: `Couldn't save the task: ${messageOf(error)}.` };
			this.host.requestRender();
		}
	}

	/** AtZero's keys: ↑↓ or a number choose, ↵ picks, Esc leaves it for later; Esc while topping up stops waiting. */
	private atZeroKey(data: string, phase: Extract<Phase, { kind: "at-zero" }>): void {
		const gate = this.credits;
		if (gate?.kind !== "zero") return;
		if (phase.waiting) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) phase.waiting.abort();
			return;
		}
		const choices = gate.choices;
		if (matchesKey(data, "up") || matchesKey(data, "down")) {
			const step = matchesKey(data, "up") ? -1 : 1;
			this.phase = { ...phase, selected: (phase.selected + step + choices.length) % choices.length };
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.pickAtZero("later");
			return;
		}
		const key = decodeKittyPrintable(data) ?? data;
		if (/^[1-9]$/u.test(key)) {
			const picked = choices[Number(key) - 1];
			if (picked) this.pickAtZero(picked);
			return;
		}
		if (matchesKey(data, "enter")) this.pickAtZero(choices[phase.selected] ?? "later");
	}

	private pickAtZero(choice: "own" | "topup" | "later"): void {
		const gate = this.credits;
		const name = this.added?.name ?? this.draft?.name ?? "the task";
		if (gate?.kind !== "zero") return;
		if (choice === "own" && gate.ownAgent) {
			// On the person's own plan: nothing about credits applies to it any more.
			this.credits = undefined;
			void this.go("start", gate.ownAgent, true);
			return;
		}
		if (choice === "later") {
			this.settle(`${theme.fg("dim", "○")} ${theme.fg("text", `Saved ${name} for later.`)}`, false, [
				theme.fg("dim", `  ${APP_NAME} topup adds credits and starts it · ${APP_NAME} queue run runs it any time`),
			]);
			return;
		}
		void this.topUpAndRun();
	}

	/** AtZero's "Top up and run it": the page opens, the card waits for the credits, then the task starts. */
	private async topUpAndRun(): Promise<void> {
		if (this.phase.kind !== "at-zero" || !this.deps.topUp) {
			if (this.phase.kind === "at-zero") {
				this.phase = {
					...this.phase,
					note: `Top up with ${APP_NAME} topup in a shell; the saved task starts once the credits arrive.`,
				};
				this.host.requestRender();
			}
			return;
		}
		const waiting = new AbortController();
		this.phase = {
			kind: "at-zero",
			selected: this.phase.selected,
			waiting,
			note: "The top-up page is open in your browser. Waiting for your credits; nothing is charged here. Esc stops waiting.",
		};
		this.host.requestRender();
		const added = await this.deps.topUp(waiting.signal).catch(() => undefined);
		if (added === undefined) {
			this.phase = {
				kind: "at-zero",
				selected: this.phase.kind === "at-zero" ? this.phase.selected : 0,
				note: "No credits arrived yet. A top-up paid later still arrives; pick again once it has.",
			};
			this.host.requestRender();
			return;
		}
		this.credits = undefined;
		this.host.appendToChat(new CreditsLines([topUpLines.added(added, this.added?.name ?? this.draft?.name)]));
		void this.go("start", undefined, true);
	}

	private settle(line: string, folded = false, more?: string[]): void {
		this.phase = {
			kind: "settled",
			line,
			...(more && more.length > 0 ? { more } : {}),
			...(folded ? { folded } : {}),
		};
		this.syncPrompt();
		this.dispose();
		if (this.focused) this.host.focusEditor();
		this.host.requestRender();
	}
}

/** T06, T07: the card's question, or its editing keys, between the prompt's two rules, in the prompt's place. */
class TaskCardPrompt implements Component, Focusable {
	focused = false;

	constructor(private readonly card: TaskCard) {}

	render(width: number): string[] {
		const row = this.card.promptRow(width);
		if (row === undefined) {
			queueMicrotask(() => this.card.syncPrompt());
			return [];
		}
		return [rule(width), truncateToWidth(row, width, "…"), rule(width)];
	}

	/** Its keys are the card's. */
	handleInput(data: string): void {
		this.card.handleInput(data);
	}

	invalidate(): void {}
}

/** A line of the card's own words, wrapped rather than cut: a question is never half shown. */
function wrapRows(text: string, width: number): string[] {
	// Continuation rows sit under the words, two columns in, as the card's own rows do.
	return wrapTextWithAnsi(text, Math.max(10, width - 4)).map((row, index) =>
		index === 0 ? row : `  ${row.trimStart()}`,
	);
}

/**
 * Added 1 Nov 2026 (developer-grade round): a line Relay says in the chat in place of a card that would be wrong to
 * show (a message that points at something said before, with nothing said before; a folder that is not a repository).
 * The person's words stay in the prompt; ↵ again sends them to the chat as they are.
 */
export class FlowNote implements Component {
	constructor(
		private readonly request: string,
		private readonly words: string,
	) {}

	render(width: number): string[] {
		return [
			"",
			cutLine(`${theme.fg("muted", "›")} ${theme.fg("text", this.request)}`, width),
			"",
			...wrapRows(`${theme.fg("accent", "●")} ${theme.fg("text", this.words)}`, width),
		];
	}

	invalidate(): void {}
}

/** "update it in github" with nothing before it: what "it" is, asked once. */
export const POINTING_QUESTION =
	'What should "it" be? Say the change and where, for example "update the install steps in README.md". Your words are still in the prompt; enter again sends them to the chat as they are.';

/** A task said in a folder that is not a git repository (the home folder, say). */
export function notAProjectLine(folder: string): string {
	return `Tasks run in a git repository, and ${folder} isn't one. Run ${APP_NAME} in a repository's folder to start one. Your words are still in the prompt; enter again asks the chat instead.`;
}

/** True when `cwd` is a folder that exists and is in no project's git repository (`findGitPaths`). */
function outsideProject(cwd: string): boolean {
	return existsSync(cwd) && findGitPaths(cwd) === null;
}

/** How many tasks run now, by the chat's last read of the board (T20's "runs alongside the 1 task already running"). */
function runningNow(host: ChatSurfaceHost): number {
	return host.board()?.views.filter((view) => view.state === "running").length ?? 0;
}

/** What `r` says: the route is the router's, chosen at the start. */
function routeNote(draft: TaskDraft): string {
	// D-117: on Relay models, which model writes it, which tries again and which reviews.
	if (draft.relayModels) return draft.relayModels;
	if (draft.route.every((row) => row.agent === "relay")) {
		return `Neither claude nor codex is signed in here, so Relay's own agent works it. ${APP_NAME} agents connects them; with both, the router picks one for each task, and the other tries if it fails.`;
	}
	return `The router picks the agents when the task starts, from what was proven on tasks like it here; this is its likely pick. ${APP_NAME} router shows its table, and ${APP_NAME} router allow or deny changes it for every task.`;
}

/** Printable text a key or a paste carries, newlines and controls dropped. */
function typedText(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty) return kitty;
	const pasted = data.replace(/\x1b\[200~|\x1b\[201~/gu, "");
	if (pasted.includes("\x1b")) return undefined;
	const text = pasted.replace(/[\r\n\t]+/gu, " ").replace(/\p{Cc}/gu, "");
	return text.length > 0 ? text : undefined;
}

/**
 * The keys the not-ready sentence answers to when typed as words: its fix key (and the fix's own word, "commit" or
 * "init"), y (Enter's start-anyway, or a pointer to the fix key) and n (back to the card).
 */
export function notReadyAnswerKeys(issue: RepoIssue): PromptKey[] {
	const words = repoIssueWords(issue);
	const keys: PromptKey[] = [];
	if (words.key) {
		const word = issue.kind === "not-git" ? "init" : "commit";
		keys.push({ key: words.key.key, words: [word] });
	}
	keys.push({ key: "y", yes: true }, { key: "n", no: true });
	return keys;
}

/**
 * Why a start or a queue failed, as one plain sentence with what fixes it (decision 21). A repository with no commits
 * has nothing to branch from (the founder's case: git's "ambiguous argument 'HEAD'" was shown raw); anything else is
 * the error's first line, without the command that failed, and where the detail is.
 */
export function startProblem(how: "start" | "queue", error: unknown): string {
	// The run started and stopped before it took the task (3 Nov 2026): the task is queued, and the card says why.
	if (error instanceof Error && error.name === "RunDidNotStartError") {
		const { reason, logFile } = error as Error & { reason?: string; logFile?: string };
		const why = reason
			? `its run stopped before it took it (${reason.replace(/\.$/u, "")})`
			: "its run stopped before it took it";
		const log = logFile ? `, and the run's log is ${displayFolder(logFile)}` : "";
		return `Your task didn't start: ${why}. It's still queued: press y to try again; ${APP_NAME} doctor checks this install${log}.`;
	}
	const message = messageOf(error);
	if (
		/unknown revision|ambiguous argument 'HEAD'|does not have any commits|bad default revision 'HEAD'/iu.test(message)
	) {
		return `I couldn't ${how} it: this repository has no commits yet, so there is nothing to branch from. Make a first commit (git add -A && git commit -m "first commit"), then press y again.`;
	}
	const lines = message
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	// "Command failed: git …" names the command, not the reason: the line after it says why.
	const reason = lines.find((line) => !/^Command failed:/u.test(line)) ?? lines[0] ?? "an unknown error";
	const first = reason.replace(/^(?:fatal|error):\s*/iu, "");
	return `I couldn't ${how} it: ${first.length > 160 ? `${first.slice(0, 159)}…` : first}. Press y to try again; ${APP_NAME} doctor shows the detail.`;
}

/**
 * A run that stopped without the task after the card folded (3 Nov 2026): the card no longer asks, so the line names
 * the command that starts it again.
 */
export function laterStopProblem(error: unknown): string {
	const { reason, logFile } = error as { reason?: string; logFile?: string };
	const why = reason
		? `its run stopped before it took it (${reason.replace(/\.$/u, "")})`
		: "its run stopped before it took it";
	const log = logFile ? `, and the run's log is ${displayFolder(logFile)}` : "";
	return `Your task didn't start: ${why}. It's still queued: ${APP_NAME} queue run starts it again; ${APP_NAME} doctor checks this install${log}.`;
}

/** D-118: whether the queue's model (the global default, as `relay queue run` reads it) is one of Relay's. Files only. */
function queueRunsOnRelayModels(cwd: string): boolean {
	try {
		return isRelayModelProvider(SettingsManager.create(cwd).getDefaultProvider());
	} catch {
		return false;
	}
}

/** AtZero's top-up in the chat: the site's /topup page in the browser, then the credits as they arrive. */
async function chatTopUp(signal: AbortSignal, host: ChatSurfaceHost): Promise<number | undefined> {
	const [{ loadRelayAccount }, { refreshCredits }, { takeWaitingTask, topUpPageUrl, waitForCredits }] =
		await Promise.all([
			import("../../../core/relay-account/store.js"),
			import("../../../core/relay-credits/credits.js"),
			import("../../../core/relay-credits/topup.js"),
		]);
	const account = loadRelayAccount();
	if (!account?.server) return undefined;
	const read = async () => (await refreshCredits())?.credits;
	const before = await read();
	if (!before) return undefined;
	host.openUrl(topUpPageUrl(account.server));
	const outcome = await waitForCredits(before, {
		credits: read,
		sleep: (ms, stop) =>
			new Promise((resolve) => {
				const timer = setTimeout(resolve, ms);
				stop.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve();
				});
			}),
		now: () => host.now(),
		signal,
	});
	if (outcome.kind !== "added") return undefined;
	// The chat starts the task itself: `relay topup` in a shell must not start it a second time.
	takeWaitingTask();
	return outcome.amount;
}

function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/\.$/u, "");
}

export interface TaskCardPartOptions {
	/** How a request is read; the chat's real ports unless given. */
	understand?: (request: string, host: ChatSurfaceHost) => Promise<TaskDraft>;
	/** How a task is added and started; the queue's own unless given. */
	start?: (host: ChatSurfaceHost) => TaskStartPorts;
	/** How a changed requirement is restated as a test (T07); the chat's model unless given. */
	check?: (requirement: string, host: ChatSurfaceHost) => Promise<string | undefined>;
	/** True when the folder is in no git repository, so a task cannot run there; the real check unless given. */
	outsideProject?: (cwd: string) => boolean;
	/** Whether a card asks before starting (6 Nov 2026); the repository's `[tasks] ask_to_start` unless given. */
	askToStart?: (host: ChatSurfaceHost) => AskToStart;
	/** D-118: how a task on Relay's models runs, or that the credits are at zero; this machine's unless given. */
	credits?: (draft: TaskDraft, host: ChatSurfaceHost) => Promise<CreditsGate | undefined>;
	/** D-118: AtZero's top-up; opens relayevals.com/topup and waits for the credits unless given. */
	topUp?: (signal: AbortSignal, host: ChatSurfaceHost) => Promise<number | undefined>;
}

/**
 * The part that turns a chat message into a task card (T20): ↵ on a message that reads as a task (`looksLikeTask`),
 * while the chat's own agent is not answering, opens the card instead of sending it. Never while an @ file name is
 * still being completed, never for a command. One card at a time.
 */
export function taskCardPart(options: TaskCardPartOptions = {}): ChatSurfacePart {
	return {
		id: "task-card",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			let open: TaskCard | undefined;
			const understand =
				options.understand ??
				(async (request: string, chat: ChatSurfaceHost) => {
					const { chatDraftPorts } = await import("./task-card-ports.js");
					return understandRequest(request, await chatDraftPorts(chat.cwd()));
				});
			const start = (chat: ChatSurfaceHost): TaskStartPorts => {
				if (options.start) return options.start(chat);
				let ports: Promise<TaskStartPorts> | undefined;
				const real = () => {
					ports ??= import("./task-card-ports.js").then(({ queueStartPorts }) => queueStartPorts(chat.cwd()));
					return ports;
				};
				return {
					add: async (draft, choice) => (await real()).add(draft, choice),
					run: async (watch) => (await real()).run(watch),
					preflight: async () => (await real()).preflight?.() ?? { notes: [] },
					fix: async (issue) => (await real()).fix?.(issue),
				};
			};
			const check =
				options.check ??
				(async (requirement: string, chat: ChatSurfaceHost) => {
					const { checkRequirement } = await import("./task-card-ports.js");
					return checkRequirement(chat.cwd(), requirement);
				});
			// C03 or P1: whether something was said in this chat before the task (a question, an answer).
			let conversation = false;
			// The words a FlowNote answered, so ↵ again on the same words sends them to the chat as they are.
			let noted: string | undefined;
			const notProject = options.outsideProject ?? outsideProject;
			// Every typed answer ("yes", "no", "2", "queue") reaches the open card, whoever has the keyboard.
			const stopPrompt = surface.addPrompt({
				id: "task-card",
				// The card's question, and the not-ready sentence's keys (a typed "no" goes back, "commit" commits).
				asking: () => open?.state() === "gate" || open?.state() === "not-ready" || open?.state() === "at-zero",
				askedAt: () => open?.askedAt() ?? 0,
				keys: () => open?.answerKeys() ?? [],
				answer: (key) => open?.answer(key),
				state: () => open?.state() ?? "none",
			});
			// The card's keys on an empty prompt, even when the prompt has the keyboard (a board refresh, a click):
			// what the card shows always answers.
			const stopCardKeys = surface.addKeyHandler({
				id: "task-card.keys",
				handle(data, context) {
					const card = open;
					// D-118: AtZero's keys (↑↓, a number, ↵, Esc) answer it from an empty prompt too.
					if (card?.state() === "at-zero" && context.editorFocused && context.editorEmpty) {
						const key = typedText(data);
						const control =
							matchesKey(data, "escape") ||
							matchesKey(data, "enter") ||
							matchesKey(data, "up") ||
							matchesKey(data, "down");
						if (!control && !(key && /^[1-9]$/u.test(key))) return false;
						card.handleInput(data);
						return true;
					}
					if (!card || card.state() !== "gate" || !context.editorFocused || !context.editorEmpty) return false;
					const layout = card.layout();
					const menu = layout === "card" || layout === "handoff";
					const letter = typedText(data);
					const shown =
						letter !== undefined &&
						letter.length === 1 &&
						card.answerKeys().some((each) => each.key.toLowerCase() === letter.toLowerCase());
					const control =
						matchesKey(data, "escape") ||
						matchesKey(data, "enter") ||
						matchesKey(data, "ctrl+o") ||
						(menu && (matchesKey(data, "up") || matchesKey(data, "down")));
					if (!shown && !control) return false;
					card.handleInput(data);
					return true;
				},
			});
			// The chat's own last reply, as text, for the task it may have offered (C02 → C03).
			let lastReply: string | undefined;
			const stopReplies = surface.onAgentEvent((event) => {
				if (event.type !== "agent_end") return;
				const text = replyText(event.messages);
				if (text) {
					lastReply = text;
					conversation = true;
				}
			});
			// T06/T07: the status line's left side says the task waits on the person while the card asks.
			// The task's own words ("upload-limits · not started, your call") stand in for the counts (focus); the card's
			// keys (C03, P1) are a hint on the right, where T05 draws one.
			const stopFocus = surface.addStatusSegment({
				id: "task-card.state",
				side: "left",
				order: 5,
				focus: true,
				render: () => {
					const words = open?.statusWords();
					return words ? theme.fg("muted", words) : undefined;
				},
			});
			const stopHint = surface.addStatusSegment({
				id: "task-card.keys",
				side: "keys",
				order: 30,
				render: () => open?.keyHint(),
			});
			const stopKeys = surface.addKeyHandler({
				id: "task-card.detect",
				handle(data, context) {
					if (!context.editorFocused || context.streaming || !matchesKey(data, "enter")) return false;
					const text = host.editorText();
					if (open?.isOpen()) {
						// The prompt's words while the card asks: a change to the requirements (C03), or the list back
						// from the person's editor (T07's ctrl+g). A typed answer ("yes", "2") never gets here: the
						// answer layer took it (`prompt-answers.ts`). A command runs, and a question goes to the chat;
						// the card keeps asking under them.
						const card = open;
						const said = text.trim();
						if (!said || /^[/!]/u.test(said)) return false;
						if (card.state() === "understanding") {
							host.showStatus(
								"Still reading the task. Your words stay in the prompt; enter sends them once it asks.",
							);
							return true;
						}
						if (card.state() === "gate" && /\?\s*$/u.test(said)) return false;
						host.setEditorText("");
						if (card.state() === "editing") card.applyEditorText(text);
						else if (card.state() === "gate") {
							host.focus(card);
							void card.revise(text);
						}
						return true;
					}
					// ↵ again on words a note answered: they go to the chat as they are.
					if (noted !== undefined && text.trim() === noted) {
						noted = undefined;
						conversation = true;
						return false;
					}
					// C03: "yes do that, …" takes up the task the chat's last reply offered (C02's "I can turn it into a
					// task, for example: …"); the offer and the person's words are read together.
					const offer = conversation && lastReply ? offeredTask(lastReply) : undefined;
					let accepted = offer !== undefined && acceptsOffer(text);
					if ((!accepted && !looksLikeTask(text)) || completingFileName(text)) {
						if (text.trim() && !/^[/!]/u.test(text.trim())) conversation = true;
						return false;
					}
					// "update it in github", "fix that please": words that point at something said before. With an
					// offer on the table they take it up; after a conversation the chat's model has what "it" is and
					// answers (or offers a real task, which "yes" then takes up); with nothing before, Relay asks.
					if (!accepted && pointsElsewhere(text)) {
						if (offer !== undefined) accepted = true;
						else if (conversation) return false;
						else {
							noted = text.trim();
							host.appendToChat(new FlowNote(noted, POINTING_QUESTION));
							host.focusEditor();
							return true;
						}
					}
					// Tasks run in a repository: in the home folder or any folder outside one, say so, never a card
					// that fails on start.
					if (notProject(host.cwd())) {
						noted = text.trim();
						host.appendToChat(new FlowNote(noted, notAProjectLine(displayFolder(host.cwd()))));
						host.focusEditor();
						return true;
					}
					// T20: said in /chat, the card is drawn in /chat's form and its `n` asks /chat.
					const chatMode = chatModeOf(surface);
					const inChat = chatMode?.active() === true;
					const card = new TaskCard(host, text.trim(), {
						understand: (request) =>
							understand(
								accepted ? [offer, afterAcceptance(request)].filter(Boolean).join("; ") : request,
								host,
							),
						start: start(host),
						check: (requirement) => check(requirement, host),
						afterConversation: conversation || host.isStreaming(),
						...(inChat ? { chat: true } : {}),
						askToStart: () => (options.askToStart ? options.askToStart(host) : readAskToStart(host.cwd())),
						credits: (draft) =>
							options.credits
								? options.credits(draft, host)
								: queueRunsOnRelayModels(host.cwd())
									? import("./credits-card.js").then(({ creditsGate }) => creditsGate(draft, host.cwd()))
									: undefined,
						topUp: (signal) => (options.topUp ? options.topUp(signal, host) : chatTopUp(signal, host)),
						saveWaiting: (task) => {
							void import("../../../core/relay-credits/topup.js").then(({ saveWaitingTask }) =>
								saveWaitingTask({ repoPath: host.cwd(), ...task, at: new Date(host.now()).toISOString() }),
							);
						},
						sendToChat: (message) => {
							if (inChat && chatMode?.active()) {
								chatMode.ask(message, { echo: false });
								return;
							}
							host.setEditorText(message);
							host.typeIntoEditor("\r");
						},
					});
					conversation = true;
					open = card;
					host.setEditorText("");
					host.appendToChat(card);
					host.focus(card);
					void card.open();
					return true;
				},
			});
			return () => {
				stopPrompt();
				stopCardKeys();
				stopKeys();
				stopFocus();
				stopHint();
				stopReplies();
				open?.dispose();
			};
		},
	};
}

/** The text of the last assistant message among a reply's messages, or undefined. */
export function replyText(messages: ChatAgentEvent["messages"]): string | undefined {
	for (const message of [...(messages ?? [])].reverse()) {
		if (message.role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return undefined;
		const text = content
			.map((part) =>
				part && typeof part === "object" && (part as { type?: unknown }).type === "text"
					? String((part as { text?: unknown }).text ?? "")
					: "",
			)
			.join("");
		return text || undefined;
	}
	return undefined;
}

/** True while the prompt ends in an @ file name being completed, where ↵ picks the file rather than sending. */
function completingFileName(text: string): boolean {
	return /(?:^|\s)@[^\s]*$/u.test(text);
}
