/**
 * A RELAY ARM (D-98): Relay's own worker session on the task, the way the queue runs a task's session without the
 * meta-harness (`QueueTaskRunner`), in the arm's worktree instead of the task's. Each arm gets a runner of its own, so
 * a person's steer, budget change, pause or cancel for the task reaches every Relay arm of it. An arm in E2B works in
 * its own sandbox exactly as a queue attempt does (D-89): its session and its model calls stay on this machine, its
 * tools run there, and its work comes back to its worktree.
 *
 * The arm's copy of the task starts a session of its own, with the arm's budget as its spend limit and its strategy
 * added to the brief. Its steps are read from that session's file: each tool call and what came back.
 *
 * The verifier's one repair try (D-99, D-103) is a follow-up: the arm's session goes on in its own worktree, as the
 * queue's next try of a task goes on, told what failed (the queue's retry brief carries the verifier's send-back), with
 * the repair's budget as its spend limit.
 *
 * Amended 25 Oct 2026: its strategy's words are relay.arch's (`strategy.ts`); a person's cancel or pause ends it
 * `cancelled` or `paused`, for the router's record; its E2B sandbox's cost is counted in its cost; and an arm an
 * earlier run finished goes on with the session it left (`restore`).
 *
 * Amended in round 3 on 25 Oct 2026: the runner it is given is told the repository's runnable snapshot (D-100) from the
 * arm's profile, so an arm in E2B starts its sandbox from it when it is current (`Runnable.snapshotId`).
 *
 * Amended 29 Oct 2026: its output says the model its session actually ran on (`provider/id`, from the session's
 * replies), not the arm's "default", and the turns the run took, for the router's record and the task's report.
 *
 * Amended 30 Oct 2026 (D-109): its brief lists the lessons the repository's person accepted (`MetaTask.lessons`).
 *
 * Amended 30 Oct 2026 (E8): its brief says the port that is its own, when it has a block (`ports.ts`). Its tools run in
 * Relay's own worker, so its environment is Relay's and its writes are not held to its copy: the clean environment and
 * the sandbox are Claude Code's and Codex's (`sandbox.ts`).
 */

import { readFile } from "node:fs/promises";
import type { RetryBrief, RunRequest, RunResult, Task, TaskRunner } from "@relay/supervisor";
import { lessonsWords } from "../lessons/arms.js";
import type { ArmSpec, Runnable } from "../types.js";
import type { ArmPorts } from "./ports.js";
import type { SavedArm } from "./resume.js";
import type { ArmDriver, ArmRunInput, ArmRunOutput, ArmSandboxUse } from "./run-arms.js";
import { portWords } from "./sandbox.js";
import { modelFromRelaySession, stepsFromRelaySession } from "./steps.js";
import { strategyText } from "./strategy.js";
import { attemptPaths } from "./worktrees.js";

export interface RelayArmOptions {
	/** The queue's request for this attempt: every Relay arm works it as its own, in its own worktree. */
	request: RunRequest;
	/**
	 * A worker runner for one arm: on this machine, or in E2B when the arm asks for it and the run has E2B, from the
	 * repository's runnable snapshot when `runnable` names a current one (round 3). Undefined when the arm cannot run
	 * where it asks.
	 */
	runnerFor: (arm: ArmSpec, runnable?: Runnable) => TaskRunner | undefined;
	/** Added 30 Oct 2026 (the audit's fixes). The queue's default model (`provider/id`): what a "default" arm runs on. */
	defaultModel?: string;
}

export class RelayArmDriver implements ArmDriver {
	/** Each arm's own result, by arm id: what the queue acts on, a person's cancel or a provider's limit among it. */
	readonly results = new Map<string, RunResult>();
	/** Relay's worker reads a person's messages and budget changes from the queue's control channel itself. */
	readonly readsControl = true;

	constructor(private readonly options: RelayArmOptions) {}

	/** An arm an earlier run finished: its session, for its repair try and the task's own record. */
	restore(arm: ArmSpec, saved: SavedArm): void {
		this.results.set(arm.id, saved.sessionFile ? { sessionFile: saved.sessionFile } : {});
	}

	async run(input: ArmRunInput): Promise<ArmRunOutput> {
		return this.work(input);
	}

	/**
	 * The model the arm's session will run on, before it starts: its own, else the task's routed one, else the queue's
	 * default, as the queue's runner picks it. Undefined when none is known.
	 */
	modelFor(arm: ArmSpec): string | undefined {
		if (arm.model !== "default") return arm.model;
		// D-117: on Relay models, auto's pick for the task (`router/route.ts`).
		if (arm.auto?.model) return arm.auto.model;
		return this.options.request.task.route?.model ?? this.options.defaultModel;
	}

	/**
	 * One more round for an arm that already worked (D-103): its session, when it left one, goes on in its worktree, as
	 * the queue's next try of a task does, with `sendBack` as what the try before it was not accepted for.
	 */
	async followUp(input: ArmRunInput, sendBack: string): Promise<ArmRunOutput> {
		const changedFiles = await attemptPaths(input.worktree, input.task.baseCommit).catch(() => []);
		const sessionFile = this.results.get(input.arm.id)?.sessionFile;
		return this.work(input, { retry: { failure: sendBack, changedFiles }, ...(sessionFile ? { sessionFile } : {}) });
	}

	private async work(
		input: ArmRunInput,
		followUp?: { retry: RetryBrief; sessionFile?: string },
	): Promise<ArmRunOutput> {
		const { arm, signal, worktree } = input;
		const runner = this.options.runnerFor(arm, input.profile.runnable);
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
		const task = armTask(request.task, arm, input.ports, input.questionContract, input.task.lessons);
		// A follow-up is the next try of the arm's own copy of the task: a try of its own, so nothing the first round
		// used counts against the repair's budget, and its session is told what was not accepted.
		const attempt = followUp ? request.attempt + 1 : request.attempt;
		if (followUp) {
			task.maxAttempts = Math.max(task.maxAttempts, attempt);
			if (followUp.sessionFile) task.sessionFile = followUp.sessionFile;
		}
		const retry = followUp?.retry ?? request.retry;
		let sandbox: ArmSandboxUse | undefined;
		const result = await runner.run({
			task,
			cwd: worktree,
			attempt,
			gates: request.gates,
			...(request.base ? { base: request.base } : {}),
			...(request.planRequest ? { planRequest: request.planRequest } : {}),
			...(request.passedOver ? { passedOver: request.passedOver } : {}),
			...(request.plannedWith ? { plannedWith: request.plannedWith } : {}),
			...(retry ? { retry } : {}),
			// D-118: the arm works a share of the task's budget; the gateway and the stop speak of the whole task's.
			...(request.task.budgets.usd !== undefined ? { taskBudgetUsd: request.task.budgets.usd } : {}),
			signal,
			onCost: (usd) => {
				costUsd = usd;
			},
			onEvent: (event) => {
				// E1: Relay's worker says what it did itself; each event shows it is working.
				input.report?.alive();
				// D-98's amendment: the arm's E2B sandbox is in its cost, so in the attempt's spend, not beside it.
				if (event.type === "attempt.sandbox") {
					sandbox = {
						id: typeof event.sandboxId === "string" ? event.sandboxId : "",
						seconds: (sandbox?.seconds ?? 0) + (typeof event.seconds === "number" ? event.seconds : 0),
						usd: (sandbox?.usd ?? 0) + (typeof event.usd === "number" && event.usd > 0 ? event.usd : 0),
						reported: true,
					};
					request.onEvent?.({ ...event, arm: arm.id, inSpend: true });
					return;
				}
				request.onEvent?.({ ...event, arm: arm.id });
			},
			...(request.onDeciderCost ? { onDeciderCost: request.onDeciderCost } : {}),
		});
		this.results.set(arm.id, result);
		const session = result.sessionFile ? await readFile(result.sessionFile, "utf8").catch(() => "") : "";
		const steps = stepsFromRelaySession(session);
		// Amended 29 Oct 2026: the model its session's replies came from, and the turns this run took.
		const model = modelFromRelaySession(session);
		return {
			steps,
			costUsd,
			...ending(result, signal),
			...(sandbox ? { sandbox } : {}),
			...(result.sessionFile ? { sessionFile: result.sessionFile } : {}),
			...(model ? { model } : {}),
			...(result.turns !== undefined ? { turns: result.turns } : {}),
		};
	}
}

/**
 * The arm's own copy of the queue task: a fresh session, the arm's budget and model, its strategy and its port; and,
 * amended 30 Oct 2026 (E7, D-108), how it asks the person (`QUESTION.md`), when the run has a question desk.
 * Amended 30 Oct 2026 (D-109): and the lessons the repository's person accepted.
 */
export function armTask(
	task: Task,
	arm: ArmSpec,
	ports?: ArmPorts,
	questions?: string,
	lessons?: readonly string[],
): Task {
	const copy = structuredClone(task);
	delete copy.sessionFile;
	if (Number.isFinite(arm.budgetUsd)) {
		copy.budgets = { ...copy.budgets, usd: Math.min(arm.budgetUsd, copy.budgets.usd ?? arm.budgetUsd) };
	}
	const strategy = strategyText(arm.strategy);
	if (strategy) copy.brief = `${copy.brief}\n\n${strategy}`;
	const port = portWords(ports);
	if (port) copy.brief = `${copy.brief}\n\n${port}`;
	if (questions) copy.brief = `${copy.brief}\n\n${questions}`;
	// D-109: the lessons the repository's person accepted, as every other arm is told them.
	const taught = lessonsWords(lessons);
	if (taught) copy.brief = `${copy.brief}\n\n${taught}`;
	if (arm.model !== "default" && copy.route) copy.route = { ...copy.route, model: arm.model };
	// D-117: a Relay arm on Relay models runs on auto's pick, which the task's route then names.
	else if (arm.model === "default" && arm.auto?.model && copy.route)
		copy.route = { ...copy.route, model: arm.auto.model };
	return copy;
}

function ending(result: RunResult, signal: AbortSignal): Pick<ArmRunOutput, "ending" | "error"> {
	if (result.cancelled !== undefined) {
		return {
			ending: "cancelled",
			error: `a person cancelled the task${result.cancelled ? `: ${result.cancelled}` : ""}`,
		};
	}
	if (result.paused !== undefined) {
		return { ending: "paused", error: `a person paused the task${result.paused ? `: ${result.paused}` : ""}` };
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
