/**
 * A QUESTION FROM ANY RUN RINGS THE CHAT (the audit's fixes, 30 Oct 2026; D-108's amendment, M03). A queue run inside
 * this chat tells the person through the chat's notification hub itself (`QuestionNotify` in the run's question desk).
 * A run the background service works has no terminal and no hub, so its question made no sound. This part watches the
 * board the chat already reads: a task that turns to `needs-answer` while the chat is open is told once, through the
 * same hub, with the same words (M03: "relay · #230 needs your answer (claude): "…""). The hub says each transition
 * once per task, so a question the run in this chat already told is not told again.
 *
 * Questions waiting when the chat opens are not rung: Home's Needs you shows them. A task that leaves `needs-answer`
 * re-arms the hub, so its next question is told again.
 */

import type { TaskBoard } from "../../../cli/task-verbs.js";
import { getNotifyHub, type TaskTransition } from "../../../core/notify/index.js";
import type { TaskView } from "../../../core/tasks/view.js";
import type { ChatSurfacePart } from "./chat-surface.js";

/** Who is told. The chat's notification hub unless a test gives its own. */
export interface QuestionBell {
	notify(transition: TaskTransition): unknown;
	observe(task: string, state: string): void;
}

/** Watches each board and tells `bell` once for every task that turned to needs-answer since the board before. */
export class QuestionWatch {
	/** Each task's state on the board before, by name; undefined until the first board. */
	private seen: Map<string, string> | undefined;

	constructor(private readonly bell: () => QuestionBell | undefined) {}

	look(board: TaskBoard | undefined): void {
		if (!board) return;
		const first = this.seen === undefined;
		const before = this.seen ?? new Map<string, string>();
		const now = new Map<string, string>();
		for (const view of board.views) {
			now.set(view.name, view.state);
			if (first) continue;
			const was = before.get(view.name);
			if (view.state === "needs-answer" && was !== "needs-answer") this.ring(view);
			else if (view.state !== "needs-answer" && was === "needs-answer") this.bell()?.observe(view.name, view.state);
		}
		this.seen = now;
	}

	private ring(view: TaskView): void {
		const question = view.question;
		this.bell()?.notify({
			kind: "needs-answer",
			task: view.name,
			...(question?.arm ? { agent: question.arm } : {}),
			...(question?.text ? { question: question.text } : {}),
		});
	}
}

/** The part: one watch on the chat's board, telling the chat's notification hub. */
export function questionNotifyPart(options: { bell?: () => QuestionBell | undefined } = {}): ChatSurfacePart {
	return {
		id: "question-notify",
		install(surface) {
			const watch = new QuestionWatch(options.bell ?? getNotifyHub);
			return surface.onBoard((board) => watch.look(board));
		},
	};
}
