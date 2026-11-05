/**
 * AUTO MODEL (6 Nov 2026, founder: "It should basically select the best models possible according to the task"). The
 * router picks, for each agent it starts, the model and how hard it thinks from the task's difficulty, which Understand
 * wrote before any agent started:
 *
 *     difficulty   claude    codex
 *     easy         sonnet    its own model, medium effort
 *     medium       opus      its own model, high effort
 *     hard         opus      its own model, high effort
 *
 * Claude Code takes `--model opus` / `--model sonnet` and runs the newest of each on the person's plan or key. Codex keeps
 * the model its own config names (a plan only offers some), and thinks harder on harder tasks
 * (`-c model_reasoning_effort=…`). A model the person set with /model always wins (`armModel`); Relay's own agent and a
 * declared CLI run as before.
 */

import type { AutoModel, HarnessId, TaskDifficulty } from "../types.js";

const CLAUDE: Record<TaskDifficulty, AutoModel> = {
	easy: { model: "sonnet" },
	medium: { model: "opus" },
	hard: { model: "opus" },
};

const CODEX: Record<TaskDifficulty, AutoModel> = {
	easy: { effort: "medium" },
	medium: { effort: "high" },
	hard: { effort: "high" },
};

/** The router's pick for one agent on a task this hard; undefined for an agent it does not pick for. */
export function autoModelFor(harness: HarnessId, difficulty: TaskDifficulty): AutoModel | undefined {
	if (harness === "claude-code") return { ...CLAUDE[difficulty] };
	if (harness === "codex") return { ...CODEX[difficulty] };
	return undefined;
}

/** "claude on opus", "codex at high effort": what a pick means, for the route's reason. */
export function autoModelWords(name: string, pick: AutoModel): string {
	if (pick.model && pick.effort) return `${name} on ${pick.model} at ${pick.effort} effort`;
	if (pick.model) return `${name} on ${pick.model}`;
	if (pick.effort) return `${name} at ${pick.effort} effort`;
	return name;
}
