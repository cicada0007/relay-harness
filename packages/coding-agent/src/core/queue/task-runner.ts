/**
 * Runs one `relay queue` task attempt as a headless autonomous session.
 *
 * It lives here rather than in packages/supervisor so the engine depends on nothing of the agent's, and the one
 * `relay` binary carries both (D-03). The task is the session's goal (D-23), the blueprint's gates are its autonomous
 * gates, and its turn budget binds first: the session is stopped when the turns are used up (D-08).
 *
 * How an attempt ends (D-33): while the goal is active the session keeps working toward it, and its autonomous gates
 * are checked once the model marks the goal complete. So an attempt ends when the goal is complete and the gates pass,
 * when a model call fails, or when the turn budget is used up. The supervisor verifies all but the failed call.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@relay/ai";
import {
	BLOCKED_NOTE,
	type RunRequest,
	type RunResult,
	type Task,
	type TaskEvent,
	type TaskRunner,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../../config.js";
import { InProcessAgentConnection } from "../../modes/agent-connection/index.js";
import { MAX_THREAD_GOAL_OBJECTIVE_CHARS } from "../goals.js";
import type { ModelRegistry } from "../model-registry.js";
import { findInitialModel } from "../model-resolver.js";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../sdk.js";
import { SessionManager } from "../session-manager.js";

/** Custom entry type for queue state changes recorded in a task's session. */
export const QUEUE_EVENT_CUSTOM_TYPE = "relay.queue";

export interface QueueAgentLimits {
	/** Non-cached tokens per attempt. Far above what a turn budget uses, so turns bind first. */
	maxTokens: number;
	/** Wall clock per attempt. */
	timeoutMs: number;
	/** In-session gate reruns before the attempt hands back to the supervisor. */
	gateRetries: number;
	gateTimeoutMs: number;
}

export const DEFAULT_QUEUE_LIMITS: QueueAgentLimits = {
	maxTokens: 50_000_000,
	timeoutMs: 12 * 60 * 60 * 1000,
	gateRetries: 3,
	gateTimeoutMs: 20 * 60 * 1000,
};

export interface QueueTaskRunnerOptions {
	agentDir?: string;
	/** Where task sessions are written. Each task keeps one session across its attempts. */
	sessionDir: string;
	/** `provider/model-id`. Defaults to the model a new relay session would pick. */
	model?: string;
	limits?: Partial<QueueAgentLimits>;
	log?: (line: string) => void;
}

/**
 * What one attempt spent on models. The total is summed when it is read, because a subagent's usage is added to the
 * message that launched it after that message has ended.
 */
export class AttemptSpend {
	private readonly messages = new Set<AssistantMessage>();

	add(message: AssistantMessage): void {
		this.messages.add(message);
	}

	get costUsd(): number {
		let total = 0;
		for (const message of this.messages) {
			const cost = message.usage.cost.total;
			if (Number.isFinite(cost)) {
				total += cost;
			}
		}
		return total;
	}
}

export class QueueTaskRunner implements TaskRunner {
	private readonly agentDir: string;
	private readonly limits: QueueAgentLimits;
	/** Session managers of attempts in progress, so a queue event lands in the live session instead of racing it. */
	private readonly live = new Map<string, SessionManager>();

	constructor(private readonly options: QueueTaskRunnerOptions) {
		this.agentDir = options.agentDir ?? getAgentDir();
		this.limits = { ...DEFAULT_QUEUE_LIMITS, ...options.limits };
	}

	/** Fails fast on a bad model or missing credentials, before any task is claimed. Returns `provider/model-id`. */
	async preflight(cwd: string): Promise<string> {
		const services = await createAgentSessionServices({ cwd, agentDir: this.agentDir });
		const model = this.options.model
			? resolveModel(services.modelRegistry, this.options.model)
			: (
					await findInitialModel({
						scopedModels: [],
						isContinuing: false,
						defaultProvider: services.settingsManager.getDefaultProvider(),
						defaultModelId: services.settingsManager.getDefaultModel(),
						defaultThinkingLevel: services.settingsManager.getDefaultThinkingLevel(),
						modelRegistry: services.modelRegistry,
					})
				).model;
		if (!model || !services.modelRegistry.hasConfiguredAuth(model)) {
			const which = this.options.model ? ` for ${this.options.model}` : "";
			throw new Error(`No model with credentials${which}. Start ${APP_NAME} and connect one with /login.`);
		}
		return `${model.provider}/${model.id}`;
	}

	async run(request: RunRequest): Promise<RunResult> {
		const { task, cwd, gates, signal } = request;
		const resuming = task.sessionFile !== undefined && existsSync(task.sessionFile);
		const sessionManager =
			resuming && task.sessionFile
				? SessionManager.open(task.sessionFile, this.options.sessionDir, cwd)
				: SessionManager.create(cwd, this.options.sessionDir);
		const limits = this.limits;
		const turnBudget = task.budgets.turns;
		const modelSpec = this.options.model;

		const createRuntime: CreateAgentSessionRuntimeFactory = async (factoryOptions) => {
			const services = await createAgentSessionServices({ cwd: factoryOptions.cwd, agentDir: this.agentDir });
			const created = await createAgentSessionFromServices({
				services,
				sessionManager: factoryOptions.sessionManager,
				sessionStartEvent: factoryOptions.sessionStartEvent,
				model: modelSpec ? resolveModel(services.modelRegistry, modelSpec) : undefined,
				// Seeds only a new session; a resumed one keeps the goal it already has.
				initialGoal: { objective: goalObjective(task) },
				autonomous: {
					enabled: true,
					maxTurns: turnBudget,
					maxTokens: limits.maxTokens,
					// Every continuation is at least one turn, so this can never bind before the turn budget.
					maxContinuations: turnBudget,
					timeoutMs: limits.timeoutMs,
					gates: { commands: gates, maxRetries: limits.gateRetries, timeoutMs: limits.gateTimeoutMs },
				},
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};

		const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir: this.agentDir, sessionManager });
		const connection = new InProcessAgentConnection(runtime);
		const spend = new AttemptSpend();
		let turns = 0;
		let outOfTurns = false;
		let overBudget = false;
		const blockedNote = join(cwd, BLOCKED_NOTE);
		const blockedAtStart = existsSync(blockedNote);
		let blocked = false;
		const abort = () => {
			void runtime.session.abort();
		};
		const unsubscribe = runtime.session.subscribe((event) => {
			if (event.type === "turn_end") {
				turns++;
				// D-38: a BLOCKED.md written this turn ends the attempt now, not when its turns run out.
				if (!blocked && !blockedAtStart && existsSync(blockedNote)) {
					blocked = true;
					abort();
					return;
				}
				if (!outOfTurns && turns >= turnBudget) {
					outOfTurns = true;
					abort();
				}
				return;
			}
			if (event.type !== "message_end" || event.message.role !== "assistant") {
				return;
			}
			spend.add(event.message as AssistantMessage);
			const usdBudget = task.budgets.usd;
			if (usdBudget !== undefined && !overBudget && spend.costUsd >= usdBudget) {
				overBudget = true;
				abort();
			}
		});
		signal.addEventListener("abort", abort, { once: true });
		this.live.set(task.id, runtime.session.sessionManager);
		try {
			const sessionFile = runtime.session.sessionFile;
			this.options.log?.(`${task.id} session ${sessionFile ?? "(in memory)"}`);
			if (sessionFile) {
				await request.onSessionFile?.(sessionFile);
			}
			await connection.bindHeadlessExtensions();
			signal.throwIfAborted();
			try {
				await connection.promptAndWait(buildAttemptPrompt(request, resuming));
				await connection.waitForHeadlessCompletion();
			} catch (error) {
				if (!overBudget && !outOfTurns && !blocked) {
					throw error;
				}
			}
			signal.throwIfAborted();
			if (overBudget) {
				return {
					...(sessionFile ? { sessionFile } : {}),
					turns,
					error: `it spent ${formatUsd(spend.costUsd)}, reaching its limit of ${formatUsd(task.budgets.usd ?? 0)} per attempt`,
				};
			}
			if (blocked) {
				return { ...(sessionFile ? { sessionFile } : {}), turns, blocked: true };
			}
			if (outOfTurns) {
				return { ...(sessionFile ? { sessionFile } : {}), turns, stoppedAtTurnBudget: true };
			}
			const messages = await connection.getMessages();
			for (let index = messages.length - 1; index >= 0; index--) {
				const message = messages[index];
				if (message?.role !== "assistant") {
					continue;
				}
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					return {
						...(sessionFile ? { sessionFile } : {}),
						turns,
						error: message.errorMessage ?? `the agent stopped with ${message.stopReason}`,
					};
				}
				break;
			}
			return { ...(sessionFile ? { sessionFile } : {}), turns };
		} finally {
			this.live.delete(task.id);
			unsubscribe();
			signal.removeEventListener("abort", abort);
			request.onCost?.(spend.costUsd);
			await connection.dispose();
		}
	}

	/** Records a queue state change in the task's session as a `relay.queue` entry, when the task has a session. */
	recordTaskEvent(task: Task, event: TaskEvent): void {
		const live = this.live.get(task.id);
		if (live) {
			live.appendCustomEntry(QUEUE_EVENT_CUSTOM_TYPE, event);
			return;
		}
		if (task.sessionFile && existsSync(task.sessionFile)) {
			SessionManager.open(task.sessionFile, this.options.sessionDir).appendCustomEntry(
				QUEUE_EVENT_CUSTOM_TYPE,
				event,
			);
		}
	}
}

export function resolveModel(registry: ModelRegistry, spec: string): Model<Api> {
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) {
		throw new Error(`Model must be written as provider/model-id, got "${spec}".`);
	}
	const model = registry.find(spec.slice(0, slash), spec.slice(slash + 1));
	if (!model) {
		throw new Error(`Unknown model ${spec}.`);
	}
	return model;
}

/** The goal a task's session works toward: its brief, cut to what a goal holds. */
export function goalObjective(task: Task): string {
	return task.brief.length > MAX_THREAD_GOAL_OBJECTIVE_CHARS
		? `${task.brief.slice(0, MAX_THREAD_GOAL_OBJECTIVE_CHARS - 3)}...`
		: task.brief;
}

export function buildAttemptPrompt(request: RunRequest, resuming: boolean): string {
	const { task, cwd, attempt, gates, retry } = request;
	const gateList = gates.map((gate) => `- \`${gate}\``).join("\n");
	const acceptance = `When you stop, the supervisor commits the worktree and accepts the task only when every one of these commands exits 0 in a clean checkout of that commit:\n${gateList}\nFiles git ignores are not in that checkout, so the commands must not depend on them.`;
	const rules =
		"Run the gates yourself before you stop. Do not weaken, skip, or delete tests or gates to make them pass.";

	// The narrower brief of a second attempt (D-11): the failing command, what has changed, and to change only what it needs.
	const narrower = retry
		? [
				`The supervisor did not accept attempt ${attempt - 1}:`,
				"<failure>",
				retry.failure,
				"</failure>",
				"",
				`Change only what ${retry.failingCommand ? `\`${retry.failingCommand}\`` : "the failing check"} needs to pass.${
					retry.changedFiles.length > 0
						? ` Files this task has changed so far:\n${retry.changedFiles.map((file) => `- ${file}`).join("\n")}`
						: ""
				}`,
			].join("\n")
		: "";

	if (resuming) {
		return [`Attempt ${attempt} of ${task.maxAttempts} for this task.`, narrower, acceptance, rules]
			.filter(Boolean)
			.join("\n\n");
	}

	return [
		"You are running unattended as one task in a work queue. No human will answer questions; make reasonable assumptions and verify them.",
		`<task>\n${task.brief}\n</task>`,
		`Work only in ${cwd}. It is an isolated git worktree on branch ${task.branch}. Do not push; the supervisor commits your work and publishes it once verification passes.`,
		narrower,
		acceptance,
		`${rules} If something outside the worktree blocks you, write a short BLOCKED.md at the root of the worktree explaining exactly what and why, and stop: the task is then parked with your note instead of being retried.`,
	]
		.filter(Boolean)
		.join("\n\n");
}

function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}
