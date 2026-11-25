/**
 * WHAT A PERSON SAYS TO A TASK FROM AN OVERLAY (wave 2 of the redesign, C-f; 30 Oct 2026): T09 watch's composer and a
 * comment on a line in T14/C09's diff review. Nothing new reaches an agent here; each goes through the verb that already
 * carries a person's words to a task, so it is proven again before anything it changes is handed over:
 *
 * - **A task being worked** (running, waiting at a limit, or with a parked question): the queue's control channel, as
 *   `relay queue message` sends it. Claude Code and Codex cannot be told anything mid-turn, so each agent is given it
 *   as one more round once its current turn ends (`core/meta/arms/control.ts`); a Relay arm reads it at the end of its
 *   turn. Relay checks the result on a clean copy like any other.
 * - **A stopped task**: `relay retry`'s path, `queue retry` with the words as its note, so the next attempt is told.
 * - **A proven task with a pull request**: a follow-up task (D-102's `followsUp`) that starts from the pull request's
 *   branch and pushes to it, so the pull request only updates once Relay has proven the follow-up too.
 *
 * Anything else (a queued task that has not started, a proven task with no pull request) is refused with the reason
 * and what to do instead; nothing is dropped silently.
 */

import { join } from "node:path";
import {
	QueueStore,
	queueDirFor,
	resolveRepoIdentity,
	runningSupervisor,
	sendControl,
	tryWord,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import type { TaskView } from "../core/tasks/view.js";
import { cut, taskRef } from "./task-words.js";

/** Where a person's words go for a task in this state. */
export type FollowUpRoute = "steer" | "retry" | "follow-up";

/** A line in the change the words are about (C09 "you on line 38"). */
export interface FollowUpWhere {
	file: string;
	line: number;
	/** The line's own text, so the agent sees what the person was looking at. */
	text?: string;
}

/** What was done, in one sentence, and which way it went. */
export interface FollowUpSent {
	route: FollowUpRoute;
	said: string;
}

/** The way a person's words reach a task in this state, or why they cannot. */
export function followUpRoute(view: TaskView): FollowUpRoute | { refused: string } {
	switch (view.state) {
		case "running":
		case "waiting":
		case "needs-answer":
			return "steer";
		case "stopped":
			if (view.stop?.whose === "you") {
				return {
					refused: `${view.name} was taken off the queue, so it does not run again. Hand it to Relay anew: ${APP_NAME} queue add "${view.title}"`,
				};
			}
			return "retry";
		case "proven":
			if (!view.pullRequest) {
				return {
					refused: `${view.name} is done but has no pull request to follow up on. Its work is on ${view.branch}: ${APP_NAME} diff ${taskRef(view)}.`,
				};
			}
			return "follow-up";
		case "queued":
			return {
				refused: `${view.name} has not started, so no agent would read it. ${APP_NAME} queue message works once it runs.`,
			};
	}
}

/** The words an agent is given: the person's, and the line they are about. */
export function followUpText(text: string, where?: FollowUpWhere): string {
	const said = text.trim();
	if (!where) return said;
	const line = where.text?.trim() ? `\n\n    ${where.line}  ${where.text.trim()}` : "";
	return `On ${where.file} line ${where.line}: ${said}${line}`;
}

/** The queue a follow-up goes into: the repository's own, as `relay queue` keeps it. */
export interface FollowUpQueue {
	dir: string;
	store: QueueStore;
}

/** The queue of the repository at `cwd`, or undefined outside a git repository. */
export async function followUpQueue(cwd: string): Promise<FollowUpQueue | undefined> {
	try {
		const identity = await resolveRepoIdentity(cwd);
		const dir = queueDirFor(join(getAgentDir(), "supervisor"), identity);
		return { dir, store: new QueueStore(dir) };
	} catch {
		return undefined;
	}
}

/**
 * Sends a person's words to a task the way `followUpRoute` says. Throws an Error with the reason and the fix when it
 * cannot; a sent message is on disk (the control file, or the queue) before this resolves.
 */
export async function sendFollowUp(
	queue: FollowUpQueue,
	view: TaskView,
	text: string,
	where?: FollowUpWhere,
	options: { now?: number; live?: (dir: string) => Promise<unknown> } = {},
): Promise<FollowUpSent> {
	const said = text.trim();
	if (!said) throw new Error("Nothing to send: type what you want the agent to do.");
	const route = followUpRoute(view);
	if (typeof route !== "string") throw new Error(route.refused);
	const words = followUpText(said, where);
	const now = options.now ?? Date.now();
	if (route === "steer") {
		const live = options.live ?? runningSupervisor;
		if (!(await live(queue.dir))) {
			throw new Error(
				`${view.name} is not being worked by a live run, so nothing would read it. ${APP_NAME} queue run starts one.`,
			);
		}
		await sendControl(queue.dir, { action: "message", taskId: view.id, text: words }, now);
		return {
			route,
			said: `Sent to ${view.name}: each agent reads it when its current turn ends, and Relay checks the work with your tests again.`,
		};
	}
	if (route === "retry") {
		const task = await queue.store.retryTask(view.id, { note: words }, now);
		return {
			route,
			said: `${view.name} is back in the queue for its ${tryWord(task.attempts + 1)}, with your words; Relay checks the work with your tests again before anything is handed over.`,
		};
	}
	const pullRequest = view.pullRequest!;
	const added = await queue.store.addTask(
		{
			title: `Follow-up to PR #${pullRequest.number}: ${cut(said.replace(/\s+/gu, " "), 60)}`,
			brief: [
				`A review comment on pull request #${pullRequest.number} (${view.title}), from the person who will merge it.`,
				"",
				words,
				"",
				`Change the pull request's branch ${view.branch} to address it, and nothing else.`,
			].join("\n"),
			followsUp: { pullRequest: { number: pullRequest.number, url: pullRequest.url }, branch: view.branch },
		},
		now,
	);
	return {
		route,
		said: `Queued ${added.task.id} on ${view.branch}: Relay runs your tests itself before PR #${pullRequest.number} updates.`,
	};
}
