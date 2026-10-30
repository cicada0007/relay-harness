/**
 * The audit's fixes (D-108's amendment): a question parked by a queue run outside this chat (the background service)
 * is told once through the chat's notification hub, read from the board the chat already watches.
 */

import { describe, expect, test } from "vitest";
import type { TaskBoard } from "../src/cli/task-verbs.js";
import { Notifier, type TaskTransition } from "../src/core/notify/index.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
import {
	type QuestionBell,
	QuestionWatch,
	questionNotifyPart,
} from "../src/modes/interactive/components/question-notify.js";
import { uploadLimitsQuestion, uploadLimitsRacing } from "./fixtures/task-views.js";

function board(...views: TaskView[]): TaskBoard {
	return { repo: "scriptonia", views };
}

function fakeBell() {
	const told: TaskTransition[] = [];
	const observed: string[] = [];
	const bell: QuestionBell = {
		notify: (transition) => told.push(transition),
		observe: (task, state) => observed.push(`${task} ${state}`),
	};
	return { bell, told, observed };
}

describe("a question from a run outside the chat", () => {
	test("is told once when a task turns to needs-answer, never for one waiting when the chat opened", () => {
		const { bell, told, observed } = fakeBell();
		const watch = new QuestionWatch(() => bell);
		const other: TaskView = { ...uploadLimitsQuestion, id: "x", name: "#230" };
		watch.look(board(other, uploadLimitsRacing));
		expect(told).toEqual([]);
		watch.look(board(other, uploadLimitsQuestion));
		watch.look(board(other, uploadLimitsQuestion));
		expect(told).toEqual([
			{
				kind: "needs-answer",
				task: "upload-limits",
				agent: uploadLimitsQuestion.question!.arm,
				question: uploadLimitsQuestion.question!.text,
			},
		]);
		// Answered: the hub is re-armed, so the next question is told again.
		watch.look(board(other, uploadLimitsRacing));
		expect(observed).toEqual(["upload-limits running"]);
		watch.look(board(other, uploadLimitsQuestion));
		expect(told).toHaveLength(2);
		watch.look(undefined);
		expect(told).toHaveLength(2);
	});

	test("through the chat's notifier: one bell even when the run in this chat told it already", () => {
		const written: string[] = [];
		const notifier = new Notifier({
			write: (data) => written.push(data),
			transport: { bell: true, desktop: "none", tmux: false },
			focus: () => "focused",
		});
		const bell: QuestionBell = {
			notify: (transition) => notifier.notify(transition),
			observe: (task, state) => notifier.observe(task, state),
		};
		// The run's question desk told it first; the board shows the same question a moment later.
		notifier.notify({ kind: "needs-answer", task: "upload-limits", question: "?" });
		const watch = new QuestionWatch(() => bell);
		watch.look(board(uploadLimitsRacing));
		watch.look(board(uploadLimitsQuestion));
		expect(written).toEqual(["\u0007"]);
	});

	test("is a chat part, on the board the chat publishes, with nothing to tell when there is no hub", () => {
		expect(CHAT_SURFACE_PARTS.map((part) => part.id)).toContain("question-notify");
		const { bell, told } = fakeBell();
		let current: TaskBoard | undefined = board(uploadLimitsRacing);
		const host = { board: () => current, requestRender: () => {} } as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		surface.attach(host, [questionNotifyPart({ bell: () => bell })]);
		current = board(uploadLimitsQuestion);
		surface.publishBoard(current);
		expect(told.map((each) => each.task)).toEqual(["upload-limits"]);
		const silent = new ChatSurface();
		silent.attach(host, [questionNotifyPart({ bell: () => undefined })]);
		expect(() => silent.publishBoard(board(uploadLimitsRacing))).not.toThrow();
	});
});
