/**
 * WHAT THE ESC OVERLAYS READ AND CHANGE (wave 2 of the redesign, C-f; 30 Oct 2026). Every overlay gets its data
 * through these ports and nothing else, so each one shows exactly what the shell verb of the same name prints:
 *
 * - tasks, a task's log and its change: the task verbs' own port (`queueTaskPorts`, the one `relay status`, `relay
 *   log` and `relay diff` read), never the queue directly;
 * - lessons: the `relay lessons` verb's port, which lists this repository's lessons too while lessons for arms (E9,
 *   D-109) are on; then a proposed lesson can be accepted in the person's own words (`canReword`, switched on in the
 *   wave-2 stack once D-109's `acceptLesson(id, text)` was below it);
 * - a person's words to a task: `task-follow-up.ts`, which goes through the existing steer and retry verbs;
 * - the repository's `.relay/config.toml`: read and written as text, line by line, so its comments stay.
 *
 * Tests give their own ports built from the canvas fixtures.
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readTaskLog, type TaskLogEntry } from "@relay/supervisor";
import { type FollowUpSent, type FollowUpWhere, followUpQueue, sendFollowUp } from "../../../cli/task-follow-up.js";
import type { TaskLogLine } from "../../../cli/task-log.js";
import { localClock, queueTaskPorts } from "../../../cli/task-ports.js";
import type { TaskBoard, TaskDiff, TaskLessons } from "../../../cli/task-verbs.js";
import type { Clock } from "../../../cli/task-words.js";
import { metaLessonsEnabled } from "../../../core/meta/lessons/switch.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { RELAY_CONFIG_FILE } from "../onboarding-prefs.js";
import type { ChatSurface, ChatSurfaceHost } from "./chat-surface.js";
import { watchLineOf } from "./watch-overlay.js";

export interface OverlayPorts {
	clock: Clock;
	/** This repository's tasks as last read, and a fresh read. */
	board(): TaskBoard | undefined;
	refreshBoard(): Promise<TaskBoard | undefined>;
	/** One task's log, oldest first: E1's per-task log when it has one, else the queue's run log. */
	logLines(taskId: string): Promise<TaskLogLine[]>;
	/** Added 30 Oct 2026 (T09): E1's per-task log itself, every line as written; empty when the task has none. */
	taskLog?(taskId: string): Promise<TaskLogEntry[]>;
	/** The task's change against its base, or undefined when its branch has nothing yet. */
	diff(view: TaskView): Promise<TaskDiff | undefined>;
	lessons(): Promise<TaskLessons>;
	/** Accepts a proposed lesson, in new words when `text` is given and `canReword` is true. Says what it did. */
	acceptLesson(id: string, text?: string): Promise<string>;
	removeLesson(id: string): Promise<string>;
	/** Whether a lesson can be accepted in the person's own words here: while lessons for arms (E9, D-109) are on. */
	canReword: boolean;
	/** Sends a person's words to the task: steer, retry or follow-up (`task-follow-up.ts`). */
	send(view: TaskView, text: string, where?: FollowUpWhere): Promise<FollowUpSent>;
	/** `.relay/config.toml` of the repository here: its path, and its text when it is there. */
	configPath(): string;
	readConfig(): Promise<string | undefined>;
	writeConfig(text: string): Promise<void>;
}

/**
 * What a chat view (palette, keys, why, lessons, config) is opened with: the chat, its surface (for the prompt anchor,
 * the rows below the prompt and the task in focus) when a part has it, and the ports it reads through.
 */
export interface ChatViewContext {
	host: ChatSurfaceHost;
	surface?: ChatSurface;
	ports: OverlayPorts;
}

/** The real ports for the chat at `host.cwd()`. */
export function chatOverlayPorts(host: ChatSurfaceHost): OverlayPorts {
	const verbs = () => queueTaskPorts(host.cwd(), { chat: true, print: () => {} });
	const configPath = () => join(host.cwd(), RELAY_CONFIG_FILE);
	return {
		clock: localClock,
		board: () => host.board(),
		refreshBoard: () => host.refreshBoard(),
		async logLines(taskId) {
			// E1's per-task log when the task has one (every agent's runs and edits); else the queue's run log.
			const queue = await followUpQueue(host.cwd());
			const entries = queue ? await readTaskLog(queue.dir, taskId).catch(() => []) : [];
			return entries.length > 0 ? entries.map(watchLineOf) : verbs().logLines(taskId);
		},
		async taskLog(taskId) {
			const queue = await followUpQueue(host.cwd());
			return queue ? await readTaskLog(queue.dir, taskId).catch(() => []) : [];
		},
		diff: (view) => verbs().diff(view),
		lessons: () => verbs().lessons(),
		acceptLesson: (id, text) => (text ? verbs().acceptLesson(id, text) : verbs().acceptLesson(id)),
		removeLesson: (id) => verbs().removeLesson(id),
		get canReword() {
			return metaLessonsEnabled();
		},
		async send(view, text, where) {
			const queue = await followUpQueue(host.cwd());
			if (!queue) throw new Error(`${host.cwd()} is not inside a git repository.`);
			return sendFollowUp(queue, view, text, where);
		},
		configPath,
		async readConfig() {
			const path = configPath();
			if (!existsSync(path)) return undefined;
			return readFile(path, "utf8");
		},
		async writeConfig(text) {
			await writeFile(configPath(), text, "utf8");
		},
	};
}
