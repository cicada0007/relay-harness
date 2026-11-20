/**
 * Consults of the Decider from inside a task's session (D-48): the fixed packet, the budget, the events, the
 * `ask_decider` tool, and what the runner does with a direction.
 */

import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	BLOCKED_NOTE,
	type ConsultAnswer,
	type ConsultReason,
	DECIDER_BLOCKED_NOTE_OPENING,
	EXPECTED_CHANGED_LINES,
	MAX_DESIGN_CONSULTS,
	type RunRequest,
	type TaskSize,
} from "@relay/supervisor";
import { Type } from "typebox";
import type { AgentAutonomousStatus } from "../autonomous.js";
import { defineTool, type ToolDefinition } from "../extensions/types.js";
import type { ModelRegistry } from "../model-registry.js";
import { consultDecider, type DeciderCall } from "./decider.js";
import { resolveModel } from "./models.js";
import type { DeciderBudget } from "./router.js";
import { taskText } from "./task-text.js";
import { formatRecentTurns, type RecentTurn } from "./unstick.js";

const execFileAsync = promisify(execFile);

const MAX_STAT_LINES = 40;
const MAX_FAILING_CHECK_CHARS = 2_000;
/** Untracked files counted toward a task's changed lines, and the largest one read. */
const MAX_COUNTED_NEW_FILES = 200;
const MAX_COUNTED_FILE_BYTES = 512 * 1024;

export const ASK_DECIDER_TOOL = "ask_decider";

/** The Decider a runner may consult, and the run's budget for it (D-46, D-48). */
export interface DeciderAccess {
	/** `provider/id` of the Decider now. A refusal can move the Decider during a run (D-61), so read it at each call. */
	readonly model: string;
	budget: DeciderBudget;
	/** Replaces a Decider the provider refused (D-61). */
	onRefused?: DeciderCall["onRefused"];
}

export interface ConsultInput {
	/** Turns the attempt has used. */
	turn: number;
	/** Why the session consults the Decider, as the Decider is told. */
	why: string;
	/** What set it off, for the log and the report: the question, the signal, the command or the size. */
	detail?: string;
	question?: string;
	recentTurns: readonly RecentTurn[];
	failingCheck?: string;
}

/** One attempt's consults: their count, the once-per-attempt ones already asked, and the call itself. */
export class TaskConsults {
	designConsults = 0;
	doneReturns = 0;
	private readonly asked = new Set<string>();

	constructor(
		private readonly access: DeciderAccess,
		private readonly request: RunRequest,
		private readonly log?: (line: string) => void,
	) {}

	has(key: string): boolean {
		return this.asked.has(key);
	}

	/** Marks a once-per-attempt consult as asked. False when it already was. */
	once(key: string): boolean {
		if (this.asked.has(key)) {
			return false;
		}
		this.asked.add(key);
		return true;
	}

	/**
	 * Asks the Decider, logging `consult.request` and `consult.direction` and reporting the cost. Returns undefined when the
	 * budget is used up or the answer could not be used; the caller then goes on without a direction.
	 */
	async consult(
		reason: ConsultReason,
		input: ConsultInput,
		registry: ModelRegistry,
		signal?: AbortSignal,
	): Promise<ConsultAnswer | undefined> {
		const request = this.request;
		const access = this.access;
		const log = this.log;
		const { task } = request;
		const requested = {
			type: "consult.request",
			reason,
			turn: input.turn,
			...(input.detail ? { detail: input.detail } : {}),
		};
		if (access.budget.exhausted) {
			request.onEvent?.({ ...requested, skipped: "budget" });
			log?.(`${task.id} did not ask the planner (${reason}): its budget is used up`);
			return undefined;
		}
		request.onEvent?.(requested);
		log?.(`${task.id} asks the planner at turn ${input.turn}: ${input.why}`);
		const changes = await describeTaskChanges(request.cwd, request.base, signal);
		const answer = await consultDecider(
			{
				model: resolveModel(registry, access.model),
				registry,
				// D-117: counted against the task on Relay models.
				relayTask: { id: task.id, attempt: request.attempt, limitUsd: () => task.budgets.usd },
				...(access.onRefused ? { onRefused: access.onRefused } : {}),
				...(signal ? { signal } : {}),
			},
			{
				why: input.why,
				task: taskText(task),
				...(input.question ? { question: input.question } : {}),
				recentTurns: formatRecentTurns(input.recentTurns),
				changes: changes.stat,
				...(input.failingCheck ? { failingCheck: input.failingCheck } : {}),
			},
		);
		access.budget.record(answer.costUsd, answer.calls);
		request.onDeciderCost?.(answer.costUsd);
		request.onEvent?.({
			type: "consult.direction",
			reason,
			...(answer.value ? { direction: answer.value.direction, instructions: answer.value.instructions } : {}),
			decider: answer.model,
			costUsd: answer.costUsd,
			tokens: answer.tokens,
			...(answer.error ? { note: answer.error } : {}),
		});
		log?.(
			answer.value
				? `${task.id}: the planner says ${answer.value.direction}${answer.value.instructions ? `: ${answer.value.instructions}` : ""}`
				: `${task.id}: the planner's answer could not be used: ${answer.error ?? "no answer"}`,
		);
		return answer.value;
	}
}

export interface TaskChanges {
	/** `git diff --stat` against the task's base, with untracked files, or a note when git could not tell. */
	stat: string;
	/** Lines added and removed, counting every line of a new file. */
	changedLines: number;
}

/** The worktree's changes against the task's base, committed or not (D-48). */
export async function describeTaskChanges(
	cwd: string,
	base: string | undefined,
	signal?: AbortSignal,
): Promise<TaskChanges> {
	const against = base ?? "HEAD";
	try {
		const [stat, numstat, untracked] = await Promise.all([
			git(cwd, ["diff", "--stat=120", "--no-renames", against], signal),
			git(cwd, ["diff", "--numstat", "--no-renames", against], signal),
			git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], signal),
		]);
		let changedLines = 0;
		for (const line of numstat.split("\n")) {
			const [added = "", removed = ""] = line.split("\t");
			changedLines += (Number.parseInt(added, 10) || 0) + (Number.parseInt(removed, 10) || 0);
		}
		const newFiles = untracked.split("\0").filter(Boolean);
		for (const file of newFiles.slice(0, MAX_COUNTED_NEW_FILES)) {
			changedLines += await countLines(join(cwd, file));
		}
		const lines = [
			...stat.split("\n").filter(Boolean),
			// The queue commits the worktree once the session ends, so a new file is not a gap to point out.
			...newFiles.map((file) => ` ${file} (new file)`),
		];
		const shown = lines.slice(0, MAX_STAT_LINES);
		return {
			stat:
				shown.length === 0
					? "none"
					: `${shown.join("\n")}${lines.length > shown.length ? `\n... and ${lines.length - shown.length} more lines` : ""}`,
			changedLines,
		};
	} catch {
		signal?.throwIfAborted();
		return { stat: "unknown: git could not read the worktree", changedLines: 0 };
	}
}

/** Whether a task's changes are over twice what its size allows (D-48). */
export function overExpectedSize(size: TaskSize, changedLines: number): boolean {
	return changedLines > 2 * EXPECTED_CHANGED_LINES[size];
}

/** The check a gate status asks a consult about: a command that has failed twice (D-48). */
export function repeatedGateFailure(
	status: Pick<AgentAutonomousStatus, "lastGateFailure"> | undefined,
): { command: string; output: string } | undefined {
	const failure = status?.lastGateFailure;
	if (!failure || failure.attempt < 2) {
		return undefined;
	}
	const output = `\`${failure.command}\` ${failure.exitText}\n${failure.output}`;
	return {
		command: failure.command,
		output: output.length > MAX_FAILING_CHECK_CHARS ? `${output.slice(0, MAX_FAILING_CHECK_CHARS - 3)}...` : output,
	};
}

/** The steering message a mid-run direction becomes, or undefined when there is nothing to tell the worker. */
export function steeringText(answer: ConsultAnswer, why: string): string | undefined {
	if (answer.direction === "change_approach") {
		return `The Decider, consulted because ${why}, says to change approach: ${answer.instructions}`;
	}
	if (answer.direction === "continue" && answer.instructions) {
		return `The Decider, consulted because ${why}, says to carry on: ${answer.instructions}`;
	}
	return undefined;
}

/** The prompt that sends a claim of done back to the session with the Decider's instructions (D-48). */
export function sendBackText(answer: ConsultAnswer): string {
	return [
		"Before your work goes to verification, the Decider reviewed it and sent it back:",
		answer.instructions,
		"Make these changes, run the checks again, and stop when they pass.",
	].join("\n\n");
}

/** Whether a direction stops the task for a person: split or escalate (D-48). */
export function stopsTask(answer: ConsultAnswer): boolean {
	return answer.direction === "split" || answer.direction === "escalate";
}

/** Writes BLOCKED.md with the Decider's words, so the task is parked with them (D-38, D-48). */
export async function writeDeciderNote(cwd: string, answer: ConsultAnswer, why: string): Promise<void> {
	const note =
		answer.direction === "split"
			? `# Blocked\n\n${DECIDER_BLOCKED_NOTE_OPENING} ${why}, says this task should be split. ${answer.instructions}\n\nAdd the parts with \`relay queue plan\` or \`relay queue add\`, then remove this task.\n`
			: `# Blocked\n\n${DECIDER_BLOCKED_NOTE_OPENING} ${why}, sent this task to a person. ${answer.instructions}\n`;
	await writeFile(join(cwd, BLOCKED_NOTE), note);
}

/** The `ask_decider` tool: the worker asks the Decider to settle a design choice (D-48). */
export function askDeciderTool(
	ask: (question: string, signal: AbortSignal | undefined) => Promise<string>,
): ToolDefinition {
	return defineTool({
		name: ASK_DECIDER_TOOL,
		label: "Ask the Decider",
		description: `Ask the Decider, the senior model overseeing this queue, to settle a design choice the task leaves open: which approach to take, where code should live, or how to read a conflict in the request. It sees the task, your latest turns and your changes, and answers with a short direction. Use it only for a choice that changes what you build, at most ${MAX_DESIGN_CONSULTS} times.`,
		parameters: Type.Object({
			question: Type.String({
				description: "The choice to settle, the options you see, and which you lean toward.",
			}),
		}),
		async execute(_toolCallId, params, signal) {
			return { content: [{ type: "text", text: await ask(params.question, signal) }], details: {} };
		},
	});
}

async function countLines(path: string): Promise<number> {
	try {
		if ((await stat(path)).size > MAX_COUNTED_FILE_BYTES) {
			return 0;
		}
		const content = await readFile(path, "utf8");
		return content ? content.split("\n").length : 0;
	} catch {
		return 0;
	}
}

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		timeout: 30_000,
		maxBuffer: 16 * 1024 * 1024,
		...(signal ? { signal } : {}),
	});
	return stdout.trim();
}
