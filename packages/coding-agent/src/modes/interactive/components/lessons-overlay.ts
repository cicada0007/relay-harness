/**
 * T16 · LESSONS (`/lessons`; wave 2 of the redesign, C-f; drawn as the canvas draws it, 30 Oct 2026). What Relay
 * proposes to learn and what it already uses, printed into the chat under the command, read and changed through
 * `relay lessons`' own port, with its question in the prompt's place:
 *
 *     › /lessons
 *
 *     Proposed  from what happened to Relay's pull requests · nothing applies until you accept
 *
 *     › 1  "Put numeric limits in config/limits.ts, not inline."
 *          from your edit to PR #231 · src/middleware/rateLimit.ts:16 · 60 → LIMITS.uploadWindowSec
 *
 *       2  "Use the Redis client from lib/redis. Never create a client per request."
 *          from your revert of PR #226 · reverted 40 minutes after merge · "connection storm"
 *
 *     Active  claude and codex both see these on every task in scriptonia · written to AGENTS.md, CLAUDE.md kept in sync
 *
 *       ·  "Tests live next to the route: tests/api/<route>.test.ts."          accepted 12 Oct
 *       ·  "No default exports in src/."                                       imported from CLAUDE.md
 *
 *     Lessons are one sentence each. If one needs a paragraph, it belongs in the repo's docs.
 *
 *     ? Accept lesson 1?   Y accept   n reject   e edit the wording   a accept both   x remove an active one   esc later
 *
 * and, while it asks, the status line says "3 active lessons · 2 proposed".
 *
 * - It is a block in the chat, not an overlay: it stays in the scrollback as it was once answered or left.
 * - While it is the last thing in the chat it takes keys on an empty prompt (through the surface's key handler, or the
 *   keyboard when there is no surface): ↑↓ choose a row, Y (the default, as every question's) accepts the chosen
 *   proposal, n rejects it, a accepts every proposal ("both" when there are two), x removes the chosen active lesson,
 *   e rewords a proposal before accepting it where the port can (lessons for arms, E9). Each says what it did on the row
 *   above the question, and the list is read again. Esc leaves everything as it is ("later"): proposals keep waiting.
 * - Nothing here applies a lesson the person did not accept.
 */

import { type Component, type Focusable, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskLessons } from "../../../cli/task-verbs.js";
import type { LessonRow } from "../../../cli/task-words.js";
import { theme } from "../theme/theme.js";
import { rule } from "./card-frame.js";
import type { ChatSurface, ChatSurfaceHost } from "./chat-surface.js";
import { keyChar, LineDraft } from "./overlay-frame.js";
import type { ChatViewContext, OverlayPorts } from "./overlay-ports.js";

/** The column an active lesson's "accepted 12 Oct" starts at (T16). */
export const ACTIVE_SOURCE_COLUMN = 73;

type Row = { lesson: LessonRow; proposed: boolean; number: number };

const white = (text: string) => theme.bold(theme.fg("text", text));
const dim = (text: string) => theme.fg("muted", text);
const key = (letter: string, verb: string) => `${white(letter)} ${dim(verb)}`;

/** The block. `openLessons` puts one in the chat; tests make their own. */
export class LessonsBlock implements Component, Focusable {
	focused = false;
	private listed: TaskLessons | undefined;
	private failure: string | undefined;
	private selected = 0;
	private notice: string | undefined;
	private rewording: LineDraft | undefined;
	private busy = false;
	private open = true;
	private readonly disposers: Array<() => void> = [];
	/** T16: the question between the prompt's two rules, in the prompt's place, while it holds that place. */
	private inPrompt: LessonsQuestion | undefined;

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly ports: OverlayPorts,
		private readonly surface?: ChatSurface,
	) {}

	/** Puts it in the chat, reads the lessons, and starts asking. */
	start(): this {
		this.host.appendToChat(this);
		if (this.surface) {
			this.disposers.push(
				this.surface.addKeyHandler({
					id: "lessons",
					handle: (data, context) => {
						if (!this.isOpen()) return false;
						if (this.rewording) return context.editorFocused && this.handleKey(data);
						if (!context.editorEmpty) return false;
						return this.handleKey(data);
					},
				}),
				this.surface.addStatusSegment({
					id: "lessons",
					side: "left",
					order: 40,
					// T16: "idle · 3 active lessons · 2 proposed". The canvas also says "0 need you"; the spec hides the
					// needs-you count at 0 (K17, 1 Nov 2026), so the segment doesn't ask for it.
					render: () => (this.isOpen() && this.listed ? dim(countWords(this.listed)) : undefined),
				}),
			);
			this.takePrompt();
		} else {
			this.host.focus(this);
		}
		void this.load();
		return this;
	}

	/**
	 * T16 rows 37–39: the question stands where the prompt is, between its rules, and the prompt is hidden while it
	 * asks. Only when the chat can do that, nothing is typed, and no other part holds the place.
	 */
	private takePrompt(): void {
		const replace = this.host.replacePrompt;
		if (!replace || this.inPrompt) return;
		if (this.host.promptReplacement?.() !== undefined || this.host.editorText() !== "") return;
		this.inPrompt = new LessonsQuestion(this);
		replace.call(this.host, this.inPrompt);
	}

	/** Gives the prompt back, if the question holds its place. */
	private givePrompt(): void {
		const question = this.inPrompt;
		if (!question) return;
		this.inPrompt = undefined;
		const now = this.host.promptReplacement?.();
		if (now === undefined || now === question) this.host.replacePrompt?.(undefined);
	}

	/** A key in the prompt's place: the question's keys, or typing, which gives the prompt back with the key. */
	promptKey(data: string): void {
		if (this.isOpen() && this.handleKey(data)) {
			this.host.requestRender();
			return;
		}
		this.givePrompt();
		this.host.typeIntoEditor(data);
	}

	/** The question row, for the prompt's place. */
	questionRow(): string | undefined {
		return this.isOpen() ? this.question(this.rows()) : undefined;
	}

	async load(): Promise<void> {
		try {
			this.listed = await this.ports.lessons();
			this.failure = undefined;
		} catch (error) {
			this.failure = error instanceof Error ? error.message : String(error);
		}
		this.selected = Math.min(this.selected, Math.max(0, this.rows().length - 1));
		this.host.requestRender();
	}

	/** Asking while it is the last thing in the chat and nobody said "later". */
	isOpen(): boolean {
		if (this.open && !this.host.isLatestInChat(this)) this.close();
		return this.open;
	}

	/** Stops asking; what it shows stays in the chat. */
	close(): void {
		if (!this.open) return;
		this.open = false;
		this.rewording = undefined;
		for (const dispose of this.disposers.splice(0)) dispose();
		this.givePrompt();
		// Without a surface it had the keyboard: give it back to the prompt.
		if (this.focused || !this.surface) this.host.focusEditor();
		this.host.requestRender();
	}

	handleInput(data: string): void {
		if (!this.isOpen()) {
			this.host.focusEditor();
			return;
		}
		this.handleKey(data);
	}

	private rows(): Row[] {
		const proposed = this.listed?.proposed ?? [];
		const active = this.listed?.active ?? [];
		return [
			...proposed.map((lesson, index) => ({ lesson, proposed: true, number: index + 1 })),
			...active.map((lesson, index) => ({ lesson, proposed: false, number: proposed.length + index + 1 })),
		];
	}

	/** One key while it asks. True when it took the key. */
	handleKey(data: string): boolean {
		if (this.rewording) return this.rewordKey(data);
		if (matchesKey(data, "escape")) {
			this.close();
			return true;
		}
		const rows = this.rows();
		if (matchesKey(data, "up")) {
			this.selected = Math.max(0, this.selected - 1);
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "down")) {
			this.selected = Math.min(Math.max(0, rows.length - 1), this.selected + 1);
			this.host.requestRender();
			return true;
		}
		const row = rows[this.selected];
		const char = keyChar(data);
		if (this.busy || !row) return char !== undefined || matchesKey(data, "enter");
		if ((char === "Y" || char === "y" || matchesKey(data, "enter")) && row.proposed) {
			void this.act(() => this.ports.acceptLesson(row.lesson.id));
			return true;
		}
		if ((char === "n" || char === "N") && row.proposed) {
			void this.act(() => this.ports.removeLesson(row.lesson.id));
			return true;
		}
		if (char === "x") {
			const active = row.proposed ? rows.find((each) => !each.proposed) : row;
			if (!active) return true;
			if (active !== row) {
				// x on a proposal points at the first active one; x again removes it.
				this.selected = rows.indexOf(active);
				this.host.requestRender();
				return true;
			}
			void this.act(() => this.ports.removeLesson(active.lesson.id));
			return true;
		}
		if (char === "a" && (this.listed?.proposed.length ?? 0) > 0) {
			const ids = (this.listed?.proposed ?? []).map((lesson) => lesson.id);
			void this.act(async () => {
				const said: string[] = [];
				for (const id of ids) said.push(await this.ports.acceptLesson(id));
				return said.length === 1
					? said[0]!
					: `Accepted ${said.length} lessons. Every session that starts from now on sees them.`;
			});
			return true;
		}
		if (char === "e" && row.proposed) {
			if (!this.ports.canReword) {
				this.notice = dim(
					"Rewording comes with lessons for arms. For now, accept it as it is, or reject it and say it yourself.",
				);
				this.host.requestRender();
				return true;
			}
			this.rewording = new LineDraft(row.lesson.text.replace(/^"|"$/gu, ""));
			this.host.requestRender();
			return true;
		}
		return char !== undefined;
	}

	private rewordKey(data: string): boolean {
		const draft = this.rewording!;
		const row = this.rows()[this.selected];
		if (matchesKey(data, "escape")) {
			this.rewording = undefined;
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "enter") && row && draft.text.trim()) {
			this.rewording = undefined;
			void this.act(() => this.ports.acceptLesson(row.lesson.id, draft.text.trim()));
			return true;
		}
		draft.handle(data);
		this.host.requestRender();
		return true;
	}

	/** Runs one change, says what it did, and reads the list again. */
	private async act(run: () => Promise<string>): Promise<void> {
		this.busy = true;
		try {
			this.notice = dim((await run()).split("\n").join(" · "));
		} catch (error) {
			this.notice = theme.fg("warning", error instanceof Error ? error.message : String(error));
		} finally {
			this.busy = false;
			await this.load();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const open = this.isOpen();
		const rows = this.rows();
		const lines: string[] = [white("› /lessons"), ""];
		if (this.failure) lines.push(theme.fg("warning", this.failure));
		else if (!this.listed) lines.push(dim("Reading the lessons…"));
		else {
			const here = this.listed.here;
			const proposed = rows.filter((row) => row.proposed);
			const active = rows.filter((row) => !row.proposed);
			lines.push(
				`${white("Proposed")}  ${dim(
					proposed.length === 0
						? "none waiting for you"
						: here
							? "from what happened to Relay's pull requests · nothing applies until you accept"
							: "nothing applies until you accept it",
				)}`,
			);
			for (const row of proposed) {
				const selected = open && rows.indexOf(row) === this.selected;
				const text = `${selected ? "›" : " "} ${row.number}  ${row.lesson.text}`;
				lines.push(
					"",
					selected
						? theme.bg("selectedBg", theme.fg("text", padTo(text, tintWidth(width))))
						: theme.fg("text", text),
				);
				if (row.lesson.source) lines.push(`     ${dim(row.lesson.source)}`);
			}
			lines.push(
				"",
				`${white("Active")}  ${dim(
					active.length === 0
						? "none yet"
						: here
							? `claude and codex both see these on every task in ${here.repo} · written to AGENTS.md, CLAUDE.md kept in sync`
							: "every new session sees these",
				)}`,
			);
			if (active.length > 0) lines.push("");
			for (const row of active) {
				const selected = open && rows.indexOf(row) === this.selected;
				const text = `${selected ? "›" : " "} ·  ${row.lesson.text}`;
				const gap = Math.max(2, ACTIVE_SOURCE_COLUMN - visibleWidth(text));
				const body = row.lesson.source ? `${text}${" ".repeat(gap)}` : text;
				lines.push(
					selected
						? theme.bg(
								"selectedBg",
								`${theme.fg("text", body)}${row.lesson.source ? dim(row.lesson.source) : ""}`,
							)
						: `${theme.fg("text", body)}${row.lesson.source ? dim(row.lesson.source) : ""}`,
				);
			}
			lines.push("", dim("Lessons are one sentence each. If one needs a paragraph, it belongs in the repo's docs."));
		}
		if (open) {
			if (this.notice) lines.push("", this.notice);
			// In the prompt's place (T16 row 38) when it holds it, else under the block.
			if (!this.inPrompt) lines.push("", this.question(rows));
		} else if (this.notice) {
			lines.push("", this.notice);
		}
		return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
	}

	/** The question in the prompt's place (T16 row 38). */
	private question(rows: readonly Row[]): string {
		const row = rows[this.selected];
		if (this.rewording) {
			return `${this.rewording.render(`${white("?")} ${white("In your words:")}  `, "one sentence", 200, true)}   ${key("enter", "accept")}   ${key("esc", "cancel")}`;
		}
		const later = key("esc", "later");
		if (!row) return `${dim("Nothing to accept or remove.")}   ${later}`;
		const proposals = this.listed?.proposed.length ?? 0;
		const hasActive = rows.some((each) => !each.proposed);
		if (row.proposed) {
			return [
				`${white(`? Accept lesson ${row.number}?`)}`,
				key("Y", "accept"),
				key("n", "reject"),
				key("e", "edit the wording"),
				...(proposals > 1 ? [key("a", proposals === 2 ? "accept both" : "accept all")] : []),
				...(hasActive ? [key("x", "remove an active one")] : []),
				later,
			].join("   ");
		}
		return [`${white(`? Lesson ${row.number} is active.`)}`, key("x", "remove it"), later].join("   ");
	}
}

/** T16 rows 37–39: the lessons question between two rules, standing in the prompt's place. */
class LessonsQuestion implements Component, Focusable {
	focused = false;

	constructor(private readonly block: LessonsBlock) {}

	render(width: number): string[] {
		const row = this.block.questionRow();
		if (row === undefined) return [];
		return [rule(width), visibleWidth(row) > width ? truncateToWidth(row, width, "…") : row, rule(width)];
	}

	handleInput(data: string): void {
		this.block.promptKey(data);
	}

	invalidate(): void {}
}

/** "3 active lessons · 2 proposed": the status line's words while the question is asked (T16 row 40). */
export function countWords(listed: TaskLessons): string {
	const active = listed.active.length;
	return `${active} active ${active === 1 ? "lesson" : "lessons"} · ${listed.proposed.length} proposed`;
}

/** T16: the selected row's tint stops 20 columns short of the edge from 100 columns (117 of 137), else runs to it. */
export function tintWidth(width: number): number {
	return width >= 100 ? width - 20 : width;
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

let current: LessonsBlock | undefined;

/** Opens it in the chat (`/lessons`), for the overlays part and any other part that offers it. */
export function openLessons(context: ChatViewContext): LessonsBlock {
	current?.close();
	current = new LessonsBlock(context.host, context.ports, context.surface).start();
	return current;
}
