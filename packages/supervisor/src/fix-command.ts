/**
 * A FAILING SETUP COMMAND, AND WHEN IT BECOMES A GATE (REPO-06, REPO-12; D-64, LOGIN_PLAN §8 "tests fail").
 *
 * A test or lint command that fails when setup tries it is kept out of the gates (D-09), and what it found becomes the
 * first-task suggestion "Fix the failing tests in <command>" (REPO-11). A task added from that suggestion carries the
 * command (`Task.fixes`).
 *
 * ── THE RULE ──
 *
 * A command is a gate for the task chosen to fix it, and for the tasks that start from a base where it passes.
 * 1. The task chosen to fix it is verified only when the gates and the command pass on its commit, in the clean
 *    checkout the gates run in (REPO-12). The command is a gate for that one task, whether or not it is one for the
 *    others. So a repository whose only test command failed at setup, which has no gate at all, can still run the task
 *    that repairs it, and only that task.
 * 2. Once that task is verified, the command has passed on its branch. The pass is kept in setup.json as a pass on the
 *    task's branch, never on the base, and the command is still no gate for the other tasks: they start from the base,
 *    where it still fails. The run log and the task's report say "`npm test` passes on relay/<task>; it becomes a gate
 *    once that branch is merged".
 * 3. Before any task, the pre-task check of each later run tries the command on the base, whenever the base has moved
 *    past the last commit it failed on. The first time it passes there, which it will once the branch is merged, it is
 *    a gate for every task, and setup writes it into the blueprint like any command that passes.
 */

import { commandToFix } from "./store.js";
import type { QueueCommands } from "./supervisor.js";
import type { Task } from "./types.js";

/**
 * The commands a task is verified by: the gates verified on this machine and, for a task chosen to fix a failing setup
 * command, that command after them. A command that is already a gate is not run twice.
 */
export function taskCommands(commands: QueueCommands, task: Pick<Task, "fixes" | "workflow">): QueueCommands {
	const withFix = fixCommands(commands, task);
	// D-97: a saved workflow can add checks to its tasks, never take one away.
	const added = workflowChecks(task).filter((command) => !withFix.gates.includes(command));
	return added.length === 0 ? withFix : { ...withFix, gates: [...withFix.gates, ...added] };
}

function fixCommands(commands: QueueCommands, task: Pick<Task, "fixes">): QueueCommands {
	const fix = commandToFix(task.fixes);
	if (!fix || commands.gates.includes(fix.command)) {
		return commands;
	}
	return {
		...commands,
		gates: [...commands.gates, fix.command],
		// The report reads JUnit counts for the test gates only, and this one is a test command's.
		...(fix.field === "test" ? { tests: [...(commands.tests ?? []), fix.command] } : {}),
	};
}

/** The commands a task's saved workflow adds to its checks (D-97). A queue file may be edited by hand, so only text counts. */
export function workflowChecks(task: Pick<Task, "workflow">): string[] {
	const checks = task.workflow?.checks;
	return Array.isArray(checks)
		? [
				...new Set(
					checks.filter((command): command is string => typeof command === "string" && command.trim() !== ""),
				),
			]
		: [];
}

/** Whether a task brings a gate of its own (REPO-12): it was chosen to fix a failing setup command. */
export function hasOwnGate(task: Pick<Task, "fixes">): boolean {
	return commandToFix(task.fixes) !== undefined;
}
