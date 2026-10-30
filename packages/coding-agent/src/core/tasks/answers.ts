/**
 * THE PERSON'S ANSWERS TO PARKED QUESTIONS (D-104, amended 30 Oct 2026). `relay answer <task> <text>` and `/answer`
 * write one JSON line per answer to `<queue>/answers.jsonl`, beside the repository's queue. An answer is kept, never
 * lost, and never sent anywhere.
 *
 * Amended 30 Oct 2026 (E7, D-108): the meta-harness's question desk (`core/meta/arms/question-desk.ts`) reads it while
 * an agent's question is parked: the first answer for the task and that agent given since the question was shown (or
 * one given with no question waiting, kept for the next), which it turns into the `task.answered` event, and the agent
 * goes on with it.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ANSWERS_FILE = "answers.jsonl";

/** One answer, as written. */
export interface TaskAnswer {
	taskId: string;
	/** When it was given, milliseconds since the epoch. */
	at: number;
	/** The answer in the person's words, or the label of the choice they picked. */
	answer: string;
	/** The 0-based choice it picked, when the person typed a choice's number. */
	choice?: number;
	/** The question it answers, as the task's view held it then. Unset when no question was waiting. */
	question?: string;
	/** The agent that asked it. */
	arm?: string;
}

export function answersPath(queueDir: string): string {
	return join(queueDir, ANSWERS_FILE);
}

/** Appends one answer. The file is append-only, so an answer is never lost to a second writer. */
export function storeAnswer(queueDir: string, answer: TaskAnswer): void {
	mkdirSync(queueDir, { recursive: true });
	appendFileSync(answersPath(queueDir), `${JSON.stringify(answer)}\n`);
}

/** Every answer kept for the repository, oldest first, or only one task's; a line that cannot be read is skipped. */
export function readAnswers(queueDir: string, taskId?: string): TaskAnswer[] {
	let text: string;
	try {
		text = readFileSync(answersPath(queueDir), "utf8");
	} catch {
		return [];
	}
	return text.split("\n").flatMap((line): TaskAnswer[] => {
		if (!line.trim()) return [];
		try {
			const value: unknown = JSON.parse(line);
			if (!isAnswer(value) || (taskId !== undefined && value.taskId !== taskId)) return [];
			return [value];
		} catch {
			return [];
		}
	});
}

function isAnswer(value: unknown): value is TaskAnswer {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return typeof record.taskId === "string" && typeof record.at === "number" && typeof record.answer === "string";
}
