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
 *
 * A run that stops mid-attempt, from a crash or a signal, leaves the attempt to resume (D-40). Each turn writes a
 * checkpoint beside the session. The next run reopens the session and gives any tool call still running when the run
 * stopped an "outcome unknown" result. The turns, spend and time in the checkpoint count against the attempt's budgets.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@relay/ai";
import {
	BLOCKED_NOTE,
	type ResumedUsage,
	type RunRequest,
	type RunResult,
	type Task,
	type TaskEvent,
	type TaskRunner,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../../config.js";
import { InProcessAgentConnection } from "../../modes/agent-connection/index.js";
import type { ToolDefinition } from "../extensions/types.js";
import { MAX_THREAD_GOAL_OBJECTIVE_CHARS } from "../goals.js";
import { closeInFlightToolCalls } from "../in-flight-tools.js";
import type { ModelRegistry } from "../model-registry.js";
import { findInitialModel } from "../model-resolver.js";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../sdk.js";
import { SessionManager } from "../session-manager.js";
import {
	describeWorktreeDrift,
	readTurnCheckpoint,
	readWorktreeState,
	sessionFileBytes,
	type WorktreeState,
	writeTurnCheckpoint,
} from "../turn-checkpoint.js";

/** Custom entry type for queue state changes recorded in a task's session. */
export const QUEUE_EVENT_CUSTOM_TYPE = "relay.queue";

/** The least wall clock a resumed attempt gets, however much of its timeout the stopped run used. */
const MIN_RESUMED_TIMEOUT_MS = 60_000;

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
	/** Tools every task session gets beside the default ones. */
	customTools?: ToolDefinition[];
	log?: (line: string) => void;
}

/** What a resumed attempt is told about the run that stopped (D-40). */
export interface ResumeNote {
	/** Turns the attempt had used when the run stopped. */
	turns: number;
	/** Tool calls that were still running, now marked outcome unknown. */
	closedToolCalls: number;
	/** How the worktree changed after the last completed turn. */
	drift?: string;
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

		// D-40: an attempt a stopped run cut short goes on with what its checkpoint says it had used. A checkpoint of an
		// earlier attempt is ignored: each attempt has its own budgets.
		const saved = resuming && task.sessionFile ? readTurnCheckpoint(task.sessionFile) : undefined;
		const carried = saved?.attempt === request.attempt ? saved : undefined;
		const closedToolCalls = resuming ? closeInFlightToolCalls(sessionManager).length : 0;
		const startState = await readWorktreeState(cwd, signal);
		const usedTurns = carried?.turns ?? 0;
		const usedCostUsd = carried?.costUsd ?? 0;
		const usedMs = carried?.elapsedMs ?? 0;
		const resumed: ResumedUsage | undefined = carried ? { turns: usedTurns, costUsd: usedCostUsd } : undefined;
		const drift = carried ? describeWorktreeDrift(carried.worktree, startState) : undefined;
		const resume: ResumeNote | undefined =
			carried || closedToolCalls > 0
				? { turns: usedTurns, closedToolCalls, ...(drift ? { drift } : {}) }
				: undefined;
		const remainingTurns = turnBudget - usedTurns;
		if (remainingTurns <= 0) {
			// The turns ran out as the run stopped. What is left is to verify the work.
			return {
				...(task.sessionFile ? { sessionFile: task.sessionFile } : {}),
				turns: 0,
				stoppedAtTurnBudget: true,
				...(resumed ? { resumed } : {}),
			};
		}

		const createRuntime: CreateAgentSessionRuntimeFactory = async (factoryOptions) => {
			const services = await createAgentSessionServices({ cwd: factoryOptions.cwd, agentDir: this.agentDir });
			const created = await createAgentSessionFromServices({
				services,
				sessionManager: factoryOptions.sessionManager,
				sessionStartEvent: factoryOptions.sessionStartEvent,
				model: modelSpec ? resolveModel(services.modelRegistry, modelSpec) : undefined,
				...(this.options.customTools ? { customTools: this.options.customTools } : {}),
				// Seeds only a new session; a resumed one keeps the goal it already has.
				initialGoal: { objective: goalObjective(task) },
				autonomous: {
					enabled: true,
					maxTurns: remainingTurns,
					maxTokens: limits.maxTokens,
					// Every continuation is at least one turn, so this can never bind before the turn budget.
					maxContinuations: remainingTurns,
					timeoutMs: Math.max(MIN_RESUMED_TIMEOUT_MS, limits.timeoutMs - usedMs),
					gates: { commands: gates, maxRetries: limits.gateRetries, timeoutMs: limits.gateTimeoutMs },
				},
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};

		const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir: this.agentDir, sessionManager });
		const connection = new InProcessAgentConnection(runtime);
		const spend = new AttemptSpend();
		const startedAt = Date.now();
		let turns = usedTurns;
		let outOfTurns = false;
		let overBudget = false;
		const blockedNote = join(cwd, BLOCKED_NOTE);
		const blockedAtStart = existsSync(blockedNote);
		let blocked = false;
		let lastState: WorktreeState | undefined = startState;
		let checkpoints: Promise<void> = Promise.resolve();
		const abort = () => {
			void runtime.session.abort();
		};
		// D-18: after every turn, what the attempt has used and the state of its worktree, written beside the session.
		const recordTurn = (turn: number, toolCalls: number) => {
			const sessionFile = runtime.session.sessionFile;
			const costUsd = usedCostUsd + spend.costUsd;
			const elapsedMs = usedMs + (Date.now() - startedAt);
			checkpoints = checkpoints
				.then(async () => {
					const state = await readWorktreeState(cwd);
					if (sessionFile) {
						writeTurnCheckpoint(sessionFile, {
							version: 1,
							writtenAt: Date.now(),
							attempt: request.attempt,
							turns: turn,
							costUsd,
							elapsedMs,
							sessionBytes: sessionFileBytes(sessionFile),
							...(state ? { worktree: state } : {}),
						});
					}
					const changed = state && lastState ? !sameWorktree(state, lastState) : undefined;
					lastState = state ?? lastState;
					request.onProgress?.({ turn, costUsd, toolCalls, ...(changed === undefined ? {} : { changed }) });
				})
				.catch((error: unknown) => {
					this.options.log?.(
						`${task.id} could not save its checkpoint: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
		};
		const unsubscribe = runtime.session.subscribe((event) => {
			if (event.type === "turn_end") {
				turns++;
				recordTurn(turns, event.toolResults.length);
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
			if (usdBudget !== undefined && !overBudget && usedCostUsd + spend.costUsd >= usdBudget) {
				overBudget = true;
				abort();
			}
		});
		signal.addEventListener("abort", abort, { once: true });
		this.live.set(task.id, runtime.session.sessionManager);
		const sessionFile = runtime.session.sessionFile;
		const finish = (result: Pick<RunResult, "error" | "stoppedAtTurnBudget" | "blocked"> = {}): RunResult => ({
			...(sessionFile ? { sessionFile } : {}),
			turns: turns - usedTurns,
			...(resumed ? { resumed } : {}),
			...result,
		});
		try {
			this.options.log?.(
				`${task.id} session ${sessionFile ?? "(in memory)"}${resume ? `, resuming attempt ${request.attempt} after ${usedTurns} turns` : ""}`,
			);
			if (sessionFile) {
				await request.onSessionFile?.(sessionFile);
			}
			await connection.bindHeadlessExtensions();
			signal.throwIfAborted();
			try {
				await connection.promptAndWait(buildAttemptPrompt(request, resuming, resume));
				await connection.waitForHeadlessCompletion();
			} catch (error) {
				if (!overBudget && !outOfTurns && !blocked) {
					throw error;
				}
			}
			signal.throwIfAborted();
			if (overBudget) {
				return finish({
					error: `it spent ${formatUsd(usedCostUsd + spend.costUsd)}, reaching its limit of ${formatUsd(task.budgets.usd ?? 0)} per attempt`,
				});
			}
			if (blocked) {
				return finish({ blocked: true });
			}
			if (outOfTurns) {
				return finish({ stoppedAtTurnBudget: true });
			}
			const messages = await connection.getMessages();
			for (let index = messages.length - 1; index >= 0; index--) {
				const message = messages[index];
				if (message?.role !== "assistant") {
					continue;
				}
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					return finish({ error: message.errorMessage ?? `the agent stopped with ${message.stopReason}` });
				}
				break;
			}
			return finish();
		} finally {
			this.live.delete(task.id);
			unsubscribe();
			signal.removeEventListener("abort", abort);
			await checkpoints;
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

export function buildAttemptPrompt(request: RunRequest, resuming: boolean, resume?: ResumeNote): string {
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
		const opening = resume
			? describeResume(request, resume)
			: `Attempt ${attempt} of ${task.maxAttempts} for this task.`;
		return [opening, narrower, acceptance, rules].filter(Boolean).join("\n\n");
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

/** Tells a resumed session that the run before it stopped, and what that may have left behind (D-40). */
function describeResume({ task, attempt }: RunRequest, resume: ResumeNote): string {
	const lines = [
		`The run working this queue stopped part-way through attempt ${attempt} of ${task.maxAttempts}, after ${resume.turns} of its ${task.budgets.turns} turns. This session continues that attempt.`,
	];
	if (resume.closedToolCalls === 1) {
		lines.push(
			"One tool call was still running when it stopped, and its result says the outcome is unknown. Check whether it took effect before repeating it.",
		);
	} else if (resume.closedToolCalls > 1) {
		lines.push(
			`${resume.closedToolCalls} tool calls were still running when it stopped, and their results say the outcome is unknown. Check whether they took effect before repeating them.`,
		);
	}
	if (resume.drift) {
		lines.push(resume.drift);
	}
	lines.push(
		"Tools have started again, so the Python kernel may have lost variables from earlier cells. Look at the worktree before you change anything.",
	);
	return lines.join(" ");
}

function sameWorktree(left: WorktreeState, right: WorktreeState): boolean {
	return left.head === right.head && left.changes === right.changes;
}

function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}
