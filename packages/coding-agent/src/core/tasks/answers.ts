/**
 * THE PERSON'S ANSWERS TO PARKED QUESTIONS (D-104, amended 30 Oct 2026). `relay answer <task> <text>` and `/answer`
 * write one JSON line per answer to `<queue>/answers.jsonl`, beside the repository's queue. Nothing reads it to an agent
 * yet: lane E7 (parked questions) gives the asking agent the latest answer for its task and turns it into the
 * `task.answered` event. Until then an answer is kept, never lost, and never sent anywhere.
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
