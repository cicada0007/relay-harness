/**
 * T16 · LESSONS (`/lessons`; wave 2 of the redesign, C-f, 30 Oct 2026). An Esc overlay with what Relay proposes to
 * learn and what it already uses, read and changed through `relay lessons`' own port:
 *
 *     lessons  2 proposed · 3 active
 *     ──────────────────────────────────────────────────────────────────────────────
 *     Proposed  nothing applies until you accept it
 *     › 1  "Put numeric limits in config/limits.ts, not inline."
 *          from your edit to PR #231 · src/middleware/rateLimit.ts:16
 *     Active
 *       3  "Tests live next to the route: tests/api/<route>.test.ts."
 *     Lessons are one sentence each. If one needs a paragraph, it belongs in the repo's docs.
 *     ──────────────────────────────────────────────────────────────────────────────
 *     ? Accept lesson 1?   Y accept   n reject   e edit the wording   a accept all   esc later
 *
 * - Y (the default, as every question's) accepts the selected proposal, n rejects it, a accepts every proposal, x
 *   removes the selected active lesson. Each says what it did in the row under the list, and the list is read again.
 * - e rewords a proposal before accepting it, where the port can (lessons for arms, E9); until then it says so.
 * - Nothing here applies a lesson the person did not accept.
 */

import { matchesKey } from "@relay/tui";
import type { TaskLessons } from "../../../cli/task-verbs.js";
import type { LessonRow } from "../../../cli/task-words.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import {
	bodyRows,
	EscOverlay,
	frame,
	hint,
	hints,
	keyChar,
	LineDraft,
	overlayHeight,
	scrollTop,
} from "./overlay-frame.js";
import type { ChatViewContext, OverlayPorts } from "./overlay-ports.js";

export class LessonsOverlay extends EscOverlay {
	private listed: TaskLessons | undefined;
	private failure: string | undefined;
	private selected = 0;
	private top = 0;
	private notice: string | undefined;
	private rewording: LineDraft | undefined;
	private busy = false;

	constructor(
		host: ChatSurfaceHost,
		private readonly ports: OverlayPorts,
	) {
		super(host);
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

	protected override onOpen(): void {
		void this.load();
	}

	private rows(): Array<{ lesson: LessonRow; proposed: boolean; number: number }> {
		const proposed = this.listed?.proposed ?? [];
		const active = this.listed?.active ?? [];
		return [
			...proposed.map((lesson, index) => ({ lesson, proposed: true, number: index + 1 })),
			...active.map((lesson, index) => ({ lesson, proposed: false, number: proposed.length + index + 1 })),
		];
	}

	protected handleKey(data: string): boolean {
		if (this.rewording) return this.rewordKey(data);
		const rows = this.rows();
		const row = rows[this.selected];
		if (matchesKey(data, "up")) {
			this.selected = Math.max(0, this.selected - 1);
			return true;
		}
		if (matchesKey(data, "down")) {
			this.selected = Math.min(Math.max(0, rows.length - 1), this.selected + 1);
			return true;
		}
		const char = keyChar(data);
		if (this.busy || !row) return char !== undefined || matchesKey(data, "enter");
		if ((char === "Y" || char === "y" || matchesKey(data, "enter")) && row.proposed) {
			void this.act(() => this.ports.acceptLesson(row.lesson.id));
			return true;
		}
		if (char === "n" && row.proposed) {
			void this.act(() => this.ports.removeLesson(row.lesson.id));
			return true;
		}
		if (char === "x" && !row.proposed) {
			void this.act(() => this.ports.removeLesson(row.lesson.id));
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
				this.notice = theme.fg(
					"dim",
					"Rewording comes with lessons for arms. For now, accept it as it is, or reject it and say it yourself.",
				);
				return true;
			}
			this.rewording = new LineDraft(row.lesson.text.replace(/^"|"$/gu, ""));
			return true;
		}
		return char !== undefined;
	}

	private rewordKey(data: string): boolean {
		const draft = this.rewording!;
		const row = this.rows()[this.selected];
		if (matchesKey(data, "escape")) {
			this.rewording = undefined;
			return true;
		}
		if (matchesKey(data, "enter") && row && draft.text.trim()) {
			this.rewording = undefined;
			void this.act(() => this.ports.acceptLesson(row.lesson.id, draft.text.trim()));
			return true;
		}
		draft.handle(data);
		return true;
	}

	/** Runs one change, says what it did, and reads the list again. */
	private async act(run: () => Promise<string>): Promise<void> {
		this.busy = true;
		try {
			this.notice = theme.fg("muted", await run());
		} catch (error) {
			this.notice = theme.fg("warning", error instanceof Error ? error.message : String(error));
		} finally {
			this.busy = false;
			await this.load();
		}
	}

	render(width: number): string[] {
		const rows = this.rows();
		const body: string[] = [];
		let selectedLine = 0;
		if (this.failure) body.push(theme.fg("warning", `  ${this.failure}`));
		else if (!this.listed) body.push(theme.fg("dim", "  Reading the lessons…"));
		else {
			const proposed = rows.filter((row) => row.proposed);
			const active = rows.filter((row) => !row.proposed);
			body.push(
				proposed.length > 0
					? `${theme.bold("Proposed")}  ${theme.fg("dim", "nothing applies until you accept it")}`
					: `${theme.bold("Proposed")}  ${theme.fg("dim", "none waiting for you")}`,
			);
			const add = (row: (typeof rows)[number]) => {
				const index = rows.indexOf(row);
				const selected = index === this.selected;
				if (selected) selectedLine = body.length;
				const mark = selected ? theme.fg("accent", "›") : " ";
				const number = row.proposed ? String(row.number).padStart(2) : " ·";
				body.push(`${mark} ${theme.fg("dim", number)}  ${theme.fg("text", row.lesson.text)}`);
				if (row.lesson.source) body.push(`      ${theme.fg("dim", row.lesson.source)}`);
			};
			for (const row of proposed) add(row);
			body.push(
				"",
				active.length > 0
					? `${theme.bold("Active")}  ${theme.fg("dim", "every new session sees these")}`
					: `${theme.bold("Active")}  ${theme.fg("dim", "none yet")}`,
			);
			for (const row of active) add(row);
			body.push(
				"",
				theme.fg("dim", "Lessons are one sentence each. If one needs a paragraph, it belongs in the repo's docs."),
			);
		}
		const height = overlayHeight(this.host, body.length + 6);
		const room = bodyRows(height, 2);
		this.top = scrollTop(this.top, selectedLine, room, body.length);
		const shown = body.slice(this.top, this.top + room);
		const listed = this.listed;
		const title = `${theme.bold("lessons")}  ${theme.fg("dim", listed ? `${listed.proposed.length} proposed · ${listed.active.length} active` : "")}`;
		return frame({
			width,
			title,
			body: shown,
			footer: [this.question(rows), this.notice ? `  ${this.notice}` : ""],
			keys: hints([
				["↑↓", "choose"],
				["esc", "later"],
			]),
		}).slice(0, height);
	}

	private question(rows: ReturnType<LessonsOverlay["rows"]>): string {
		const row = rows[this.selected];
		if (this.rewording) {
			return (
				this.rewording.render(`${theme.fg("accent", "?")} In your words:  `, "one sentence", 200, true) +
				`   ${hint("enter", "accept")}   ${hint("esc", "cancel")}`
			);
		}
		if (!row) return theme.fg("dim", "Nothing to accept or remove.");
		if (row.proposed) {
			return `${theme.fg("accent", "?")} ${theme.fg("text", `Accept lesson ${row.number}?`)}   ${hints([
				["Y", "accept"],
				["n", "reject"],
				["e", "edit the wording"],
				["a", "accept all"],
			])}`;
		}
		return `${theme.fg("accent", "?")} ${theme.fg("text", `Lesson ${row.number} is active.`)}   ${hint("x", "remove it")}`;
	}
}

/** Opens it in the chat (`/lessons`), for the overlays part and any other part that offers it. */
export function openLessons(context: ChatViewContext): void {
	new LessonsOverlay(context.host, context.ports).open(false);
}
