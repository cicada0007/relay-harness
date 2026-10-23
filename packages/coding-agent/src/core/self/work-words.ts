/**
 * THE BOARD, NEEDS YOU AND THE MORNING NOTE IN PLAIN WORDS (D-87): what each task is doing, from the queue's own events
 * rewritten in words and never its log; why a task is set aside or waits on the person, from the agent's own note
 * (D-74); and the one thing that unblocks it.
 *
 * The terminal's Board, Needs you and Morning note draw these, and so do the Relay window's Needs you and Morning note,
 * so the two say the same thing. The words follow the Relay Terminal guide: the planner, never the Decider; first try
 * and second try, never attempt numbers; set aside, never parked; waiting on you, never BLOCKED.md; no tiers or routes.
 * No imports but types and the plain-words helpers, so the window's page uses it too.
 */

import type { PanelEvent, PanelTask, SelfNeed } from "../../panel/api-types.js";
import { plainMarkdown } from "./home-lines.js";
import { typedCommandsIn } from "./typed-command.js";

/** Where a task is: waiting its turn, being worked, stopped with its run, done, waiting on the person, or set aside. */
export type WorkTaskState = "queued" | "working" | "stopped" | "ready" | "waits" | "set-aside";

export interface WorkTaskWords {
	state: WorkTaskState;
	/** Its status, in a few plain words: "running the checks", "pull request #14 ready", "waiting for search". */
	words: string;
	/** Why it is set aside or waits on the person, in a sentence or two. */
	why?: string;
}

const TRIES = ["first", "second", "third", "fourth", "fifth"];

/** "first try", "second try": a try by its place, as the guide says it. */
export function tryWords(attempt: number): string {
	return `${TRIES[attempt - 1] ?? `${attempt}th`} try`;
}

/** What the run last recorded a task doing, in plain words, and the event it was read from. */
export function stepWords(
	events: readonly PanelEvent[],
	taskId: string,
): { words: string; event: PanelEvent } | undefined {
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (!event || event.taskId !== taskId) continue;
		const words = stepOf(event);
		if (words) return { words, event };
	}
	return undefined;
}

function stepOf(event: PanelEvent): string | undefined {
	switch (event.type) {
		case "attempt.started":
			return (event.attempt ?? 1) > 1 ? `starting its ${tryWords(event.attempt ?? 1)}` : "starting";
		case "attempt.progress":
			return event.changed === true ? "writing code" : "working it out";
		case "consult.request":
			return "asking the planner";
		case "consult.direction":
			return "going on with the planner's answer";
		case "check.sandbox":
		case "check.tests":
		case "check.runner":
		case "check.fallback":
		case "check.artifact":
			return "running the checks";
		case "fix.tried":
			return "fixing what the checks found";
		case "review.final":
			return "checking it against the request";
		case "attempt.stuck":
		case "attempt.viability":
			return "looking for another way";
		case "attempt.handoff":
			return "starting fresh with what it learned";
		case "control.applied":
			return event.action === "message" ? "reading your note" : event.action === "pause" ? "pausing" : undefined;
		case "task.rebased":
			return "building on an earlier task instead";
		case "task.retry":
			return "trying again";
		case "attempt.finished":
			return event.outcome === "gate_failed" ? "the checks did not pass" : undefined;
		default:
			return undefined;
	}
}

/** A task's state and status in words, from the queue's view of it and the run's events. */
export function taskWords(
	task: PanelTask,
	tasks: readonly PanelTask[],
	events: readonly PanelEvent[],
	nextId?: string,
): WorkTaskWords {
	switch (task.status) {
		case "queued": {
			const upstream = task.dependsOn ? tasks.find((each) => each.id === task.dependsOn) : undefined;
			if (upstream && upstream.status !== "verified")
				return { state: "queued", words: `waiting for ${upstream.title}` };
			return { state: "queued", words: task.id === nextId ? "next" : "waiting" };
		}
		case "running": {
			if (task.stopped) return { state: "stopped", words: "stopped: goes on when the queue runs" };
			const step = stepWords(events, task.id)?.words ?? "starting";
			return { state: "working", words: task.progress ? `${step} · turn ${task.progress.turn}` : step };
		}
		case "verified": {
			const number = pullRequestNumber(task.pullRequest);
			return { state: "ready", words: number !== undefined ? `pull request #${number} ready` : "branch ready" };
		}
		case "parked": {
			const why = asideReason(task.parkedReason ?? task.lastFailure);
			if (waitsOnYou(task)) return { state: "waits", words: "needs you", ...(why ? { why } : {}) };
			return { state: "set-aside", words: "set aside", ...(why ? { why } : {}) };
		}
		default:
			return { state: "set-aside", words: "taken off the queue" };
	}
}

/** Whether a parked task stopped to wait on the person: the agent's own note said something outside it was missing. */
export function waitsOnYou(task: Pick<PanelTask, "status" | "lastOutcome" | "parkedReason">): boolean {
	return (
		task.status === "parked" && (task.lastOutcome === "blocked" || /^Waiting on you:/u.test(task.parkedReason ?? ""))
	);
}

/**
 * Why a task is set aside, in a sentence or two: the agent's note's first paragraph (D-74) or the reason it was parked,
 * without the queue's own framing ("Waiting on you: ", "(first try)").
 */
export function asideReason(reason: string | undefined): string | undefined {
	if (!reason) return undefined;
	const text = plainMarkdown(typedCommandsIn(reason.split("\n\n", 1)[0] ?? reason))
		.replace(/^Waiting on you:\s*/u, "")
		.replace(/\s*\((?:first|second|third|fourth|fifth|\d+th) try\)\s*$/u, "")
		.replace(/\s*\(attempt \d+(?: of \d+)?\)\s*$/u, "")
		.trim();
	if (!text) return undefined;
	const sentences = text.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/gu) ?? [text];
	const kept = sentences.slice(0, 2).join("").trim();
	const said = kept.length > 240 ? `${kept.slice(0, 237).trimEnd()}…` : kept;
	return /[.!?…]$/u.test(said) ? said : `${said}.`;
}

/** The number at the end of a pull request's address. */
export function pullRequestNumber(url: string | undefined): number | undefined {
	const match = /\/pull\/(\d+)/u.exec(url ?? "");
	return match ? Number(match[1]) : undefined;
}

// ── Needs you ──

/** One of the ways to answer a Needs you item; the first is the one specific action, when there is one. */
export interface NeedChoice {
	id: "note" | "skip" | "retry" | "open" | "done";
	name: string;
	detail: string;
	/** The page `open` opens. */
	url?: string;
}

export interface NeedView {
	/** "Add `notes sync` is waiting on you." */
	heading: string;
	/** Why, in a sentence or two. */
	reason: string;
	choices: NeedChoice[];
}

const NOTE: NeedChoice = { id: "note", name: "Tell it something else", detail: "it reads your note and tries again" };
const SKIP: NeedChoice = { id: "skip", name: "Skip this task", detail: "the other tasks carry on" };
const DONE: NeedChoice = { id: "done", name: "Mark it done", detail: "it leaves Needs you" };

/** What Needs you reads of a task: the Board's row for it. */
export interface NeedTask {
	id: string;
	title: string;
	state: WorkTaskState;
	why?: string;
	pullRequest?: { number: number; url: string };
}

/**
 * What a Needs you item says, and how to answer it: the reason in a sentence or two, and the one action that unblocks
 * it first. A task waiting on the person is told something; one set aside is tried again; a pull request is opened.
 * Anything else is the report's own sentence, ticked done once it is seen to. Without a report item (a task the Board
 * shows waiting before its run wrote a report), there is nothing to tick.
 */
export function needView(need: SelfNeed | undefined, task?: NeedTask): NeedView {
	const title = need?.task?.title ?? task?.title;
	const said = need ? withoutTaskLabel(plainMarkdown(typedCommandsIn(need.action)), need.task?.id, title) : "";
	const done = need ? [DONE] : [];
	if (task?.state === "waits") {
		return {
			heading: `${title ?? "A task"} is waiting on you.`,
			reason: task.why ?? sentence(said || "It stopped for something only you can give it."),
			choices: [NOTE, SKIP, ...done],
		};
	}
	if (task?.state === "set-aside") {
		return {
			heading: `${title ?? "A task"} was set aside.`,
			reason: task.why ?? sentence(said || "It stopped before it was done."),
			choices: [
				{ id: "retry", name: "Try it again", detail: "it starts from where it got to" },
				NOTE,
				SKIP,
				...done,
			],
		};
	}
	if (need?.needs === "open_pr" || task?.state === "ready") {
		const url = task?.pullRequest?.url ?? (need ? markdownLink(need.action) : undefined);
		const number = task?.pullRequest?.number ?? pullRequestNumber(url);
		return {
			heading: `${title ?? "A task"} is ready for you.`,
			reason:
				number !== undefined
					? "Its checks passed. Look over the pull request, and merge it when it is right."
					: "Its checks passed. Look over its branch, and merge it when it is right.",
			choices: [
				...(url
					? [
							{
								id: "open" as const,
								name: number !== undefined ? `Open pull request #${number}` : "Open it",
								detail: "in your browser",
								url,
							},
						]
					: []),
				...done,
			],
		};
	}
	return {
		heading: title ? `${title} needs you.` : "The run needs you.",
		reason: sentence(said),
		choices: done,
	};
}

/** The report names a task `t0005 Add notes sync`; the screens name it by its title alone. */
function withoutTaskLabel(text: string, id: string | undefined, title: string | undefined): string {
	if (!id) return text;
	return title ? text.replaceAll(`${id} ${title}`, title) : text.replaceAll(`${id} `, "");
}

function markdownLink(text: string): string | undefined {
	return /\]\((https?:[^)\s]+)\)/u.exec(text)?.[1];
}

function sentence(text: string): string {
	const trimmed = text.trim();
	return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}
