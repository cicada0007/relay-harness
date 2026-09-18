/**
 * A FAILING SETUP COMMAND, AND WHEN IT BECOMES A GATE (REPO-06; D-64, LOGIN_PLAN §8 "tests fail").
 *
 * A test or lint command that fails when setup tries it is kept out of the gates (D-09), and what it found becomes the
 * first-task suggestion "Fix the failing tests in <command>" (REPO-11). A task added from that suggestion carries the
 * command (`Task.fixes`).
 *
 * ── THE RULE ──
 *
 * A command is a gate for the tasks that start from a base where it passes, and for no others.
 * 1. When a task that fixes one is verified, the run tries the command once, in a clean checkout of the task's verified
 *    commit. A pass is kept in setup.json as a pass on the task's branch, never on the base, and the command stays out
 *    of the gates: every task still starts from the base, where it still fails. The run log and the task's report say
 *    "`npm test` passes on relay/<task>; it becomes a gate once that branch is merged", or that it still fails there.
 * 2. Before any task, the pre-task check of each later run tries the command on the base, whenever the base has moved
 *    past the last commit it failed on. The first time it passes there, which it will once the branch is merged, it is
 *    a gate, and setup writes it into the blueprint like any command that passes.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { runInOrder } from "./checks.js";
import { type CommandOptions, runCommand } from "./gates.js";
import { addDetachedWorktree, removeWorktree } from "./git.js";
import { runSetupStep, type SetupStep } from "./setup.js";
import type { QueueCommands } from "./supervisor.js";
import type { CommandToFix, GateField } from "./types.js";

/** How trying the command on a task's branch went. */
export interface FixTrial {
	/** The command's own result, when it ran. */
	step?: SetupStep<GateField>;
	/** Why it did not run: the clean checkout could not be prepared. */
	notTried?: string;
}

export interface FixTrialInput {
	repo: string;
	/** Where the throwaway checkout goes: beside the task's worktree. */
	worktreesDir: string;
	taskId: string;
	fix: CommandToFix;
	/** The task's verified commit. */
	head: string;
	/** The blueprint's verified commands: what prepares the checkout, and where commands run. */
	commands: QueueCommands;
	/** Per command. */
	timeoutMs: number;
	signal?: AbortSignal;
	env?: Record<string, string>;
}

/**
 * Tries the command once in a clean checkout of `head`, after the blueprint's own preparation, as setup tries a command
 * on the base (REPO-03): files git ignores are not there, so only what the task committed counts.
 */
export async function tryCommandToFix(input: FixTrialInput): Promise<FixTrial> {
	const { repo, commands, fix } = input;
	const dir = join(input.worktreesDir, `${input.taskId}.fix`);
	await discardWorktree(repo, dir);
	await addDetachedWorktree(repo, dir, input.head);
	try {
		const cwd = commands.workingDirectory ? join(dir, commands.workingDirectory) : dir;
		const options: CommandOptions = {
			timeoutMs: input.timeoutMs,
			...(input.signal ? { signal: input.signal } : {}),
			...(input.env ? { env: input.env } : {}),
		};
		for (const [stage, list] of [
			["initialize", commands.initialize],
			["maintenance", commands.maintenance],
		] as const) {
			const report = await runInOrder(list, (command) => runCommand(command, cwd, options));
			input.signal?.throwIfAborted();
			const failed = report.runs.at(-1);
			if (!report.passed && failed) {
				const how = failed.timedOut ? "timed out" : `exited ${failed.exitCode ?? "without a code"}`;
				return { notTried: `preparing the checkout failed: ${stage} \`${failed.command}\` ${how}` };
			}
		}
		const junitPath = commands.junit?.[fix.command];
		const { step } = await runSetupStep(fix.field, fix.command, cwd, {
			...options,
			...(junitPath ? { junitPath } : {}),
			root: dir,
		});
		input.signal?.throwIfAborted();
		return { step };
	} finally {
		await discardWorktree(repo, dir);
	}
}

async function discardWorktree(repo: string, dir: string): Promise<void> {
	await removeWorktree(repo, dir).catch(() => undefined);
	await rm(dir, { recursive: true, force: true });
}
