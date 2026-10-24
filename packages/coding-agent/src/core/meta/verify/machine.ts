/**
 * Commands on a clean copy (D-99), through the queue's own check machine: a clean checkout beside the repository, or an
 * E2B sandbox when `RELAY_E2B_TASKS` is on (D-50, D-89). Each run prepares the copy as the queue does (`initialize`,
 * `maintenance`, the services) and then runs the commands asked for in place of the gates, stopping at the first that
 * fails. A preparation that fails is the attempt's failure, as the queue counts it; a machine that fails or a budget that
 * is spent is a check that did not run.
 *
 * Not the person's own runners (D-69): a runner command or a GitHub Actions workflow reports one run for all the
 * commands, and the workflow pushes the branch it checks. A result whose runs do not name the commands is read as one
 * verdict for them all.
 */

import { type CheckResult, commandSucceeded, type GateRun, MAX_ATTEMPTS, type Task } from "@relay/supervisor";
import { tail, type VerifyContext } from "./context.js";

/** How much of a command's output a check's detail keeps. */
export const DETAIL_OUTPUT_CHARS = 800;

/** One run on a clean copy: its result, or why it did not run, and whether that was the copy failing to prepare. */
export type CleanRun = { ran: true; result: CheckResult } | { ran: false; why: string; preparationFailed: boolean };

/**
 * Runs `commands` on a clean copy of `head`, unless the budget is spent. `label` names the copy's folder. A reproducing
 * test is one of the project's tests (`asTests`), so the blueprint's services come up for it as for them (REPO-08).
 */
export async function runClean(
	ctx: VerifyContext,
	label: string,
	head: string,
	commands: readonly string[],
	asTests = false,
): Promise<CleanRun> {
	const refused = ctx.budget.refusal();
	if (refused) return { ran: false, why: refused, preparationFailed: false };
	let result: CheckResult;
	try {
		result = await ctx.runner.check({
			task: checkTask(ctx.task.id, label),
			attempt: 1,
			head,
			base: ctx.task.baseCommit,
			commands: {
				...ctx.commands,
				gates: [...commands],
				...(asTests && ctx.commands.tests ? { tests: [...ctx.commands.tests, ...commands] } : {}),
			},
			timeoutMs: ctx.timeoutMs,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
	} catch (error) {
		ctx.signal?.throwIfAborted();
		return {
			ran: false,
			why: `the check machine failed: ${error instanceof Error ? error.message : String(error)}`,
			preparationFailed: false,
		};
	}
	ctx.budget.spend(result.sandbox?.usd ?? 0);
	ctx.signal?.throwIfAborted();
	if (result.failedStage) {
		const last = result.report.runs.at(-1);
		const why =
			result.failedStage === "services"
				? `the services the tests need did not come up in ${result.place}${result.servicesFailure ? ` (${result.servicesFailure})` : ""}`
				: `preparing ${result.place} failed during ${result.failedStage}${last ? `, at \`${last.command}\`` : ""}`;
		// The services not coming up is this machine's, not the attempt's; an install or set-up that fails is the attempt's.
		return { ran: false, why, preparationFailed: result.failedStage !== "services" };
	}
	return { ran: true, result };
}

/**
 * The run of `command` in a result, when it ran. A result whose runs name none of the commands asked for (a runner that
 * reports one run for them all) stands for each of them: its last run.
 */
export function runOf(result: CheckResult, command: string, asked: readonly string[] = [command]): GateRun | undefined {
	const runs = result.report.runs;
	const named = runs.find((run) => run.command === command);
	if (named) return named;
	if (runs.some((run) => asked.includes(run.command))) return undefined;
	const last = runs.at(-1);
	return last ? { ...last, command } : undefined;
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
