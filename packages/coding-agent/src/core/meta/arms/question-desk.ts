/**
 * THE QUESTION DESK (E7, D-108): where an agent's question waits for the person while the other agents keep going.
 * One desk for each task's attempt (`MetaTaskRunner`), given to the arm runner (`RunArmsOptions.questions`).
 *
 * Parking a question (`park`):
 * - The queue's task holds it (`Task.question`), so every screen reads the task as `needs-answer` with C06's card
 *   (`taskViewFromRecords`); the run's log gets `task.question`, which the task's own log writes as its `question` line
 *   and the `needs-answer` state; and the person is told once (`notify`: the bell, the desktop, the phone hook, M03).
 * - One question shows at a time: a second agent's waits behind the first and is shown once the first is answered or
 *   closes.
 * - The asking agent's harness has already stopped, so it uses no plan or budget while it waits.
 *
 * It ends one of three ways:
 * - **Answered.** `relay answer <task> <text|n>` (and `/answer`) appends to `<queue>/answers.jsonl`
 *   (`core/tasks/answers.ts`); the desk reads the first answer for this task and agent given since the question was
 *   shown (or one kept from before it, given with no question waiting, as `relay answer` promises), writes
 *   `task.answered`, clears the task's question, and hands the answer and the action of the choice picked back.
 * - **Closed by itself** when the arm's signal aborts (another attempt proven first, or the task stopped) or nobody
 *   answered in `waitMs`: `task.question.closed` with the reason, and the task's question cleared.
 * - An arm over `MAX_QUESTIONS_PER_ARM` is not parked at all.
 *
 * `allow` runs the one command a person allowed, once, in the agent's copy, with the arm's clean environment
 * (`sandbox.ts`), and says what came of it.
 */

import { QueueStore, type TaskQuestion } from "@relay/supervisor";
import { readAnswers, type TaskAnswer } from "../../tasks/answers.js";
import { runCliOnce } from "./cli-process.js";
import {
	type ArmQuestion,
	type ArmQuestionChoice,
	MAX_QUESTIONS_PER_ARM,
	type QuestionAction,
	questionChoices,
	questionContract,
	recommendedChoice,
	ruleOfCommand,
} from "./questions.js";
import type { ArmEvent } from "./run-arms.js";
import { armEnvironment } from "./sandbox.js";

/** How long a question waits for its answer before it closes, once shown. Default four hours. */
export const QUESTION_WAIT_MS = 4 * 60 * 60_000;
/** How often the desk looks for an answer. */
export const ANSWER_POLL_MS = 1_000;
/** How long a command the person allowed may run. */
const ALLOWED_COMMAND_MS = 10 * 60_000;

/** Who tells the person: the chat's notification hub (`core/notify`), or nothing. */
export interface QuestionNotify {
	notify(transition: {
		kind: "needs-answer";
		task: string;
		agent?: string;
		question?: string;
		detail?: string;
	}): unknown;
	/** The task left the notifying state, so its next question notifies again. */
	observe(task: string, state: string): void;
}

export interface QuestionDeskOptions {
	queueDir: string;
	taskId: string;
	/** How rows name the task, for the notification: "#230", "upload-limits". Default: its id. */
	taskName?: string;
	/** Events for the run's log, which writes the task's own log from them. */
	emit: (event: ArmEvent) => void;
	/** Sets or clears the queue task's question. Default: the queue's store. */
	setQuestion?: (question: TaskQuestion | undefined) => Promise<void>;
	notify?: QuestionNotify;
	/** The answers kept for the task. Default: `<queue>/answers.jsonl`. */
	answers?: () => TaskAnswer[];
	/** The person's rules (`.relay/config.toml`'s never list), for the prompt and a question's `blockedBy`. */
	never?: readonly string[];
	/** The environment an allowed command gets its clean one from. Default: this process's. */
	env?: NodeJS.ProcessEnv;
	pollMs?: number;
	waitMs?: number;
	now?: () => number;
	log?: (line: string) => void;
}

/** What the arm runner asks the desk: what arms are told, parking a question, and running an allowed command. */
export interface ArmQuestions {
	/** What an arm is told about asking (`questionContract`). */
	contract(): string;
	park(input: ParkInput): Promise<ParkResult>;
	allow(command: string, worktree: string): Promise<{ command: string; exitCode: number | null; output: string }>;
}

export interface ParkInput {
	armId: string;
	/** The asking agent, as rows name it: "claude". */
	agent: string;
	/** The agents still working on the task besides it: "codex". */
	others: readonly string[];
	question: ArmQuestion;
	/** Aborts when the arm must stop: the task stopped, or another attempt was proven. */
	signal: AbortSignal;
	/** Why it stopped, once `signal` aborts: "another attempt, a1, was proven first". */
	closeReason?: () => string;
}

/** The person's answer as the arm goes on with it. */
export interface ParkedAnswer {
	text: string;
	choice?: number;
	action: QuestionAction;
	at: number;
}

export type ParkResult = { answered: ParkedAnswer } | { closed: string; aborted: boolean };

interface Waiting {
	input: ParkInput;
	choices: ArmQuestionChoice[];
	recommended?: number;
	blockedBy?: string;
	/** When it was shown to the person; unset while it waits behind another. */
	askedAt?: number;
}

export class QuestionDesk implements ArmQuestions {
	private readonly line: Waiting[] = [];
	private readonly asked = new Map<string, number>();
	private readonly used = new Set<string>();
	private readonly since: number;
	private writes: Promise<void> = Promise.resolve();

	constructor(private readonly options: QuestionDeskOptions) {
		this.since = this.now();
	}

	contract(): string {
		return questionContract(this.options.never ?? []);
	}

	async park(input: ParkInput): Promise<ParkResult> {
		const count = (this.asked.get(input.armId) ?? 0) + 1;
		this.asked.set(input.armId, count);
		if (count > MAX_QUESTIONS_PER_ARM) {
			const reason = `${input.agent} asked more than ${MAX_QUESTIONS_PER_ARM} questions in one attempt`;
			this.options.log?.(`${this.options.taskId} ${input.armId}'s question was not parked: ${reason}`);
			return { closed: reason, aborted: false };
		}
		const { question } = input;
		const blockedBy = question.blockedBy ?? ruleOfCommand(question.command, this.options.never ?? []);
		const recommended = recommendedChoice(question);
		const waiting: Waiting = {
			input,
			choices: questionChoices(question, input.agent, input.others),
			...(recommended === undefined ? {} : { recommended }),
			...(blockedBy ? { blockedBy } : {}),
		};
		this.line.push(waiting);
		let deadline = Number.POSITIVE_INFINITY;
		try {
			for (;;) {
				if (input.signal.aborted) {
					return await this.close(waiting, input.closeReason?.() ?? "the task was stopped", true);
				}
				if (waiting.askedAt === undefined && this.line[0] === waiting) {
					await this.show(waiting);
					deadline = this.now() + (this.options.waitMs ?? QUESTION_WAIT_MS);
				}
				if (waiting.askedAt !== undefined) {
					const answer = this.answerFor(waiting);
					if (answer) return { answered: await this.answered(waiting, answer) };
					if (this.now() >= deadline) {
						return await this.close(
							waiting,
							`nobody answered within ${hoursText(this.options.waitMs ?? QUESTION_WAIT_MS)}`,
							false,
						);
					}
				}
				await sleep(this.options.pollMs ?? ANSWER_POLL_MS, input.signal);
			}
		} finally {
			const at = this.line.indexOf(waiting);
			if (at >= 0) this.line.splice(at, 1);
		}
	}

	async allow(
		command: string,
		worktree: string,
	): Promise<{ command: string; exitCode: number | null; output: string }> {
		const env = armEnvironment({ from: this.options.env ?? process.env });
		const run = await runCliOnce("/bin/sh", ["-c", command], { cwd: worktree, env, timeoutMs: ALLOWED_COMMAND_MS });
		const output = [run.stdout, run.stderr, run.error].filter(Boolean).join("\n");
		this.options.emit({
			type: "arm.command",
			taskId: this.options.taskId,
			actor: "relay",
			command,
			exitCode: run.code,
			at: this.now(),
		});
		this.options.log?.(
			`${this.options.taskId} ran \`${command}\`, which the person allowed for this task only: ${run.code === null ? "it did not finish" : `exit ${run.code}`}`,
		);
		return { command, exitCode: run.code, output };
	}

	/** Shows a question to the person: on the task, in the logs, and told once. */
	private async show(waiting: Waiting): Promise<void> {
		const { input, choices } = waiting;
		const { question } = input;
		const askedAt = this.now();
		waiting.askedAt = askedAt;
		const labels = choices.map((choice) => choice.label);
		await this.setQuestion({
			text: question.text,
			arm: input.agent,
			askedAt,
			choices: labels,
			...(waiting.recommended === undefined ? {} : { recommended: waiting.recommended }),
			...(question.command ? { command: question.command } : {}),
			...(question.why ? { why: question.why } : {}),
			...(waiting.blockedBy ? { blockedBy: waiting.blockedBy } : {}),
		});
		this.options.emit({
			type: "task.question",
			taskId: this.options.taskId,
			arm: input.armId,
			actor: input.agent,
			at: askedAt,
			text: question.text,
			source: question.source,
			choices: labels,
			...(waiting.recommended === undefined ? {} : { recommended: waiting.recommended }),
			...(question.command ? { command: question.command } : {}),
			...(question.why ? { why: question.why } : {}),
			...(waiting.blockedBy ? { blockedBy: waiting.blockedBy } : {}),
		});
		this.options.notify?.notify({
			kind: "needs-answer",
			task: this.options.taskName ?? this.options.taskId,
			agent: input.agent,
			question: question.text,
		});
		this.options.log?.(
			`${this.options.taskId} ${input.armId} (${input.agent}) asks the person: "${question.text}"; nothing waits on it${input.others.length > 0 ? `, ${input.others.join(", ")} keep${input.others.length === 1 ? "s" : ""} going` : ""}`,
		);
	}

	/** The first answer for it: given since it was shown, or kept from before with no question waiting. */
	private answerFor(waiting: Waiting): TaskAnswer | undefined {
		const askedAt = waiting.askedAt ?? Number.POSITIVE_INFINITY;
		const all = this.options.answers?.() ?? readAnswers(this.options.queueDir, this.options.taskId);
		return all.find((answer) => {
			if (answer.taskId !== this.options.taskId || this.used.has(answerKey(answer))) return false;
			if (answer.arm && answer.arm !== waiting.input.agent) return false;
			if (answer.at >= askedAt) return !answer.question || answer.question === waiting.input.question.text;
			return answer.question === undefined && answer.at >= this.since;
		});
	}

	private async answered(waiting: Waiting, answer: TaskAnswer): Promise<ParkedAnswer> {
		this.used.add(answerKey(answer));
		const { choices } = waiting;
		const typed = /^\s*(\d+)\s*$/u.exec(answer.answer);
		const index =
			answer.choice !== undefined && answer.choice >= 0 && answer.choice < choices.length
				? answer.choice
				: typed && Number(typed[1]) >= 1 && Number(typed[1]) <= choices.length
					? Number(typed[1]) - 1
					: choices.findIndex((choice) => choice.label.toLowerCase() === answer.answer.trim().toLowerCase());
		const picked = index >= 0 ? choices[index] : undefined;
		const text = picked && typed ? picked.label : answer.answer;
		const at = this.now();
		this.options.emit({
			type: "task.answered",
			taskId: this.options.taskId,
			arm: waiting.input.armId,
			at,
			answer: text,
			...(index >= 0 ? { choice: index } : {}),
		});
		await this.setQuestion(undefined);
		this.options.notify?.observe(this.options.taskName ?? this.options.taskId, "running");
		this.options.log?.(
			`${this.options.taskId} ${waiting.input.armId} (${waiting.input.agent}) has the person's answer: "${text}"`,
		);
		return { text, ...(index >= 0 ? { choice: index } : {}), action: picked?.action ?? "answer", at };
	}

	private async close(waiting: Waiting, reason: string, aborted: boolean): Promise<ParkResult> {
		if (waiting.askedAt !== undefined) {
			this.options.emit({
				type: "task.question.closed",
				taskId: this.options.taskId,
				arm: waiting.input.armId,
				at: this.now(),
				reason,
			});
			await this.setQuestion(undefined);
			this.options.notify?.observe(this.options.taskName ?? this.options.taskId, "running");
		}
		this.options.log?.(`${this.options.taskId} ${waiting.input.armId}'s question closed: ${reason}`);
		return { closed: reason, aborted };
	}

	/** Writes the task's question in order, so a clear never lands after the next question's set. */
	private setQuestion(question: TaskQuestion | undefined): Promise<void> {
		const write =
			this.options.setQuestion ??
			(async (value: TaskQuestion | undefined) => {
				await new QueueStore(this.options.queueDir).update(this.options.taskId, (task) => {
					if (value) task.question = value;
					else delete task.question;
				});
			});
		this.writes = this.writes.then(() =>
			write(question).catch((error: unknown) => {
				this.options.log?.(
					`${this.options.taskId}'s question could not be ${question ? "kept" : "cleared"} on the task: ${error instanceof Error ? error.message : String(error)}`,
				);
			}),
		);
		return this.writes;
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}
}

function answerKey(answer: TaskAnswer): string {
	return `${answer.at}\u0000${answer.answer}`;
}

/** "4 h", "30 min". */
function hoursText(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	return minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
}

/** Waits `ms`, or less when `signal` aborts. Never throws. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}
