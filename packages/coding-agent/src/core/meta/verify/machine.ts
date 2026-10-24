/**
 * Commands on a clean copy (D-99), through the queue's own check machine: the runner the queue verifies every task with
 * (a clean checkout beside the repository, an E2B sandbox when `RELAY_E2B_TASKS` is on, or the person's own runner,
 * D-50, D-69, D-89). Each run prepares the copy as the queue does (`initialize`, `maintenance`, the services) and then
 * runs the commands asked for in place of the gates, stopping at the first that fails.
 */

import { type CheckResult, commandSucceeded, type GateRun, MAX_ATTEMPTS, type Task } from "@relay/supervisor";
import { tail, type VerifyContext } from "./context.js";

/** How much of a command's output a check's detail keeps. */
export const DETAIL_OUTPUT_CHARS = 800;

/** One run on a clean copy: its result, or why it did not run. */
export type CleanRun = { ran: true; result: CheckResult } | { ran: false; why: string };

/** Runs `commands` on a clean copy of `head`, unless the budget is spent. `label` names the copy's folder. */
export async function runClean(
	ctx: VerifyContext,
	label: string,
	head: string,
	commands: readonly string[],
): Promise<CleanRun> {
	const refused = ctx.budget.refusal();
	if (refused) return { ran: false, why: refused };
	let result: CheckResult;
	try {
		result = await ctx.runner.check({
			task: checkTask(ctx.task.id, label),
			attempt: 1,
			head,
			base: ctx.task.baseCommit,
			commands: { ...ctx.commands, gates: [...commands] },
			timeoutMs: ctx.timeoutMs,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
	} catch (error) {
		ctx.signal?.throwIfAborted();
		return { ran: false, why: `the check machine failed: ${error instanceof Error ? error.message : String(error)}` };
	}
	ctx.budget.spend(result.sandbox?.usd ?? 0);
	ctx.signal?.throwIfAborted();
	if (result.failedStage) {
		const last = result.report.runs.at(-1);
		const why =
			result.failedStage === "services"
				? `the services the tests need did not come up in ${result.place}${result.servicesFailure ? ` (${result.servicesFailure})` : ""}`
				: `preparing ${result.place} failed during ${result.failedStage}${last ? `, at \`${last.command}\`` : ""}`;
		return { ran: false, why };
	}
	return { ran: true, result };
}

/** The run of `command` in a result, when it ran. */
export function runOf(result: CheckResult, command: string): GateRun | undefined {
	return result.report.runs.find((run) => run.command === command);
}

/** How a command ended, in a few words: `passed`, `exited 1`, `timed out`. */
export function ending(run: GateRun): string {
	if (commandSucceeded(run)) return "passed";
	if (run.timedOut) return "timed out";
	return `exited ${run.exitCode ?? "without a code"}`;
}

/** What a run printed, cut to the end a detail keeps. */
export function outputOf(run: GateRun): string {
	return tail(run.output, DETAIL_OUTPUT_CHARS);
}

/** Where a result ran, in a sentence's words, with the sandbox or runner it used. */
export function placeOf(result: CheckResult): string {
	return result.fallback ? `${result.place} (${result.where}: ${result.fallback})` : result.place;
}

/**
 * The engine's task a check runs under. The check machine uses its id to name the clean copy, so each run gets its own:
 * `<task>-<label>`, kept to the characters a folder name may hold.
 */
export function checkTask(taskId: string, label: string): Task {
	const id = `${taskId}-${label}`.replace(/[^A-Za-z0-9._-]/gu, "-");
	return {
		id,
		slug: id,
		title: `Verify ${label}`,
		brief: `The meta-harness verifier's check ${label} of task ${taskId}.`,
		source: { kind: "text" },
		priority: "normal",
		seq: 0,
		status: "running",
		attempts: 0,
		maxAttempts: MAX_ATTEMPTS,
		branch: `relay/verify-${id}`,
		budgets: { turns: 1 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
	};
}
