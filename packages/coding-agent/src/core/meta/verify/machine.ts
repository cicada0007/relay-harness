/**
 * Commands on a clean copy (D-99), through the queue's own check machine: a clean checkout beside the repository, or an
 * E2B sandbox when `RELAY_E2B_TASKS` is on (D-50, D-89). Each run prepares the copy as the queue does (`initialize`,
 * `maintenance`, the services) and then runs the commands asked for in place of the gates, stopping at the first that
 * fails. A preparation that fails is the attempt's failure, as the queue counts it; a machine that fails or a budget that
 * is spent is a check that did not run.
 *
 * Amended 25 Oct 2026:
 * - **The person's own runners (D-69)** report one run for every command they are given, and the GitHub Actions runner
 *   pushes the branch it checks (D-70). Where the person chose one (`verifierMachine`), the verifier uses it when it can
 *   run each command on its own: over ssh, one command per run, so every verdict is that command's. A runner command
 *   runs the checks its own way and a workflow is one run of its own, so those checks run in a clean checkout on this
 *   machine instead, and the pick's reason says why. The verifier never pushes a branch: the person's runner setting
 *   lets Relay push the task's own branch for its checks, not one for each attempt.
 * - **A check in a sandbox that bills is held at an estimate before it runs** (`checkEstimateUsd`): what the machine's
 *   last check cost, else relay.arch's `verify.sandboxCheckUsd`. A check that does not fit does not start, and checks
 *   started at once cannot both spend the same money.
 */

import {
	type CheckResult,
	type CheckRunner,
	commandSucceeded,
	type GateRun,
	MAX_ATTEMPTS,
	type RunnerKind,
	type Task,
} from "@relay/supervisor";
import { usdText } from "../../sandbox/e2b-pricing.js";
import { type CheckMachineInfo, tail, type VerifyContext } from "./context.js";

/** Why the verifier's checks do not run by the person's runner command (D-69). */
export const OWN_COMMAND_NOTE =
	"The checks ran in clean checkouts on this machine, not by your runner command: it runs the checks its own way and gives one verdict for them all, and each check here needs a verdict of its own.";

/** Why the verifier's checks do not run on the person's GitHub Actions workflow (D-70). */
export const ACTIONS_NOTE =
	"The checks ran in clean checkouts on this machine, not on GitHub Actions: a workflow run gives one verdict for all of it and needs a branch pushed for each attempt, and your runner setting lets Relay push only the task's own branch.";

/**
 * The machine the verifier's checks run on (D-99, amended 25 Oct 2026). `machine` is the queue's own: the person's own
 * runner when the blueprint names one and the run uses it (`ownRunner`), else a clean checkout here or an E2B sandbox
 * (`billed` when it is one in the person's own account). `local` is a clean checkout on this machine.
 */
export function verifierMachine(input: {
	machine: CheckRunner;
	local: () => CheckRunner;
	ownRunner?: RunnerKind;
	billed?: boolean;
}): { runner: CheckRunner; info: CheckMachineInfo } {
	switch (input.ownRunner) {
		case "ssh":
			return { runner: input.machine, info: { onePerRun: true } };
		case "command":
			return { runner: input.local(), info: { note: OWN_COMMAND_NOTE } };
		case "github_actions":
			return { runner: input.local(), info: { note: ACTIONS_NOTE } };
		default:
			return { runner: input.machine, info: input.billed ? { billed: true } : {} };
	}
}

/** What each check machine's last check cost, when it billed, for the next check's estimate. */
const lastCheckUsd = new WeakMap<CheckRunner, number>();

/**
 * What a check is held at before it runs: what the machine's last check cost, else relay.arch's
 * `verify.sandboxCheckUsd` for a machine that bills by the second. Nothing on a machine that does not bill.
 */
export function checkEstimateUsd(ctx: Pick<VerifyContext, "runner" | "machine" | "rules">): number {
	const last = lastCheckUsd.get(ctx.runner);
	if (last !== undefined) return last;
	return ctx.machine.billed ? (ctx.rules.sandboxCheckUsd ?? 0) : 0;
}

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
	const estimate = checkEstimateUsd(ctx);
	const left = ctx.budget.remaining();
	let refused = ctx.budget.refusal();
	if (!refused && estimate > left) {
		ctx.budget.refused();
		refused = `a check here is expected to cost about ${usdText(estimate)}, and the task's budget has ${usdText(left)} left`;
	}
	if (refused) return { ran: false, why: refused, preparationFailed: false };
	// Held while it runs, so checks started at once cannot both spend it.
	const release = ctx.budget.hold(estimate);
	let result: CheckResult;
	// E6: a reproducing test is never let off by the blueprint's allowed failures; only the project's own checks are.
	const { allowedFailures, ...own } = ctx.commands;
	try {
		result = await ctx.runner.check({
			task: checkTask(ctx.task.id, label),
			attempt: 1,
			head,
			base: ctx.task.baseCommit,
			commands: {
				...own,
				gates: [...commands],
				...(asTests && ctx.commands.tests ? { tests: [...ctx.commands.tests, ...commands] } : {}),
				...(!asTests && allowedFailures ? { allowedFailures } : {}),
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
	} finally {
		release();
	}
	const usd = result.sandbox?.usd;
	if (usd !== undefined && Number.isFinite(usd) && usd >= 0) lastCheckUsd.set(ctx.runner, usd);
	ctx.budget.spend(usd ?? 0);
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
