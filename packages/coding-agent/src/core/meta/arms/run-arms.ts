/**
 * RUN ARMS (D-98): every arm of a task's plan, at once, each in its own copy of the repository.
 *
 * For each arm the router chose: a fresh git worktree of the repository at the task's base commit, readied as the queue
 * readies a task's worktree (`initialize`, then `maintenance`) when it works on this machine, and the arm's harness run
 * there: Relay's own worker session, the person's Claude Code, or the person's Codex (`relay-arm.ts`, `cli-arm.ts`).
 * An arm in E2B works in a sandbox brought to its worktree, and its work comes back to that worktree (D-89).
 *
 * Each arm is stopped at its own budget and at the task's abort signal, and leaves a `FinishedAttempt`: its whole
 * change against the base (new files included), the steps it took, what it cost, how long it ran and how it ended. An
 * arm that cannot run (its harness is not installed, its person is not signed in, its sandbox cannot be had) ends
 * `failed` with the reason in plain words. One arm failing never fails the others, or the task.
 */

import { join } from "node:path";
import { SANDBOX_REPO_DIR } from "../../sandbox/check-runner.js";
import { worktreeTree } from "../../sandbox/task-sandbox.js";
import type {
	ArmEnding,
	ArmSpec,
	ArmStep,
	ArmStrategy,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	RoutePlan,
	RunArms,
	TaskProfile,
} from "../types.js";
import {
	addArmWorktree,
	attemptDiff,
	copyArmWorktree,
	removeArmWorktree,
	restoreArmFiles,
	treeOf,
} from "./worktrees.js";

/** What a harness is given to work one arm. */
export interface ArmRunInput {
	task: MetaTask;
	profile: TaskProfile;
	arm: ArmSpec;
	/** The arm's own worktree, at the task's base commit, readied when the arm works here. */
	worktree: string;
	/** What the arm is asked, for a harness that takes a prompt: the request, the rules and the strategy. */
	prompt: string;
	/** The task's abort signal: the arm stops when it aborts. */
	signal: AbortSignal;
}

/** What a harness says about the arm it worked. Its change is read from the worktree afterwards. */
export interface ArmRunOutput {
	steps: ArmStep[];
	costUsd: number;
	ending: ArmEnding;
	error?: string;
}

/** Works one arm with one harness. Never throws for the arm's own failure: it ends `failed` with a reason. */
export interface ArmDriver {
	run(input: ArmRunInput): Promise<ArmRunOutput>;
	/**
	 * One more round for an arm that already worked the task, in the same worktree, told `sendBack` (the verifier's one
	 * repair try, D-99, D-103). Its steps are the arm's whole steps after it, the first round's included. A driver
	 * without it is run again with a follow-up prompt (`armPrompt` with `sendBack`), and its new steps follow the first
	 * round's.
	 */
	followUp?(input: ArmRunInput, sendBack: string): Promise<ArmRunOutput>;
}

export interface RunArmsOptions {
	/** Where the arms' worktrees go: `<dir>/<task>/<arm>`. */
	dir: string;
	/** A driver for each harness this run can work. A harness without one ends its arms `failed`. */
	drivers: Partial<Record<HarnessId, ArmDriver>>;
	/**
	 * Readies an arm's copy on this machine as the queue readies a task's worktree: `initialize`, then `maintenance`.
	 * Returns why it failed, when it did. An arm in E2B is readied in its sandbox instead.
	 */
	prepare?: (worktree: string, signal: AbortSignal) => Promise<string | undefined>;
	now?: () => number;
	log?: (line: string) => void;
}

/** The harnesses, as a person reads them. */
export const HARNESS_NAMES: Readonly<Record<HarnessId, string>> = {
	relay: "Relay",
	"claude-code": "Claude Code",
	codex: "Codex",
};

/** The run-arms part (D-98). */
export function createRunArms(options: RunArmsOptions): RunArms {
	return (task, profile, plan, signal) =>
		runArms(options, task, profile, plan, signal ?? new AbortController().signal);
}

async function runArms(
	options: RunArmsOptions,
	task: MetaTask,
	profile: TaskProfile,
	plan: RoutePlan,
	signal: AbortSignal,
): Promise<FinishedAttempt[]> {
	const now = options.now ?? Date.now;
	return Promise.all(
		plan.arms.map(async (arm): Promise<FinishedAttempt> => {
			const worktree = armWorktreeDir(options.dir, task.id, arm.id);
			const startedAt = now();
			const finish = async (output: ArmRunOutput): Promise<FinishedAttempt> => {
				const diff = await attemptDiff(worktree, task.baseCommit).catch(() => "");
				return {
					arm,
					worktree,
					baseCommit: task.baseCommit,
					diff,
					steps: output.steps,
					costUsd: output.costUsd,
					durationMs: Math.max(0, now() - startedAt),
					ending: output.ending,
					...(output.error ? { error: output.error } : {}),
				};
			};
			const failed = (error: string): Promise<FinishedAttempt> =>
				finish({ steps: [], costUsd: 0, ending: signal.aborted ? "timed-out" : "failed", error });
			try {
				await addArmWorktree(task.repoDir, worktree, task.baseCommit);
			} catch (error) {
				return {
					arm,
					worktree,
					baseCommit: task.baseCommit,
					diff: "",
					steps: [],
					costUsd: 0,
					durationMs: Math.max(0, now() - startedAt),
					ending: "failed",
					error: `its copy of the repository could not be made: ${messageOf(error)}`,
				};
			}
			const driver = options.drivers[arm.harness];
			if (!driver) {
				return failed(`${HARNESS_NAMES[arm.harness]} arms cannot run in this queue run`);
			}
			try {
				if (arm.where === "local" && options.prepare) {
					const failure = await options.prepare(worktree, signal);
					if (failure) return failed(`readying its copy of the repository failed: ${failure}`);
				}
				signal.throwIfAborted();
				const prompt = armPrompt(task, profile, arm, arm.where === "e2b" ? SANDBOX_REPO_DIR : worktree);
				const output = await driver.run({ task, profile, arm, worktree, prompt, signal });
				options.log?.(`${task.id} arm ${arm.id} (${describeArm(arm)}) ${endingWords(output)}`);
				return finish(output);
			} catch (error) {
				return failed(signal.aborted ? "the task was stopped before this arm finished" : messageOf(error));
			}
		}),
	);
}

/**
 * The verifier's one repair try for one arm (D-99, D-103): the arm that made `attempt` works one more round, told
 * `sendBack`, held to `budgetUsd` and stopped by `signal`. A Relay arm goes on through its runner, its session told what
 * failed; Claude Code and Codex get a follow-up prompt. The result is the attempt as the arm left it then: its whole
 * change, its steps, and its cost and time with the first round's.
 *
 * Amended 25 Oct 2026: the round works in a copy of the attempt's worktree (`repairWorktreeDir`), a new detached
 * worktree with the attempt's files laid over the base and readied as the arm's own copy was, so the attempt as it
 * first finished is still there for the verifier to keep when the repair does worse. A Relay session that goes on is
 * told its work moved there; should the round change the first copy all the same, that copy is put back as it was.
 * The copy is the result's worktree, and whoever keeps the result removes it (`removeArmWorktree`). Throws only when
 * `signal` stops it, when the copy cannot be made or readied, or when this run cannot work the arm's harness at all;
 * the copy is removed first.
 */
export async function repairArm(
	options: Pick<RunArmsOptions, "drivers" | "prepare" | "now" | "log">,
	input: {
		task: MetaTask;
		profile: TaskProfile;
		attempt: FinishedAttempt;
		sendBack: string;
		budgetUsd: number;
		signal: AbortSignal;
	},
): Promise<FinishedAttempt> {
	const { task, profile, attempt, signal } = input;
	const now = options.now ?? Date.now;
	const startedAt = now();
	const arm: ArmSpec = { ...attempt.arm, budgetUsd: Math.max(0, input.budgetUsd) };
	const driver = options.drivers[arm.harness];
	if (!driver) {
		// Not run again: the attempt stands as it was, and the verifier says the try failed.
		throw new Error(`${HARNESS_NAMES[arm.harness]} arms cannot run in this queue run`);
	}
	const copy = repairWorktreeDir(attempt.worktree);
	let state: string;
	try {
		state = await copyArmWorktree(task.repoDir, attempt.worktree, attempt.baseCommit, copy);
	} catch (error) {
		await removeArmWorktree(task.repoDir, copy);
		throw new Error(`its copy for one more try could not be made: ${messageOf(error)}`);
	}
	let output: ArmRunOutput;
	let steps: ArmStep[];
	try {
		if (arm.where === "local" && options.prepare) {
			const failure = await options.prepare(copy, signal);
			if (failure) throw new Error(`readying its copy for one more try failed: ${failure}`);
		}
		signal.throwIfAborted();
		// A Relay session that goes on knows the first copy's paths: it is told where its work is now.
		const sendBack = driver.followUp ? `${copiedText(copy, attempt.worktree)}\n\n${input.sendBack}` : input.sendBack;
		const prompt = armPrompt(task, profile, arm, arm.where === "e2b" ? SANDBOX_REPO_DIR : copy, sendBack);
		const runInput: ArmRunInput = { task, profile, arm, worktree: copy, prompt, signal };
		try {
			if (driver.followUp) {
				output = await driver.followUp(runInput, sendBack);
				steps = output.steps;
			} else {
				output = await driver.run(runInput);
				steps = [...attempt.steps, ...output.steps];
			}
		} catch (error) {
			signal.throwIfAborted();
			output = { steps: [], costUsd: 0, ending: "failed", error: messageOf(error) };
			steps = attempt.steps;
		}
	} catch (error) {
		await removeArmWorktree(task.repoDir, copy);
		throw error;
	}
	// The attempt as it first finished must still be there: put back whatever the round changed in its copy.
	const firstTree = await treeOf(task.repoDir, state);
	const nowTree = await worktreeTree(attempt.worktree).catch(() => firstTree);
	if (nowTree !== firstTree) {
		await restoreArmFiles(attempt.worktree, state);
		options.log?.(
			`${task.id} arm ${arm.id}'s one more try changed its first copy too, which is put back as it first finished`,
		);
	}
	options.log?.(`${task.id} arm ${arm.id} (${describeArm(arm)}) had one more try: ${endingWords(output)}`);
	const diff = await attemptDiff(copy, attempt.baseCommit).catch(() => attempt.diff);
	return {
		...attempt,
		worktree: copy,
		diff,
		steps,
		costUsd: finiteUsd(attempt.costUsd) + finiteUsd(output.costUsd),
		durationMs: attempt.durationMs + Math.max(0, now() - startedAt),
		ending: output.ending,
		...(output.error ? { error: output.error } : {}),
	};
}

/** Where an attempt's repair try works: a copy beside its worktree, `<worktree>-repair`. */
export function repairWorktreeDir(worktree: string): string {
	return `${worktree.replace(/\/+$/u, "")}-repair`;
}

/** What a Relay session that goes on in the copy is told first. */
function copiedText(copy: string, first: string): string {
	return `Your work so far has been copied to ${copy}, and this try works there: change files only in ${copy}, not in ${first}, where you worked before.`;
}

function finiteUsd(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** `<dir>/<task>/<arm>`, with only safe characters in the names. */
export function armWorktreeDir(dir: string, taskId: string, armId: string): string {
	return join(armTaskDir(dir, taskId), safeName(armId));
}

/** `<dir>/<task>`: where a task's arms work. */
export function armTaskDir(dir: string, taskId: string): string {
	return join(dir, safeName(taskId));
}

function safeName(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]/gu, "_") || "_";
}

/** "Relay, default model, in E2B". */
export function describeArm(arm: ArmSpec): string {
	const parts = [HARNESS_NAMES[arm.harness], arm.model === "default" ? "its own model" : arm.model];
	if (arm.strategy !== "direct") parts.push(arm.strategy);
	if (arm.where === "e2b") parts.push("in E2B");
	return parts.join(", ");
}

function endingWords(output: ArmRunOutput): string {
	const cost = `$${output.costUsd.toFixed(2)}`;
	switch (output.ending) {
		case "finished":
			return `finished, ${cost}`;
		case "stopped-at-budget":
			return `stopped at its budget, ${cost}`;
		case "timed-out":
			return `was stopped with the task, ${cost}`;
		default:
			return `failed: ${output.error ?? "it gave no reason"}`;
	}
}

/** What an arm is told to do first, by its strategy. */
export function strategyText(strategy: ArmStrategy): string {
	switch (strategy) {
		case "reproduce-first":
			return "First write a test that shows the problem, and run it to see it fail. Then make the change, and run it again to see it pass.";
		case "plan-first":
			return "First write down your plan in a few short lines: what you will change and how you will check it. Then carry it out.";
		default:
			return "";
	}
}

/**
 * What a Claude Code or Codex arm is asked. It always begins with words, so no request is ever read as a command-line
 * option. Relay's own arm is asked the way the queue asks its worker (`buildAttemptPrompt`), with the strategy added.
 * With `sendBack` it is the follow-up of the verifier's one repair try (D-103): the arm's work is already in the copy
 * it is given (a copy of its first one, D-99's amendment), and it is told what failed instead of how to begin.
 */
export function armPrompt(
	task: MetaTask,
	profile: TaskProfile,
	arm: ArmSpec,
	folder: string,
	sendBack?: string,
): string {
	const checks = profile.runnable.checks;
	const lines = [
		"Here is a task for this repository.",
		"",
		task.request.trim(),
		"",
		`You are working unattended, in a copy of the repository at ${folder}. Work only there. No one will answer questions: make reasonable assumptions and check them.`,
	];
	const strategy = strategyText(arm.strategy);
	if (sendBack) {
		lines.push(
			"",
			"You have already worked on this task, and your change is in this copy's working tree. Carry on from it.",
			"",
			sendBack.trim(),
		);
	} else if (strategy) lines.push("", strategy);
	if (checks.length > 0) {
		lines.push(
			"",
			`The project's own checks must pass when you are done: ${checks.map((check) => `\`${check}\``).join(", ")}. Run them yourself before you stop. Do not weaken, skip or delete tests or checks to make them pass.`,
		);
	} else {
		lines.push("", "Run the project's tests yourself before you stop, if it has any.");
	}
	lines.push(
		"",
		"If something outside the repository blocks you, such as a missing credential or a service you cannot reach, write a short BLOCKED.md at the root of the repository saying exactly what, and stop.",
		"Leave your changes in the working tree; you need not commit them.",
	);
	return lines.join("\n");
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
