/**
 * A NEW PROJECT'S FIRST STEP (D-84): the switch, and where a plan gets its set-up task.
 *
 * The queue checks every task with the project's own commands, and a brand-new project has none, so its plan could not
 * start. With the switch on, a plan for a project with nothing in it starts with Relay's own set-up task ("Set up the
 * project so I can test every change"), and every task of the plan builds on it. The task and its check are the
 * supervisor's (`@relay/supervisor`'s set-up-task.ts); this file decides when a plan gets one.
 *
 * `RELAY_FRESH_SETUP=1` turns it on and `=0` off. Unset, it follows the Relay window's switch (D-82), whose first run is
 * where a person with an idea and no code arrives, and which is off by default: so nothing changes for anyone until the
 * founders turn one of them on.
 */

import {
	gateCommands,
	isEmptyProject,
	loadBlueprintWithWarnings,
	type QueueFile,
	SET_UP_BRIEF,
	SET_UP_DONE_CRITERIA,
	SET_UP_PROFILE,
	SET_UP_TITLE,
	type SetUpOptions,
	setUpTaskOf,
} from "@relay/supervisor";
import { windowEnabled } from "../window/switch.js";

export const FRESH_SETUP_ENV = "RELAY_FRESH_SETUP";

/** Whether a new project's plan starts with Relay's set-up task: RELAY_FRESH_SETUP, else the window's switch. */
export function freshSetupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[FRESH_SETUP_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return windowEnabled(env);
}

/**
 * Whether the project has nothing to check yet: its base branch tracks nothing to build or test, and its blueprint, if
 * it has one, names no test, lint or build command. Such a project's plan starts with the set-up task.
 */
export async function isFreshProject(repo: string, baseBranch: string): Promise<boolean> {
	const blueprint = (await loadBlueprintWithWarnings(repo).catch(() => undefined))?.blueprint;
	if (blueprint && gateCommands(blueprint).length > 0) return false;
	return isEmptyProject(repo, baseBranch);
}

/**
 * Where a plan's tasks start on a new project (D-84):
 * - `create`: the plan begins with a new set-up task, and its tasks build on it;
 * - `builds`: the queue has a set-up task already, not taken off it, so the plan's tasks build on that one instead of
 *   adding a second;
 * - undefined: the switch is off, or the project has something in it, and the plan is made as it always was.
 */
export type PlanSetUp = { kind: "create" } | { kind: "builds"; taskId: string };

export async function planSetUp(input: {
	repo: string;
	queue: QueueFile;
	env?: NodeJS.ProcessEnv;
}): Promise<PlanSetUp | undefined> {
	if (!freshSetupEnabled(input.env)) return undefined;
	const existing = setUpTaskOf(input.queue);
	if (existing) return { kind: "builds", taskId: existing.id };
	return (await isFreshProject(input.repo, input.queue.baseBranch)) ? { kind: "create" } : undefined;
}

/** What the run is told about set-up tasks (D-84): undefined while the switch is off, as every run before it. */
export async function runSetUp(input: {
	repo: string;
	baseBranch: string;
	/** The gates verified on this machine for this run. */
	gates: readonly string[];
	env?: NodeJS.ProcessEnv;
}): Promise<SetUpOptions | undefined> {
	if (!freshSetupEnabled(input.env)) return undefined;
	return { fresh: input.gates.length === 0 && (await isFreshProject(input.repo, input.baseBranch)) };
}

/** The set-up task as the queue adds it: Relay's own words, first in the plan. */
export const SET_UP_TASK = {
	title: SET_UP_TITLE,
	brief: SET_UP_BRIEF,
	doneCriteria: [...SET_UP_DONE_CRITERIA],
	profile: { ...SET_UP_PROFILE },
	suggestedTier: "strong" as const,
	setsUp: true,
};

/** What the planner is told about a plan that starts with the set-up task, so it does not plan one of its own. */
export const SET_UP_PLAN_NOTE =
	"This project has no code yet. Before the tasks you plan, Relay runs one task of its own that sets the project up: it chooses a simple stack for the request, creates the project's files with a first small working piece, and adds a test command with a test that passes. Every task you plan starts from that, so plan the rest of the work on top of it, and do not plan a task that sets the project up, chooses its stack or adds its test command.";
