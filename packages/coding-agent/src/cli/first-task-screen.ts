/**
 * The F4 screen in the terminal (LOGIN_PLAN §2 F4, REPO-11): three things Relay could do first on the repository, or a
 * task of the person's own.
 *
 *   Three things Relay could do first on acme/api-gateway:
 *
 *     1  Fix the 2 failing tests in src/auth/session.test.ts
 *        found during setup, failing under `pnpm vitest run`
 *     2  Issue #418: Rate limit headers missing on 429 responses
 *        labelled good first issue · 2 comments · opened 3 weeks ago
 *     3  Add tests for src/billing/invoice.ts
 *        0% covered, 340 lines (coverage/lcov.info)
 *
 *     Or type your own task.
 *
 * ONE QUESTION, AND NOTHING RUNS. A number adds that suggestion to the queue as a task with its brief; any other text
 * is added as the person's own task, as `queue add` adds text; Enter adds nothing. Nothing is started here: running a
 * task is the contract's step, which comes after this one.
 */

import { createInterface } from "node:readline";
import {
	describeNothingToSuggest,
	type FirstTaskSuggestions,
	type SuggestedTask,
	type TaskSuggestion,
} from "@relay/supervisor";
import { APP_NAME } from "../config.js";
import { contractRows, runLifetime, type TaskContract } from "../core/queue/contract.js";

/** Asks one question and resolves with the answer, or undefined when the person left without one. */
export type Ask = (question: string) => Promise<string | undefined>;

/** What the person chose: a suggestion, their own text, or nothing. */
export type FirstTaskChoice =
	| { kind: "suggestion"; suggestion: TaskSuggestion; number: number }
	| { kind: "own"; text: string }
	| undefined;

const COUNT_WORDS = ["Nothing", "One thing", "Two things", "Three things"] as const;

/** The screen's lines: the suggestions, numbered, each with its why, then the way to write one's own, then the notes. */
export function formatFirstTasks(name: string, found: FirstTaskSuggestions): string[] {
	const { suggestions } = found;
	if (suggestions.length === 0) {
		return [
			describeNothingToSuggest(name, found.excluded, found.testsFound),
			...found.notes.map((note) => `  ${note}`),
		];
	}
	const lines = [`${COUNT_WORDS[suggestions.length] ?? "Things"} Relay could do first on ${name}:`, ""];
	for (const [index, suggestion] of suggestions.entries()) {
		lines.push(`  ${index + 1}  ${suggestion.title}`);
		lines.push(`     ${suggestion.why}`);
		const unnamed = suggestion.files.filter((file) => !suggestion.title.includes(file));
		if (unnamed.length > 0) {
			lines.push(`     touches ${describeFiles(unnamed)}`);
		}
	}
	lines.push("", "  Or type your own task.");
	for (const note of found.notes) {
		lines.push(`  ${note}`);
	}
	return lines;
}

/** The question, worded for how many there are to choose from. */
export function firstTaskQuestion(count: number): string {
	if (count === 0) return "Type your own task (Enter to leave it for now): ";
	return `Choose ${count === 1 ? "1" : `1-${count}`}, or type your own task (Enter to leave it for now): `;
}

/** How to choose when nobody can be asked: the run's log, or a terminal that is not interactive. */
export function firstTaskHint(count: number): string {
	return count > 0
		? `Add one with: ${APP_NAME} queue suggest --pick <number>, or your own with: ${APP_NAME} queue add "<what to do>"`
		: `Add a task with: ${APP_NAME} queue add "<what to do>"`;
}

/** Reads an answer: a suggestion's number, the person's own task, or nothing. */
export function readFirstTaskChoice(
	answer: string | undefined,
	suggestions: readonly TaskSuggestion[],
): FirstTaskChoice {
	const text = answer?.trim() ?? "";
	if (!text) return undefined;
	if (/^\d+$/u.test(text)) {
		const number = Number(text);
		const suggestion = suggestions[number - 1];
		if (!suggestion) {
			throw new Error(
				suggestions.length === 0
					? "There are no suggestions to choose from. Type the task instead."
					: `There is no suggestion ${number}: choose 1${suggestions.length > 1 ? `-${suggestions.length}` : ""}.`,
			);
		}
		return { kind: "suggestion", suggestion, number };
	}
	return { kind: "own", text };
}

/** What a choice adds to the queue: the suggestion's task, or the person's text as `queue add` takes it (D-28). */
export function choiceTask(choice: NonNullable<FirstTaskChoice>): SuggestedTask {
	return choice.kind === "suggestion" ? choice.suggestion.task : { title: choice.text, brief: choice.text };
}

/**
 * THE CONTRACT IN THE TERMINAL (LOGIN_PLAN §2 F5, REPO-12), before a queue's first task runs:
 *
 *   Task:       Fix the 3 failing tests in 2 files
 *   Done when:  `npm run lint` passes; `npm test` passes (this is what the task fixes); no changes to .git/**, …
 *   Budget:     80 turns, which bind first; 12 h per attempt; $25.00 per task and $100.00 per day on your provider account
 *   Branch:     relay/fix-the-3-failing-tests-in-2-files
 *   Result:     a pull request on acme/api-gateway
 *
 *   On Free, this run works while this terminal is open. Closing the terminal stops it and puts the task back in the
 *   queue.
 *
 * Then one question: Enter runs it, e changes its brief or budgets, q leaves it queued.
 */
export function formatContract(contract: TaskContract): string[] {
	const rows = contractRows(contract);
	const width = Math.max(...rows.map((row) => row.label.length)) + 1;
	return [
		...rows.map((row) => `${`${row.label}:`.padEnd(width)}  ${row.value}`),
		"",
		runLifetime(contract, "terminal"),
	];
}

export const CONTRACT_QUESTION = "\n[Enter] run   [e] edit   [q] not now: ";

export type ContractAnswer = "run" | "edit" | "not now";

/** Reads the contract's answer. Leaving the question, as Ctrl+C does, is "not now"; anything unknown is undefined. */
export function readContractAnswer(answer: string | undefined): ContractAnswer | undefined {
	if (answer === undefined) return "not now";
	const text = answer.trim().toLowerCase();
	if (text === "" || text === "r" || text === "run") return "run";
	if (text === "e" || text === "edit") return "edit";
	if (text === "q" || text === "n" || text === "no" || text === "not now") return "not now";
	return undefined;
}

/**
 * One question at the terminal. Ctrl+C, a closed input or `signal` resolve with undefined, so leaving the question is
 * never an error: the queue is only left as it was.
 */
export function askAtTerminal(signal?: AbortSignal): Ask {
	return (question) =>
		new Promise((resolve) => {
			if (signal?.aborted) {
				resolve(undefined);
				return;
			}
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			let answered = false;
			const finish = (answer: string | undefined) => {
				if (answered) return;
				answered = true;
				signal?.removeEventListener("abort", leave);
				rl.close();
				resolve(answer);
			};
			const leave = () => finish(undefined);
			signal?.addEventListener("abort", leave, { once: true });
			rl.on("SIGINT", leave);
			rl.on("close", leave);
			rl.question(question, (answer) => finish(answer));
		});
}

function describeFiles(files: readonly string[]): string {
	const shown = files.slice(0, 3).join(", ");
	return files.length > 3 ? `${shown} and ${files.length - 3} more` : shown;
}
