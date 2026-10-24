/**
 * A RELAY ARM (D-98): Relay's own worker session on the task, the way the queue runs a task's session without the
 * meta-harness (`QueueTaskRunner`), in the arm's worktree instead of the task's. Each arm gets a runner of its own, so
 * a person's steer, budget change, pause or cancel for the task reaches every Relay arm of it. An arm in E2B works in
 * its own sandbox exactly as a queue attempt does (D-89): its session and its model calls stay on this machine, its
 * tools run there, and its work comes back to its worktree.
 *
 * The arm's copy of the task starts a session of its own, with the arm's budget as its spend limit and its strategy
 * added to the brief. Its steps are read from that session's file: each tool call and what came back.
 */

import { readFile } from "node:fs/promises";
import type { RunRequest, RunResult, Task, TaskRunner } from "@relay/supervisor";
import type { ArmSpec } from "../types.js";
import type { ArmDriver, ArmRunInput, ArmRunOutput } from "./run-arms.js";
import { strategyText } from "./run-arms.js";
import { stepsFromRelaySession } from "./steps.js";

export interface RelayArmOptions {
	/** The queue's request for this attempt: every Relay arm works it as its own, in its own worktree. */
	request: RunRequest;
	/**
	 * A worker runner for one arm: on this machine, or in E2B when the arm asks for it and the run has E2B. Undefined
	 * when the arm cannot run where it asks.
	 */
	runnerFor: (arm: ArmSpec) => TaskRunner | undefined;
}

export class RelayArmDriver implements ArmDriver {
	/** Each arm's own result, by arm id: what the queue acts on, a person's cancel or a provider's limit among it. */
	readonly results = new Map<string, RunResult>();

	constructor(private readonly options: RelayArmOptions) {}

	async run(input: ArmRunInput): Promise<ArmRunOutput> {
		const { arm, signal, worktree } = input;
		const runner = this.options.runnerFor(arm);
		if (!runner) {
			return {
				steps: [],
				costUsd: 0,
				ending: "failed",
				error:
					arm.where === "e2b"
						? "Relay cannot work in E2B in this queue run: E2B is on for queue tasks only with RELAY_E2B_TASKS=1 and an E2B key in E2B_API_KEY"
						: "Relay's worker cannot run here",
			};
		}
		const request = this.options.request;
		let costUsd = 0;
		const result = await runner.run({
			task: armTask(request.task, arm),
			cwd: worktree,
			attempt: request.attempt,
			gates: request.gates,
			...(request.base ? { base: request.base } : {}),
			...(request.planRequest ? { planRequest: request.planRequest } : {}),
			...(request.passedOver ? { passedOver: request.passedOver } : {}),
			...(request.plannedWith ? { plannedWith: request.plannedWith } : {}),
			...(request.retry ? { retry: request.retry } : {}),
			signal,
			onCost: (usd) => {
				costUsd = usd;
			},
			onEvent: (event) => request.onEvent?.({ ...event, arm: arm.id }),
			...(request.onDeciderCost ? { onDeciderCost: request.onDeciderCost } : {}),
		});
		this.results.set(arm.id, result);
		const steps = result.sessionFile
			? stepsFromRelaySession(await readFile(result.sessionFile, "utf8").catch(() => ""))
			: [];
		return { steps, costUsd, ...ending(result, signal) };
	}
}

/** The arm's own copy of the queue task: a fresh session, the arm's budget and model, and its strategy. */
export function armTask(task: Task, arm: ArmSpec): Task {
	const copy = structuredClone(task);
	delete copy.sessionFile;
	if (Number.isFinite(arm.budgetUsd)) {
		copy.budgets = { ...copy.budgets, usd: Math.min(arm.budgetUsd, copy.budgets.usd ?? arm.budgetUsd) };
	}
	const strategy = strategyText(arm.strategy);
	if (strategy) copy.brief = `${copy.brief}\n\n${strategy}`;
	if (arm.model !== "default" && copy.route) copy.route = { ...copy.route, model: arm.model };
	return copy;
}

function ending(result: RunResult, signal: AbortSignal): Pick<ArmRunOutput, "ending" | "error"> {
	if (result.cancelled !== undefined) {
		return {
			ending: "failed",
			error: `a person cancelled the task${result.cancelled ? `: ${result.cancelled}` : ""}`,
		};
	}
	if (result.paused !== undefined) {
		return { ending: "failed", error: `a person paused the task${result.paused ? `: ${result.paused}` : ""}` };
	}
	if (result.providerLimit) {
		return { ending: "failed", error: `the model provider's usage limit: ${result.providerLimit.message}` };
	}
	if (result.budget === "time" || (result.error && signal.aborted)) {
		return { ending: "timed-out", error: result.error ?? "it ran out of time" };
	}
	// The queue's runner ends an attempt that spent its limit with an error; its work is still there to verify.
	if (result.budget === "spend" || result.budget === "turns" || result.stoppedAtTurnBudget) {
		return { ending: "stopped-at-budget" };
	}
	if (result.error) {
		return { ending: "failed", error: result.error };
	}
	if (result.stuck) {
		return { ending: "failed", error: `its session was stuck: ${result.stuck.detail}` };
	}
	return { ending: "finished" };
}
