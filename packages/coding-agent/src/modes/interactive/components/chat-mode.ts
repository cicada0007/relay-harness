/**
 * T20 · /CHAT, AND TURNING IT INTO A TASK (design spec 09b; decision 15, 1 Nov 2026). `/chat` (T18's "talk about the
 * code, change nothing") puts the chat in a mode where the chat's own model answers questions about the code with
 * read-only tools: it can read files, search them, list folders and read the git history, and it can never change
 * anything. That rule is the tool list the turn's agent is given (`core/chat-mode`), not an instruction.
 *
 * - **Entering:** `/chat` from the prompt or the / palette; the chat shows `› /chat` and the header "chat · <repo> ·
 *   <model> · reads the repo, never writes to it". `/chat <question>` enters and asks at once.
 * - **Asking:** each message is a turn: `you` (inverse) and the words, then `relay` and the answer, with the reads
 *   collapsed under it to one line naming the targets ("Read src/api/upload.ts, src/lib/share.ts · PR #142   ctrl+o
 *   full transcript"); ctrl+o lists every call. Earlier turns of this /chat go with each question.
 * - **A task:** a message that reads as a task (`looksLikeTask`, the task card's own test) is not answered: the task
 *   card part opens its card in T20's form ("That's a task, not a question. From this conversation:", the
 *   requirements, proof, scope, size) and asks "? Start it as a task?   Y start   e edit requirements   n keep
 *   chatting". Nothing starts until Y, through the card's own start; `n` sends the message to /chat as a question.
 * - **The status line:** "chat" where the counts start ("scriptonia main · chat · 1 running"), and "esc leave chat"
 *   before "? keys".
 * - **Leaving:** Esc on an empty prompt (while an answer streams, Esc stops it first). Slash commands keep working
 *   inside /chat.
 */

import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { type Component, matchesKey, motionClock, runningGlyph } from "@relay/tui";
import { looksLikeTask } from "../../../core/tasks/draft.js";
import { theme } from "../theme/theme.js";
import {
	type ChatToolRow,
	chatHeaderRows,
	chatModelWords,
	relayLine,
	relayRows,
	toolRows,
	youRows,
} from "./chat-mode-views.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart, ChatTurnUpdate } from "./chat-surface.js";
import { countWords, NEEDS_YOU_STATES } from "./status-line.js";

/** `/chat` opened: the two rows it starts with. */
export class ChatModeHeader implements Component {
	constructor(
		private readonly repo: string,
		private readonly model: string,
	) {}

	render(width: number): string[] {
		return ["", ...chatHeaderRows(this.repo, this.model, width)];
	}

	invalidate(): void {}
}

/** One /chat turn in the transcript: the person's words (unless the task card already showed them), then Relay's. */
export class ChatTurnView implements Component {
	private answer = "";
	private status: ChatTurnUpdate["status"] = "running";
	private errorMessage: string | undefined;
	private tools: ChatToolRow[] = [];
	private tick = 0;
	private stopClock: (() => void) | undefined;

	constructor(
		readonly id: string,
		readonly question: string,
		private readonly options: { echo: boolean; expanded: () => boolean; requestRender: () => void },
	) {
		this.stopClock = motionClock.subscribe((tick) => {
			this.tick = tick.tick;
			if (tick.mode === "full") this.options.requestRender();
		});
	}

	update(event: ChatTurnUpdate): void {
		this.answer = event.answer;
		this.status = event.status;
		this.errorMessage = event.errorMessage;
		this.tools = event.tools ?? this.tools;
		if (event.status !== "running") this.finish();
	}

	/** The words Relay answered with, once it has. */
	answered(): string | undefined {
		return this.status === "complete" && this.answer ? this.answer : undefined;
	}

	isRunning(): boolean {
		return this.status === "running";
	}

	hasTools(): boolean {
		return this.tools.length > 0;
	}

	render(width: number): string[] {
		const lines: string[] = [];
		if (this.options.echo) lines.push("", ...youRows(this.question, width));
		lines.push("");
		if (this.answer) lines.push(...relayRows(this.answer, width));
		if (this.status === "running" && !this.answer) {
			// Foundations §3: a running row's word says what it does; only its glyph moves.
			const doing = this.tools.length > 0 ? "Reading" : "Thinking";
			lines.push(relayLine(`${theme.fg("working", runningGlyph(this.tick))} ${theme.fg("text", doing)}`, width));
		} else if (this.status === "error") {
			lines.push(relayLine(theme.fg("error", `✗ ${this.errorMessage ?? "no answer"}`), width));
		} else if (this.status === "cancelled" && !this.answer) {
			lines.push(relayLine(theme.fg("muted", "stopped"), width));
		}
		lines.push(...toolRows(this.tools, width, this.options.expanded()));
		return lines;
	}

	invalidate(): void {}

	finish(): void {
		this.stopClock?.();
		this.stopClock = undefined;
	}
}

/** The /chat mode of one chat. */
export class ChatMode {
	private on = false;
	private expanded = false;
	private readonly turns: ChatTurnView[] = [];
	private running: ChatTurnView | undefined;

	constructor(private readonly host: ChatSurfaceHost) {}

	active(): boolean {
		return this.on;
	}

	/** `/chat [question]`: shows the header and turns the mode on; asks the question when there is one. */
	enter(question = ""): void {
		if (!this.on) {
			this.on = true;
			const repo = this.host.board()?.repo ?? basename(this.host.cwd());
			this.host.appendToChat(new ChatModeHeader(repo, chatModelWords(this.host.chatModel?.())));
		}
		if (question.trim()) this.ask(question.trim());
		this.host.requestRender();
	}

	/** Esc: an answer still streaming stops first; then the chat is the chat again. */
	escape(): void {
		if (this.running) {
			this.host.abortChat?.(this.running.id);
			return;
		}
		this.leave();
	}

	leave(): void {
		if (this.running) this.host.abortChat?.(this.running.id);
		this.running = undefined;
		this.on = false;
		this.host.requestRender();
	}

	/** ctrl+o: every call of every turn, or back to one line each. True when there was anything to show. */
	toggleTranscript(): boolean {
		if (!this.turns.some((turn) => turn.hasTools())) return false;
		this.expanded = !this.expanded;
		this.host.requestRender();
		return true;
	}

	/** One question to the chat's model. `echo` false when the task card already showed the words (its `n`). */
	ask(question: string, options: { echo?: boolean } = {}): void {
		if (this.running) {
			this.host.showStatus("Relay is still answering in /chat · esc stops it");
			this.host.setEditorText(question);
			return;
		}
		const previousTurns = this.turns.flatMap((turn) => {
			const answer = turn.answered();
			return answer ? [{ question: turn.question, answer }] : [];
		});
		const id = randomUUID();
		const turn = new ChatTurnView(id, question, {
			echo: options.echo !== false,
			expanded: () => this.expanded,
			requestRender: () => this.host.requestRender(),
		});
		this.turns.push(turn);
		this.running = turn;
		this.host.appendToChat(turn);
		const settle = (event: ChatTurnUpdate) => {
			turn.update(event);
			if (event.status !== "running" && this.running === turn) this.running = undefined;
			this.host.requestRender();
		};
		const ask = this.host.askChat;
		if (!ask) {
			settle({ id, answer: "", status: "error", errorMessage: "no model to answer in this chat" });
			return;
		}
		ask({ id, question, ...(previousTurns.length > 0 ? { previousTurns } : {}) }, settle).catch((error: unknown) =>
			settle({
				id,
				answer: "",
				status: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
			}),
		);
	}

	dispose(): void {
		for (const turn of this.turns) turn.finish();
		if (this.running) this.host.abortChat?.(this.running.id);
		this.running = undefined;
		this.on = false;
	}
}

const MODES = new WeakMap<ChatSurface, ChatMode>();

/** The /chat mode of a chat, once its part is installed. */
export function chatModeOf(surface: ChatSurface | undefined): ChatMode | undefined {
	return surface ? MODES.get(surface) : undefined;
}

/** The part: the mode itself, its keys (↵ asks, Esc leaves, ctrl+o) and its words on the status line. */
export function chatModePart(): ChatSurfacePart {
	return {
		id: "chat-mode",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			const mode = new ChatMode(host);
			MODES.set(surface, mode);
			// T20: "scriptonia main · chat · 1 running · …": the mode where the counts start, the counts after it (the
			// needs-you count follows on its own).
			const stopWord = surface.addStatusSegment({
				id: "chat-mode.word",
				side: "left",
				order: 1,
				focus: true,
				render: (context) => {
					if (!mode.active()) return undefined;
					const board = context.board;
					const others = board
						? countWords(
								{ ...board, views: board.views.filter((view) => !NEEDS_YOU_STATES.includes(view.state)) },
								context.columns,
							)
						: "";
					return [theme.fg("muted", "chat"), ...(others ? [others] : [])].join(theme.fg("muted", " · "));
				},
			});
			const stopHint = surface.addStatusSegment({
				id: "chat-mode.leave",
				side: "right",
				order: 20,
				render: () => (mode.active() ? theme.fg("muted", "esc leave chat") : undefined),
			});
			const stopKeys = surface.addKeyHandler({
				id: "chat-mode",
				handle(data, context) {
					if (!mode.active() || !context.editorFocused) return false;
					if (matchesKey(data, "escape")) {
						if (!context.editorEmpty) return false;
						mode.escape();
						return true;
					}
					if (matchesKey(data, "ctrl+o")) return mode.toggleTranscript();
					if (!matchesKey(data, "enter")) return false;
					const text = host.editorText().trim();
					// Commands (and the person's own `!` shell) work in /chat as anywhere.
					if (!text || /^[/!]/u.test(text)) return false;
					// A task: the task card part offers it in T20's form; it never starts by itself.
					if (looksLikeTask(text) && !context.streaming) return false;
					host.setEditorText("");
					mode.ask(text);
					return true;
				},
			});
			return () => {
				stopKeys();
				stopHint();
				stopWord();
				mode.dispose();
				MODES.delete(surface);
			};
		},
	};
}
