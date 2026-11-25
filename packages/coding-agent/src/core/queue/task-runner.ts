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
 *
 * A session that shows a stuck signal is stopped at the end of that turn, and the task's model is asked whether the
 * task can still be finished (D-43). If not, the attempt ends stuck. If so, the attempt goes on once in a fresh session
 * from a handoff note, with its budgets carried; stuck again, it ends stuck.
 *
 * A person can steer a live attempt through the queue's control channel: a message is steered into the session, a new
 * budget takes effect at once, and a cancel stops the session at the end of its turn. Commands are read at the start of
 * each session and as each turn ends.
 *
 * A pause stops the session at the end of a turn too, but the attempt is not over: its session and checkpoint are kept,
 * and the next run resumes it where it stopped (D-40, DASH-10). A resume sent before that turn ends calls it off. Only a
 * pause now sends one; a queue that drains sends the attempt nothing, and it goes on to its end.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@relay/ai";
import {
	addTokens,
	BLOCKED_NOTE,
	type ConsultAnswer,
	type ConsultReason,
	type ControlCommand,
	ControlFollower,
	EXPECTED_CHANGED_LINES,
	isSetUpTask,
	MAX_DESIGN_CONSULTS,
	MAX_DONE_RETURNS,
	NO_TOKENS,
	type ProviderLimit,
	type ResumedUsage,
	type RunRequest,
	type RunResult,
	StuckDetector,
	type StuckFinding,
	type Task,
	type TaskEvent,
	type TaskRunner,
	type TaskStop,
	type TokenBuckets,
	tokenBucketsOf,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../../config.js";
import { InProcessAgentConnection } from "../../modes/agent-connection/index.js";
import { claudePlanOverheadUsage } from "../claude-plan/overhead.js";
import type { ToolDefinition } from "../extensions/types.js";
import { MAX_THREAD_GOAL_OBJECTIVE_CHARS } from "../goals.js";
import { closeInFlightToolCalls } from "../in-flight-tools.js";
import { relayToolEvents, StallWatch } from "../meta/arms/activity.js";
import type { ModelRegistry } from "../model-registry.js";
import { cachedPlan } from "../relay-account/plan.js";
import { gatewayRefusalOf, isRelayModelProvider } from "../relay-credits/gateway.js";
import { limitStopFor, outOfCreditsStop, relayTaskLimit } from "../relay-credits/task-limit.js";
import { relayModelsLimit } from "../relay-models/errors.js";
import { usdText } from "../sandbox/e2b-pricing.js";
import type { QueueTaskSandbox } from "../sandbox/task-sandbox.js";
import {
	type AgentSessionCreationOptions,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../sdk.js";
import { SessionManager } from "../session-manager.js";
import type { SessionUsage } from "../telemetry.js";
import {
	describeWorktreeDrift,
	readTurnCheckpoint,
	readWorktreeState,
	sessionFileBytes,
	type WorktreeState,
	writeTurnCheckpoint,
} from "../turn-checkpoint.js";
import {
	askDeciderTool,
	type DeciderAccess,
	describeTaskChanges,
	overExpectedSize,
	repeatedGateFailure,
	sendBackText,
	steeringText,
	stopsTask,
	TaskConsults,
	writeDeciderNote,
} from "./consults.js";
import { resolveDefaultModel, resolveModel } from "./models.js";
import {
	countsAsNotAnswering,
	MODELS_FAILING_STOP_MS,
	type ModelsTrouble,
	modelsDownStop,
	modelsTroubleOf,
} from "./models-trouble.js";
import { releaseTaskTimeoutMs } from "./release-ceilings.js";
import {
	checkRequest,
	describeTaskDiff,
	MAX_REQUEST_CHECKS,
	REQUEST_CHECK_DIFF_CHARS,
	requestSendBackText,
	type UnmetRequirement,
} from "./request-check.js";
import type { QueueReleasePinning } from "./task-release.js";
import { doneCriteriaText, taskText } from "./task-text.js";
import {
	askViability,
	describeWorktreeChanges,
	formatRecentTurns,
	type RecentTurn,
	recentTurn,
	summarizeTurn,
	type ViabilityAnswer,
} from "./unstick.js";

export { resolveDefaultModel, resolveModel, taskText };

/** Custom entry type for queue state changes recorded in a task's session. */
export const QUEUE_EVENT_CUSTOM_TYPE = "relay.queue";

/** The least wall clock a resumed attempt gets, however much of its timeout the stopped run used. */
const MIN_RESUMED_TIMEOUT_MS = 60_000;

/** Fresh sessions a stuck attempt may start before it ends stuck (D-43). */
const MAX_HANDOFFS = 1;

/** Turns the viability question and the handoff note describe. */
const RECENT_TURNS = 3;

const UNATTENDED =
	"You are running unattended as one task in a work queue. No human will answer questions; make reasonable assumptions and verify them.";
const RULES =
	"Run the gates yourself before you stop. Do not weaken, skip, or delete tests or gates to make them pass.";
const BLOCKED_RULE =
	"If something outside the repository blocks you, such as a missing credential, a service you cannot reach or a tool that is not installed, write a short BLOCKED.md at the root of the worktree explaining exactly what and why, and stop. A conflict with the repository's own code or tests is part of the task, not a blocker.";
/** What a second attempt is told after the first reported it was blocked (D-74). */
function blockedRetryText({ passedOver }: RunRequest): string {
	const missing = passedOver?.length ? ", or the changes of a parked task it was planned to build on" : "";
	return `Your BLOCKED.md was taken out of the branch, and this attempt is your second look. BLOCKED.md is only for what this task cannot be done without and you cannot change: something outside the repository, such as a missing credential, a service you cannot reach or a tool that is not installed${missing}. A conflict with the repository's own code or tests is part of the task: read the request again for the reading under which it and the existing tests both hold, since most such conflicts have one, and build that. If the task is still blocked, write BLOCKED.md again and stop: the task is then parked with your note.`;
}

export interface QueueAgentLimits {
	/** Non-cached tokens per attempt. Far above what a turn budget uses, so turns bind first. */
	maxTokens: number;
	/** Wall clock per attempt: the release's time ceiling unless a caller sets less (D-80). */
	timeoutMs: number;
	/** In-session gate reruns before the attempt hands back to the supervisor. */
	gateRetries: number;
	gateTimeoutMs: number;
}

export const DEFAULT_QUEUE_LIMITS: QueueAgentLimits = {
	maxTokens: 50_000_000,
	timeoutMs: releaseTaskTimeoutMs(),
	gateRetries: 3,
	gateTimeoutMs: 20 * 60 * 1000,
};

export interface QueueTaskRunnerOptions {
	agentDir?: string;
	/** Where task sessions are written. Each task keeps one session across its attempts. */
	sessionDir: string;
	/** `provider/model-id`. Defaults to the model a new relay session would pick. */
	model?: string;
	/**
	 * The person's never rules, read from the repository's working tree when an attempt starts (first-run fixes, 30 Oct
	 * 2026): `.relay/config.toml` is not in the commit tasks start from until the person commits it.
	 */
	rules?: () => readonly string[];
	limits?: Partial<QueueAgentLimits>;
	/** Tools every task session gets beside the default ones. */
	customTools?: ToolDefinition[];
	/** Whether to watch sessions for stuck signals (D-43). On unless set to false. */
	detectStuck?: boolean;
	/** The Decider a routed task may consult, and the run's budget for it (D-48). Without one, there are no consults. */
	decider?: DeciderAccess;
	/** Receives what each task session cost when it ends, for `/account` reporting (D-24). */
	onSessionUsage?: (usage: SessionUsage, task: Task) => void;
	/** The queue folder whose control channel live attempts follow. Without one, nothing steers a running attempt. */
	controlDir?: string;
	/** Commands sent before this time are ignored. Default: when the runner was made. */
	controlSince?: number;
	/** The ceilings in force when an attempt starts (D-56). Its budgets and its wall clock are held to them. */
	ceilings?: () => { turns?: number; usd?: number; minutes?: number };
	/** Whether a claim of done is checked against the request first (D-75). On unless set to false. */
	requestCheck?: boolean;
	/**
	 * Opens the E2B sandbox an attempt's tools run in (D-89). It is closed, and the sandbox killed, when the attempt
	 * ends, however it ends. Without it, the tools run on this machine, as before.
	 */
	taskSandbox?: (request: RunRequest) => Promise<QueueTaskSandbox>;
	/**
	 * The release each task was pinned to (D-88). While its switch is on, a pinned task's sessions are given the lessons
	 * it started with and its model keeps the catalogue's word on it as the task started.
	 */
	release?: Pick<QueueReleasePinning, "lessonsFor" | "modelFor">;
	/**
	 * Added 25 Nov 2026: told when a task's model calls start failing streak by streak (who and why), and undefined when
	 * a call answers again, so a person watching the run reads that the task waits rather than works.
	 */
	onModels?: (task: Task, trouble: ModelsTrouble | undefined) => void;
	/** How long one streak of failing calls may last before the try stops. Default `MODELS_FAILING_STOP_MS`. */
	modelsFailingStopMs?: number;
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

/** What the fresh session of a stuck attempt is told about the session before it (D-43). */
export interface HandoffNote {
	finding: StuckFinding;
	answer: ViabilityAnswer;
	/** Turns the attempt has used. */
	turns: number;
	worktreeChanges: string;
	recentTurns: readonly RecentTurn[];
}

/**
 * What one attempt spent on models. The total is summed when it is read, because a subagent's usage is added to the
 * message that launched it after that message has ended.
 */
export class AttemptSpend {
	private readonly messages = new Set<AssistantMessage>();
	/** Model calls that are not the session's own messages: learning's, with the learning gate on (D-90). */
	private other = 0;

	add(message: AssistantMessage): void {
		this.messages.add(message);
	}

	/** Counts a cost that is not one of the session's messages, so the attempt's limits hold it too. */
	addCost(usd: number): void {
		if (Number.isFinite(usd) && usd > 0) this.other += usd;
	}

	/** Each message's usage, and on the Claude plan route what Claude Code used beyond it (overhead.ts). */
	private *usages(): Iterable<AssistantMessage["usage"]> {
		for (const message of this.messages) {
			yield message.usage;
			const overhead = claudePlanOverheadUsage(message);
			if (overhead) {
				yield overhead;
			}
		}
	}

	get costUsd(): number {
		let total = this.other;
		for (const usage of this.usages()) {
			const cost = usage.cost.total;
			if (Number.isFinite(cost)) {
				total += cost;
			}
		}
		return total;
	}

	/** The same messages' tokens by bucket (DASH-07), a subagent's included. A count that is not a number adds nothing. */
	get tokens(): TokenBuckets {
		const total: TokenBuckets = { ...NO_TOKENS };
		for (const usage of this.usages()) {
			total.input += tokenCount(usage.input);
			total.output += tokenCount(usage.output);
			total.cacheRead += tokenCount(usage.cacheRead);
			total.cacheWrite += tokenCount(usage.cacheWrite);
		}
		return total;
	}
}

function tokenCount(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** What one run of an attempt keeps across the sessions it starts. */
interface AttemptRunState {
	/**
	 * Turns, spend, time and tokens the attempt had used before this run. Its tokens are undefined when it resumed from a
	 * checkpoint written before they were recorded: unknown, so none of its later counts claims to be whole.
	 */
	carried: { turns: number; costUsd: number; elapsedMs: number; tokens: TokenBuckets | undefined };
	startedAt: number;
	/** The attempt's wall clock: the runner's limit, held to the time ceiling in force when it started (D-80). */
	timeoutMs: number;
	/** Turns the attempt has used, this run's included. */
	turns: number;
	/** What this run spent. */
	spend: AttemptSpend;
	handoffs: number;
	/** Checks of a claim of done against the request in this run of the attempt (D-75). */
	requestChecks: number;
	lastState: WorktreeState | undefined;
	checkpoints: Promise<void>;
	/** The attempt's E2B sandbox, which every session of this run works in (D-89). */
	sandbox?: QueueTaskSandbox;
}

/** How one session of an attempt ended. */
interface SessionEnd {
	sessionFile?: string;
	error?: string;
	/** The provider's usage limit the session ended on, when it did. */
	providerLimit?: ProviderLimit;
	blocked?: boolean;
	stoppedAtTurnBudget?: boolean;
	/** The budget that ran out, when one did. */
	budget?: "turns" | "spend";
	/** A person cancelled the attempt: their note, or "" when they left none. */
	cancelled?: string;
	/** A person paused the attempt, and the session stopped at the end of a turn: the reason, or "" when none was given. */
	paused?: string;
	/** D-118: a task on Relay's models at its spend limit, or out of credits: a final stop, with its work kept. */
	stop?: TaskStop;
	stopNow?: boolean;
	stuck?: {
		finding: StuckFinding;
		/** Absent when the model was not asked again, after a fresh start. */
		answer?: ViabilityAnswer;
		recentTurns: RecentTurn[];
		worktreeChanges: string;
	};
}

export class QueueTaskRunner implements TaskRunner {
	private readonly agentDir: string;
	private readonly limits: QueueAgentLimits;
	/** Session managers of attempts in progress, so a queue event lands in the live session instead of racing it. */
	private readonly live = new Map<string, SessionManager>();
	/** One reader of the control channel for every attempt this runner works. */
	private readonly control: ControlFollower | undefined;
	/** Commands read for tasks other than the one that read them, kept until that task's session looks. */
	private readonly unread = new Map<string, ControlCommand[]>();

	constructor(private readonly options: QueueTaskRunnerOptions) {
		this.agentDir = options.agentDir ?? getAgentDir();
		this.limits = { ...DEFAULT_QUEUE_LIMITS, ...options.limits };
		this.control = options.controlDir
			? new ControlFollower(options.controlDir, options.controlSince ?? Date.now())
			: undefined;
	}

	/** Fails fast on a bad model or missing credentials, before any task is claimed. Returns `provider/model-id`. */
	async preflight(cwd: string): Promise<string> {
		const services = await createAgentSessionServices({ cwd, agentDir: this.agentDir });
		const model = await resolveDefaultModel(services.settingsManager, services.modelRegistry, this.options.model);
		return `${model.provider}/${model.id}`;
	}

	async run(request: RunRequest): Promise<RunResult> {
		const { task, cwd, signal } = request;
		const ceilings = this.options.ceilings?.();
		if (ceilings) {
			// D-56: an attempt never has more to use than the ceilings in force now allow.
			task.budgets = clampToCeilings(task.budgets, ceilings);
		}
		const resuming = task.sessionFile !== undefined && existsSync(task.sessionFile);
		let sessionManager =
			resuming && task.sessionFile
				? SessionManager.open(task.sessionFile, this.options.sessionDir, cwd)
				: SessionManager.create(cwd, this.options.sessionDir);

		// D-40: an attempt a stopped run cut short goes on with what its checkpoint says it had used. A checkpoint of an
		// earlier attempt is ignored: each attempt has its own budgets.
		const saved = resuming && task.sessionFile ? readTurnCheckpoint(task.sessionFile) : undefined;
		const carried = saved?.attempt === request.attempt ? saved : undefined;
		const closedToolCalls = resuming ? closeInFlightToolCalls(sessionManager).length : 0;
		const startState = await readWorktreeState(cwd, signal);
		const state: AttemptRunState = {
			timeoutMs:
				ceilings?.minutes === undefined
					? this.limits.timeoutMs
					: Math.min(this.limits.timeoutMs, ceilings.minutes * 60_000),
			carried: {
				turns: carried?.turns ?? 0,
				costUsd: carried?.costUsd ?? 0,
				elapsedMs: carried?.elapsedMs ?? 0,
				tokens: carried ? tokenBucketsOf(carried.tokens) : { ...NO_TOKENS },
			},
			startedAt: Date.now(),
			turns: carried?.turns ?? 0,
			spend: new AttemptSpend(),
			handoffs: carried?.handoffs ?? 0,
			requestChecks: 0,
			lastState: startState,
			checkpoints: Promise.resolve(),
		};
		const resumed: ResumedUsage | undefined = carried
			? {
					turns: state.carried.turns,
					costUsd: state.carried.costUsd,
					...(state.carried.tokens ? { tokens: state.carried.tokens } : {}),
				}
			: undefined;
		const drift = carried ? describeWorktreeDrift(carried.worktree, startState) : undefined;
		const resume: ResumeNote | undefined =
			carried || closedToolCalls > 0
				? { turns: state.carried.turns, closedToolCalls, ...(drift ? { drift } : {}) }
				: undefined;
		const result = (end: SessionEnd, extra: Pick<RunResult, "stuck"> = {}): RunResult => ({
			...(end.sessionFile ? { sessionFile: end.sessionFile } : {}),
			turns: state.turns - state.carried.turns,
			...(resumed ? { resumed } : {}),
			...(end.error ? { error: end.error } : {}),
			...(end.providerLimit ? { providerLimit: end.providerLimit } : {}),
			...(end.blocked ? { blocked: true } : {}),
			...(end.stoppedAtTurnBudget ? { stoppedAtTurnBudget: true } : {}),
			...(end.budget ? { budget: end.budget } : {}),
			...(end.cancelled === undefined ? {} : { cancelled: end.cancelled }),
			...(end.paused === undefined ? {} : { paused: end.paused }),
			...(end.stop ? { stop: end.stop, stopNow: end.stopNow === true } : {}),
			...extra,
		});
		if (task.budgets.turns - state.turns <= 0) {
			// The turns ran out as the run stopped. What is left is to verify the work.
			return result({
				...(task.sessionFile ? { sessionFile: task.sessionFile } : {}),
				stoppedAtTurnBudget: true,
				budget: "turns",
			});
		}

		// D-48: a routed task may consult the Decider, when the run has one.
		const consults =
			task.route && this.options.decider
				? new TaskConsults(this.options.decider, request, this.options.log)
				: undefined;
		let prompt = "";
		let opening = resume ? `resuming attempt ${request.attempt} after ${state.carried.turns} turns` : undefined;
		let lastAnswer: ViabilityAnswer | undefined;
		// D-89: the attempt's own sandbox closes when the attempt ends. Work that could not be brought back is not
		// verified as if it were whole.
		const closing = async (value: RunResult): Promise<RunResult> => {
			const failure = await this.closeSandbox(request, state);
			return failure && !value.error ? { ...value, error: failure } : value;
		};
		try {
			if (this.options.taskSandbox) {
				try {
					state.sandbox = await this.options.taskSandbox(request);
				} catch (error) {
					signal.throwIfAborted();
					return result({ error: `E2B could not start this task's sandbox: ${errorText(error)}` });
				}
				this.options.log?.(`${task.id} works in E2B sandbox ${state.sandbox.id}`);
			}
			// D-89: in a sandbox the agent works on its copy of the worktree, which is at another path there.
			const promptRequest = state.sandbox ? { ...request, cwd: state.sandbox.workspaceDir } : request;
			prompt = buildAttemptPrompt(promptRequest, resuming, resume, {
				canAskDecider: consults !== undefined,
				rules: this.options.rules?.() ?? [],
			});
			while (true) {
				const end = await this.runSession(request, sessionManager, prompt, opening, state, consults);
				if (!end.stuck) {
					return await closing(result(end));
				}
				const { finding, answer } = end.stuck;
				lastAnswer = answer ?? lastAnswer;
				if (answer?.viable && state.handoffs < MAX_HANDOFFS) {
					state.handoffs++;
					request.onEvent?.({ type: "attempt.handoff", handoff: state.handoffs, turn: state.turns });
					sessionManager = SessionManager.create(cwd, this.options.sessionDir);
					prompt = buildHandoffPrompt(promptRequest, {
						finding,
						answer,
						turns: state.turns,
						worktreeChanges: end.stuck.worktreeChanges,
						recentTurns: end.stuck.recentTurns,
					});
					opening = "a fresh start after the session before it was stuck";
					continue;
				}
				return await closing(
					result(end, {
						stuck: {
							signal: finding.signal,
							detail: finding.detail,
							reason: lastAnswer?.reason ?? "its model was not asked again after the fresh start",
							handoffs: state.handoffs,
						},
					}),
				);
			}
		} finally {
			// A run that threw or was stopped still kills its sandbox.
			await this.closeSandbox(request, state).catch(() => undefined);
			await state.checkpoints;
			request.onCost?.(state.spend.costUsd, state.spend.tokens);
		}
	}

	/**
	 * Closes the attempt's E2B sandbox (D-89): brings the work back once more, kills it, and records how long it ran and
	 * what that cost. Returns why the work could not all be brought back, when it could not. Does nothing twice.
	 */
	private async closeSandbox(request: RunRequest, state: AttemptRunState): Promise<string | undefined> {
		const sandbox = state.sandbox;
		if (!sandbox) return undefined;
		state.sandbox = undefined;
		const { task, attempt } = request;
		const closed = await sandbox.close();
		const minutes = Math.max(1, Math.round(closed.seconds / 60));
		this.options.log?.(
			`${task.id} its E2B sandbox ${sandbox.id} ran ${minutes} min, about ${usdText(closed.usd)} at E2B's prices`,
		);
		request.onEvent?.({
			type: "attempt.sandbox",
			attempt,
			sandboxId: sandbox.id,
			seconds: Math.round(closed.seconds),
			usd: closed.usd,
		});
		return closed.synced
			? undefined
			: `the work in its E2B sandbox could not all be brought back: ${closed.failure ?? "the last bring-back failed"}`;
	}

	/** Runs one session of the attempt until it finishes, is stopped, or shows a stuck signal. */
	private async runSession(
		request: RunRequest,
		sessionManager: SessionManager,
		prompt: string,
		opening: string | undefined,
		state: AttemptRunState,
		consults: TaskConsults | undefined,
	): Promise<SessionEnd> {
		const { task, cwd, gates, signal } = request;
		const limits = this.limits;
		// A person may change both while the session runs (see `applyControl`).
		let turnBudget = task.budgets.turns;
		let usdBudget = task.budgets.usd;
		// D-118: the whole task's spend limit on Relay's models, once the session knows its model (below).
		let relayTaskWide: number | undefined;
		const remainingTurns = turnBudget - state.turns;
		// D-46: a routed task runs on its route's model, and its subagents may use no other.
		const modelSpec = task.route?.model ?? this.options.model;
		const usedMs = state.carried.elapsedMs + (Date.now() - state.startedAt);
		const recentTurns: RecentTurn[] = [];
		let registry: ModelRegistry | undefined;
		// D-48: the worker's own question to the Decider.
		const ask = async (question: string, toolSignal: AbortSignal | undefined): Promise<string> => {
			const decide = "Make the choice yourself, and say what you chose and why in your final message.";
			if (!consults || !registry) {
				return `The Decider cannot be asked now. ${decide}`;
			}
			if (consults.designConsults >= MAX_DESIGN_CONSULTS) {
				return `You have asked the Decider ${MAX_DESIGN_CONSULTS} times in this attempt. ${decide}`;
			}
			consults.designConsults++;
			const why = "the worker has a design choice the task does not settle";
			const answer = await consults.consult(
				"design_choice",
				{ turn: state.turns, why, detail: question, question, recentTurns: [...recentTurns] },
				registry,
				toolSignal ?? signal,
			);
			if (!answer) {
				return `The Decider cannot be asked now. ${decide}`;
			}
			if (stopsTask(answer)) {
				await writeDeciderNote(cwd, answer, why);
				return `The Decider says ${answer.direction === "split" ? "this task should be split" : "a person must decide"}: ${answer.instructions}\n\nBLOCKED.md now says so. Stop working on the task.`;
			}
			return answer.instructions
				? `The Decider says: ${answer.instructions}`
				: "The Decider says your approach is fine. Carry on.";
		};
		const customTools = [...(this.options.customTools ?? []), ...(consults ? [askDeciderTool(ask)] : [])];

		const { onSessionUsage, release } = this.options;
		// The attempt's session and its subagents' (`rlm.run`) are all made here: a subagent's runtime calls this factory
		// with the options its parent chose for it (`sessionOptions`, at depth 1 and below).
		const createRuntime: CreateAgentSessionRuntimeFactory = async (factoryOptions) => {
			const own = factoryOptions.sessionOptions;
			const subagent = own !== undefined && (own.rlmDepth ?? 0) > 0;
			const services = await createAgentSessionServices({
				cwd: factoryOptions.cwd,
				agentDir: this.agentDir,
				// A subagent shares its parent's Herdr pane, as in main.ts.
				...(subagent ? { noBuiltinHerdrReporter: true } : {}),
			});
			// D-117: a call on a Relay model tells Relay's gateway the task and its spend limit, read at each call.
			// A meta-harness arm works a share of the task's budget, but the gateway counts the whole task: it is told the
			// task's limit (`relayTaskWide`, below), never less than the attempt's own.
			services.modelRegistry.setRelayTask({
				id: task.id,
				attempt: request.attempt,
				limitUsd: () =>
					relayTaskWide !== undefined && usdBudget !== undefined ? Math.max(relayTaskWide, usdBudget) : usdBudget,
				// 23 Nov 2026: a limit the person gave this task from its stop is sent as it is, above the plan's too.
				...(task.relayLimitUsd !== undefined ? { ownLimit: true } : {}),
			});
			// A pinned model that cannot run stops the attempt; it never falls back to the default model. A subagent runs
			// on the model its parent chose for it, which a routed task's session holds to its own (D-46).
			const model =
				(subagent ? own.model : undefined) ??
				(modelSpec
					? await resolveDefaultModel(services.settingsManager, services.modelRegistry, modelSpec)
					: undefined);
			// D-88: the lessons and the catalogue's word on the model the task started with, while its switch is on.
			const pinnedLessons = release?.lessonsFor(task);
			// What every session of the task has, a subagent's too: the task's model held fixed, its pinned lessons, its
			// spend and learning accounting, the service tier and its sandbox.
			const shared: CreateAgentSessionFromServicesOptions = {
				services,
				sessionManager: factoryOptions.sessionManager,
				sessionStartEvent: factoryOptions.sessionStartEvent,
				model: model && release ? release.modelFor(task, model) : model,
				...(pinnedLessons ? { pinnedLessons } : {}),
				...(onSessionUsage ? { onSessionUsage: (usage: SessionUsage) => onSessionUsage(usage, task) } : {}),
				...(task.route ? { fixedModel: true } : {}),
				// D-92: the adapter's sub-agent depth, never above what the session would have had without it.
				...(task.adaptation ? { rlmMaxDepth: task.adaptation.subagentDepth } : {}),
				// TEAM-15: the arm the supervisor put this task in decides how much of the learning store the session
				// gets. A task with no arm runs with learning on, which is what every task did before the ablation.
				...(task.learningArm ? { learningMode: task.learningArm } : {}),
				// D-90: with the learning gate on, a lesson records the task it came from, and learning spends inside the
				// task's budget: its calls count as the task's spend and never plan past what the task has left.
				learning: {
					task: {
						id: task.id,
						title: task.title,
						source: task.source.kind,
						...(task.source.kind === "issue" ? { issue: task.source.url } : {}),
						...(this.options.controlDir ? { queueDir: this.options.controlDir } : {}),
					},
					remainingTaskUsd: () => (usdBudget === undefined ? undefined : usdBudget - spent()),
					onSpend: (usd: number) => state.spend.addCost(usd),
				},
				// Nobody waits on a queue session, so priority processing (`/fast`) would only multiply its cost.
				serviceTier: "default",
				// D-89: the session's kernels and gates work in the attempt's E2B sandbox.
				...(state.sandbox ? { taskSandbox: state.sandbox } : {}),
			};
			const created = await createAgentSessionFromServices(
				subagent
					? // A subagent is a helper its parent waits on, as a chat's subagent is (main.ts): it keeps the rest of what
						// its parent chose for it (its tools, thinking level, depth and place in the tree), and works its prompt
						// with autonomous mode off. The task's goal, gates and turn and time budget are the attempt's (D-23):
						// the attempt's session runs the checks and keeps working, and its budget covers the subagents' work.
						{ ...subagentOwnOptions(own), ...shared }
					: {
							...shared,
							...(customTools.length > 0 ? { customTools } : {}),
							// Seeds only a new session; a resumed one keeps the goal it already has.
							initialGoal: { objective: goalObjective(task) },
							autonomous: {
								enabled: true,
								maxTurns: remainingTurns,
								maxTokens: limits.maxTokens,
								// Every continuation is at least one turn, so this can never bind before the turn budget.
								maxContinuations: remainingTurns,
								timeoutMs: Math.max(MIN_RESUMED_TIMEOUT_MS, state.timeoutMs - usedMs),
								gates: { commands: gates, maxRetries: limits.gateRetries, timeoutMs: limits.gateTimeoutMs },
							},
						},
			);
			return { ...created, services, diagnostics: services.diagnostics };
		};

		const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir: this.agentDir, sessionManager });
		const connection = new InProcessAgentConnection(runtime);
		registry = runtime.session.modelRegistry;
		// D-118 (pricing v5): a task on Relay's models works to the plan's spend limit (Free $0.50), or its own when lower,
		// and every request tells the gateway the same limit. At it, the attempt stops with its work kept (below).
		const relayLimit = relayTaskLimit({
			provider: runtime.session.model?.provider,
			taskBudget: usdBudget,
			setting: runtime.services.settingsManager.getCreditsTaskLimitUsd(),
			...(task.relayLimitUsd !== undefined ? { taskLimit: task.relayLimitUsd } : {}),
			agentDir: this.agentDir,
		});
		// The calls tell the gateway the same limit: `setRelayTask` (D-117) reads `usdBudget` at each call.
		if (relayLimit !== undefined) usdBudget = relayLimit;
		// The whole task's limit, the one the person was shown ("stops at $0.50 a task"): the attempt's own, unless it
		// works a share of the task (`request.taskBudgetUsd`). The stop names this one, so a share of $0.40 is never said
		// as the task's limit while its card said $0.50 (20 Nov 2026).
		relayTaskWide =
			relayLimit === undefined || request.taskBudgetUsd === undefined
				? relayLimit
				: relayTaskLimit({
						provider: runtime.session.model?.provider,
						taskBudget: request.taskBudgetUsd,
						setting: runtime.services.settingsManager.getCreditsTaskLimitUsd(),
						...(task.relayLimitUsd !== undefined ? { taskLimit: task.relayLimitUsd } : {}),
						agentDir: this.agentDir,
					});
		const relayStop = (): Partial<SessionEnd> | undefined => {
			if (relayLimit === undefined) return undefined;
			const refusal = lastGatewayRefusal(runtime.session.messages);
			if (refusal?.code === "out_of_credits") {
				const refillsOn = refusal.details.refillsOn;
				return {
					stop: outOfCreditsStop({ taskId: task.id, branch: task.branch, ...(refillsOn ? { refillsOn } : {}) }),
					stopNow: true,
				};
			}
			if (refusal?.code === "task_limit" || overBudget) {
				const plan = cachedPlan(this.agentDir).plan.plan;
				return {
					budget: "spend",
					// The limit it reached: this run's cap when that is lower and the task's own was not reached (25 Nov 2026).
					stop: limitStopFor({
						taskId: task.id,
						branch: task.branch,
						plan,
						spent: refusal?.code === "task_limit" ? Math.max(refusal.details.spent ?? 0, spent()) : spent(),
						tryLimit: relayLimit,
						taskLimit: relayTaskWide ?? relayLimit,
						gatewaySaid: refusal?.code === "task_limit",
					}),
					stopNow: true,
				};
			}
			return undefined;
		};
		// 25 Nov 2026: a streak of failing model calls, said once in the task's log and bounded (`models-trouble.ts`).
		let lastFailedCall: AssistantMessage | undefined;
		let failing: (ModelsTrouble & { since: number; spentAtStart: number }) | undefined;
		let modelsDown: (ModelsTrouble & { failedMs: number; nothingCharged: boolean }) | undefined;
		const failingStopMs = this.options.modelsFailingStopMs ?? MODELS_FAILING_STOP_MS;
		const callsAnswer = () => {
			if (!failing) return;
			const failedMs = Date.now() - failing.since;
			failing = undefined;
			request.onEvent?.({ type: "models.answering", actor: "relay", failedMs });
			this.options.onModels?.(task, undefined);
		};
		const callFailsAgain = () => {
			const message = lastFailedCall;
			if (!message || !countsAsNotAnswering(message) || modelsDown) return;
			const now = Date.now();
			if (!failing) {
				failing = { ...modelsTroubleOf(message), since: now, spentAtStart: spent() };
				const { who, reason } = failing;
				this.options.log?.(`${task.id} its model calls fail (${message.errorMessage ?? "no message"}); retrying`);
				request.onEvent?.({ type: "models.failing", actor: "relay", who, reason });
				this.options.onModels?.(task, { who, reason });
				return;
			}
			if (now - failing.since < failingStopMs) return;
			modelsDown = {
				who: failing.who,
				reason: failing.reason,
				failedMs: now - failing.since,
				nothingCharged: spent() <= failing.spentAtStart,
			};
			this.options.log?.(
				`${task.id} its model calls kept failing for ${Math.round(modelsDown.failedMs / 60_000)} min; stopping this try`,
			);
			abort();
		};
		const detector = this.options.detectStuck === false ? undefined : new StuckDetector();
		const stopped: { stuck?: StuckFinding } = {};
		let sessionTurn = 0;
		let outOfTurns = false;
		let overBudget = false;
		const blockedNote = join(cwd, BLOCKED_NOTE);
		const blockedAtStart = existsSync(blockedNote);
		let blocked = false;
		let cancelled: string | undefined;
		// DASH-10: a pause read from the control channel and waiting for the end of a turn, then the reason the session
		// stopped for it.
		let pausing: (ControlCommand & { action: "pause" }) | undefined;
		let paused: string | undefined;
		const abort = () => {
			// Queued directions are cleared first, so a stopped session cannot be held open by one (D-48).
			runtime.session.clearQueue();
			void runtime.session.abort();
		};
		const spent = () => state.carried.costUsd + state.spend.costUsd;
		const applied = (command: ControlCommand, details: Record<string, unknown>) => {
			this.options.log?.(`${task.id} applied ${command.action} ${command.id} from the control channel`);
			request.onEvent?.({ type: "control.applied", commandId: command.id, action: command.action, ...details });
		};
		// Messages that arrived while the session was not running go with its next prompt: steering an idle session
		// would start a turn of its own.
		const held: Array<ControlCommand & { action: "message" }> = [];
		const withHeld = (text: string): string => {
			const told = held.splice(0);
			for (const command of told) {
				applied(command, { text: command.text });
			}
			return [text, ...told.map((command) => personSays(command.text))].join("\n\n");
		};
		// A person's command from the control channel, applied to this session. Only a message waits on the session.
		const applyControl = (command: ControlCommand): void => {
			let details: Record<string, unknown>;
			switch (command.action) {
				case "message":
					// A session about to stop for a pause would drop a steered message, so it waits for the next session.
					if (!running || pausing) {
						held.push(command);
						return;
					}
					pending.push(
						runtime.session.steer(personSays(command.text), undefined, { resumeIfIdle: false }).then(
							() => applied(command, { text: command.text }),
							(error: unknown) => {
								this.options.log?.(`${task.id} could not steer a person's message: ${errorText(error)}`);
							},
						),
					);
					return;
				case "budget": {
					details = {};
					if (command.turns !== undefined) {
						// Never below what is already used: the turn in progress gets to end.
						const turns = Math.max(command.turns, state.turns + 1);
						if (turns > turnBudget) {
							runtime.session.extendAutonomousTurns(turns - turnBudget);
						}
						turnBudget = turns;
						details.turns = turns;
					}
					if (command.usd !== undefined) {
						usdBudget = command.usd;
						details.usd = command.usd;
					}
					task.budgets = { turns: turnBudget, ...(usdBudget === undefined ? {} : { usd: usdBudget }) };
					if (usdBudget !== undefined && !overBudget && spent() >= usdBudget) {
						overBudget = true;
						abort();
					}
					break;
				}
				case "cancel":
					details = command.note ? { note: command.note } : {};
					if (cancelled === undefined) {
						cancelled = command.note ?? "";
						abort();
					}
					break;
				case "pause":
					// Applied where a turn ends (see `turn_end` below), which is when the session stops for it.
					pausing = command;
					return;
				case "resume":
					// Calls off a pause the session has not reached yet. One it has reached has already stopped it.
					details = pausing ? { cleared: true } : {};
					pausing = undefined;
					break;
				case "stop-arm":
					// T10: one agent of a meta-harness task; the queue's own worker is one agent and does not take it.
					return;
			}
			applied(command, details);
		};
		// What the channel holds for this task, applied at once. Messages go after the commands read with them, so one sent
		// just before a pause waits for the next session instead of being steered into one about to stop. A channel that
		// cannot be read is logged, never fatal: the attempt goes on as it was.
		const readControl = () => {
			if (!this.control) {
				return;
			}
			try {
				const commands = this.takeControl(task.id);
				for (const command of commands.filter((each) => each.action !== "message")) {
					applyControl(command);
				}
				for (const command of commands.filter((each) => each.action === "message")) {
					applyControl(command);
				}
			} catch (error) {
				this.options.log?.(`${task.id} could not apply the control channel: ${errorText(error)}`);
			}
		};
		// D-48: consults that start mid-run. Their directions are steered in while the session runs, and dropped after.
		let running = false;
		const pending: Promise<void>[] = [];
		const startConsult = (reason: ConsultReason, input: { why: string; detail: string; failingCheck?: string }) => {
			if (!consults || !running) {
				return;
			}
			pending.push(
				consults
					.consult(
						reason,
						{ ...input, turn: state.turns, recentTurns: [...recentTurns] },
						runtime.session.modelRegistry,
						signal,
					)
					.then(async (answer) => {
						if (!answer || !running) {
							return;
						}
						if (stopsTask(answer)) {
							await writeDeciderNote(cwd, answer, input.why);
							blocked = true;
							abort();
							return;
						}
						const text = steeringText(answer, input.why);
						if (text) {
							await runtime.session.steer(text, undefined, { resumeIfIdle: false });
						}
					})
					.catch((error: unknown) => {
						if (!signal.aborted) {
							this.options.log?.(`${task.id} could not ask the planner: ${errorText(error)}`);
						}
					}),
			);
		};
		const checkGates = () => {
			const failed = consults ? repeatedGateFailure(runtime.session.getAutonomousStatus()) : undefined;
			if (failed && consults?.once(`check:${failed.command}`)) {
				startConsult("check_failed_twice", {
					why: `the check \`${failed.command}\` failed twice`,
					detail: failed.command,
					failingCheck: failed.output,
				});
			}
		};
		let sizing = false;
		const checkSize = () => {
			const size = task.profile?.size;
			const active = consults;
			if (!active || !size || sizing || active.has("diff_size")) {
				return;
			}
			sizing = true;
			pending.push(
				describeTaskChanges(cwd, request.base, signal)
					.then(({ changedLines }) => {
						if (overExpectedSize(size, changedLines) && active.once("diff_size")) {
							startConsult("diff_size", {
								why: `the task's changes reached ${changedLines} changed lines, over twice the ${EXPECTED_CHANGED_LINES[size]} a task of size ${size} should need`,
								detail: `${changedLines} changed lines`,
							});
						}
					})
					.catch(() => {})
					.finally(() => {
						sizing = false;
					}),
			);
		};
		// D-18: after every turn, what the attempt has used and the state of its worktree, written beside the session.
		const recordTurn = (turn: number, toolCalls: number) => {
			const sessionFile = runtime.session.sessionFile;
			const costUsd = state.carried.costUsd + state.spend.costUsd;
			const tokens = state.carried.tokens ? addTokens(state.carried.tokens, state.spend.tokens) : undefined;
			const elapsedMs = state.carried.elapsedMs + (Date.now() - state.startedAt);
			const handoffs = state.handoffs;
			state.checkpoints = state.checkpoints
				.then(async () => {
					const worktree = await readWorktreeState(cwd);
					if (sessionFile) {
						writeTurnCheckpoint(sessionFile, {
							version: 1,
							writtenAt: Date.now(),
							attempt: request.attempt,
							turns: turn,
							costUsd,
							...(tokens ? { tokens } : {}),
							elapsedMs,
							sessionBytes: sessionFileBytes(sessionFile),
							...(worktree ? { worktree } : {}),
							...(handoffs > 0 ? { handoffs } : {}),
						});
					}
					const changed = worktree && state.lastState ? !sameWorktree(worktree, state.lastState) : undefined;
					state.lastState = worktree ?? state.lastState;
					// 23 Nov 2026: on Relay's models, the limit the stop would name, for the chat's "task $1.80 of $5".
					const shownLimit =
						relayLimit === undefined ? undefined : Math.max(relayLimit, relayTaskWide ?? relayLimit);
					request.onProgress?.({
						turn,
						costUsd,
						...(tokens ? { tokens } : {}),
						toolCalls,
						...(changed === undefined ? {} : { changed }),
						...(shownLimit === undefined ? {} : { relayLimitUsd: shownLimit }),
					});
				})
				.catch((error: unknown) => {
					this.options.log?.(
						`${task.id} could not save its checkpoint: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
		};
		// E1: 90 s with nothing from the session and the worker is stalled, until it says anything again (M02).
		const silence = new StallWatch({
			stalled: (quietMs) => request.onEvent?.({ type: "arm.stalled", actor: "relay", quietMs }),
			active: (quietMs) => request.onEvent?.({ type: "arm.active", actor: "relay", quietMs }),
		});
		silence.start();
		const unsubscribe = runtime.session.subscribe((event) => {
			silence.output();
			if (event.type === "turn_end") {
				if (paused !== undefined && event.toolResults.length === 0 && stopReasonOf(event.message) === "aborted") {
					// DASH-10: the session stopped for a pause at the end of the turn before, and this one was cut off before
					// it did anything. It is not counted, so the attempt resumes with the turns it really used.
					return;
				}
				state.turns++;
				sessionTurn++;
				recordTurn(state.turns, event.toolResults.length);
				// E1: every command the turn ran, with its exit code, and every file it edited, for the task's log.
				if (event.message.role === "assistant") {
					const calls = event.message.content.filter((part) => part.type === "toolCall");
					for (const line of relayToolEvents(calls, event.toolResults, cwd)) request.onEvent?.(line);
				}
				// Read as the turn ends and applied at once, so a pause, a cancel or a new budget sent during the turn is
				// settled here, before another turn starts.
				readControl();
				if (cancelled !== undefined || overBudget) {
					return;
				}
				// D-38: a BLOCKED.md written this turn ends the attempt now, not when its turns run out.
				if (!blocked && !blockedAtStart && existsSync(blockedNote)) {
					blocked = true;
					abort();
					return;
				}
				if (!outOfTurns && state.turns >= turnBudget) {
					outOfTurns = true;
					abort();
					return;
				}
				// DASH-10: a pause stops the session here, where a whole turn has ended, as the stops above do. This turn's
				// checkpoint is already on its way to disk, and the session waits for it before it closes, so the next run
				// resumes from this turn.
				// ONLY AFTER A TURN THAT USED TOOLS. A turn with none may be the model's last, saying it is done: stopping
				// there would send a finished attempt back to the queue, and the next run would pay to resume a session with
				// nothing left to do. If the session goes on instead, the pause waits for the next turn that uses a tool.
				if (pausing && paused === undefined && event.toolResults.length > 0) {
					paused = pausing.reason ?? "";
					applied(pausing, { turn: state.turns, ...(pausing.reason ? { reason: pausing.reason } : {}) });
					abort();
					return;
				}
				if (event.message.role !== "assistant") {
					return;
				}
				const message = event.message as AssistantMessage;
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					return;
				}
				recentTurns.push(recentTurn(sessionTurn, message));
				if (recentTurns.length > RECENT_TURNS) {
					recentTurns.shift();
				}
				// D-43: a stuck signal stops the session at the end of this turn.
				const finding = detector?.observe(summarizeTurn(message, event.toolResults));
				if (finding && !stopped.stuck) {
					stopped.stuck = finding;
					abort();
					return;
				}
				// D-48: a check that failed twice, or changes past twice the expected size, sets off a consult.
				checkGates();
				checkSize();
				return;
			}
			if (event.type === "auto_retry_start") {
				callFailsAgain();
				return;
			}
			if (event.type === "auto_retry_end") {
				if (event.success) callsAnswer();
				return;
			}
			if (event.type !== "message_end") {
				return;
			}
			if (event.message.role === "assistant") {
				const reply = event.message as AssistantMessage;
				if (reply.stopReason === "error") lastFailedCall = reply;
				else if (reply.stopReason !== "aborted") callsAnswer();
			}
			if (event.message.role !== "assistant") {
				// A failed gate reaches the model as a user message.
				if (event.message.role === "user") {
					checkGates();
				}
				return;
			}
			state.spend.add(event.message as AssistantMessage);
			if (usdBudget !== undefined && !overBudget && spent() >= usdBudget) {
				overBudget = true;
				abort();
			}
		});
		signal.addEventListener("abort", abort, { once: true });
		this.live.set(task.id, runtime.session.sessionManager);
		const sessionFile = runtime.session.sessionFile;
		const end: SessionEnd = sessionFile ? { sessionFile } : {};
		try {
			this.options.log?.(`${task.id} session ${sessionFile ?? "(in memory)"}${opening ? `, ${opening}` : ""}`);
			if (sessionFile) {
				await request.onSessionFile?.(sessionFile);
			}
			await connection.bindHeadlessExtensions();
			signal.throwIfAborted();
			// What was sent while the attempt was being prepared, before the first model call.
			readControl();
			// DASH-10: a pause sent while the attempt was being prepared (its worktree, its setup commands, a stuck
			// session's judgement) stops it here, before the session makes a call: no turn is under way, so the stop is as
			// clean as one at a turn's end, and the attempt starts no new work after a person asked it to pause.
			if (pausing && cancelled === undefined) {
				paused = pausing.reason ?? "";
				applied(pausing, {
					turn: state.turns,
					atStart: true,
					...(pausing.reason ? { reason: pausing.reason } : {}),
				});
			}
			const work = async (text: string) => {
				running = true;
				try {
					await connection.promptAndWait(withHeld(text));
					await connection.waitForHeadlessCompletion();
				} catch (error) {
					if (
						!overBudget &&
						!outOfTurns &&
						!blocked &&
						!stopped.stuck &&
						modelsDown === undefined &&
						cancelled === undefined &&
						paused === undefined
					) {
						throw error;
					}
				} finally {
					running = false;
					await settle(pending);
				}
			};
			if (cancelled === undefined && paused === undefined) {
				await work(prompt);
			}
			while (true) {
				signal.throwIfAborted();
				if (cancelled !== undefined) {
					return { ...end, cancelled };
				}
				// 25 Nov 2026: the calls kept failing past the bound. A clean, final stop with the work kept, like the limit's:
				// another try now would only fail the same way.
				if (modelsDown) {
					const changed = await describeTaskChanges(cwd, request.base, signal)
						.then((changes) => changes.changedLines > 0)
						.catch(() => false);
					return {
						...end,
						stop: modelsDownStop({
							taskRef: task.slug,
							...(changed ? { branch: task.branch } : {}),
							trouble: modelsDown,
							failedMs: modelsDown.failedMs,
							nothingCharged: modelsDown.nothingCharged,
							relayModels: isRelayModelProvider(runtime.session.model?.provider),
						}),
						stopNow: true,
					};
				}
				// D-118: on Relay's models the limit, or the gateway's refusal, is a clean stop with the work kept: no error, so
				// the supervisor commits the work on the task's branch and checks it, and a final stop, so it is not tried again.
				const atRelayLimit = relayStop();
				if (atRelayLimit) return { ...end, ...atRelayLimit };
				if (overBudget) {
					return {
						...end,
						budget: "spend",
						error: `it spent ${formatUsd(spent())}, reaching its limit of ${formatUsd(usdBudget ?? 0)} per attempt`,
					};
				}
				if (blocked) {
					return { ...end, blocked: true };
				}
				if (outOfTurns) {
					if (state.turns < turnBudget) {
						// A person raised the turn budget as the old one ran out: the attempt goes on.
						outOfTurns = false;
						await work(
							`A person raised this attempt's turn budget to ${turnBudget}. Carry on with the task from where you stopped.`,
						);
						continue;
					}
					return { ...end, stoppedAtTurnBudget: true, budget: "turns" };
				}
				if (paused !== undefined) {
					return { ...end, paused };
				}
				if (stopped.stuck) {
					return {
						...end,
						stuck: await this.judgeStuck(request, runtime.session, stopped.stuck, recentTurns, state, consults),
					};
				}
				const failure = lastModelFailure(await connection.getMessages());
				if (failure) {
					return { ...end, ...failure };
				}
				// D-75: a claim of done is checked against the request first, by the task's own model. What it finds
				// sends the work back; a check that cannot run lets it go on.
				// D-84: not a set-up task's, whose part is Relay's own and whose check is setup's.
				if (
					this.options.requestCheck !== false &&
					request.task.adaptation?.checks.requestCheck !== false &&
					!isSetUpTask(request.task) &&
					state.requestChecks < MAX_REQUEST_CHECKS &&
					!runtime.session.getAutonomousStatus().lastGateFailure
				) {
					state.requestChecks++;
					const unmet = await this.checkAgainstRequest(request, runtime.session, state);
					signal.throwIfAborted();
					// A check that took the attempt to its spend limit sends nothing back: the work is verified as it is.
					if (unmet.length > 0 && !(usdBudget !== undefined && spent() >= usdBudget)) {
						await work(requestSendBackText(unmet));
						continue;
					}
				}
				// D-48: a claim of done goes to the Decider, which may send the work back or stop the task. D-92: unless the
				// adapter left the Decider's look out for this task.
				if (
					!consults ||
					request.task.adaptation?.checks.deciderAtDone === false ||
					consults.doneReturns >= MAX_DONE_RETURNS ||
					runtime.session.getAutonomousStatus().lastGateFailure
				) {
					return end;
				}
				const why = "the worker says the task is done, and its checks pass";
				const answer = await consults.consult(
					"claimed_done",
					{ turn: state.turns, why, recentTurns: [...recentTurns] },
					runtime.session.modelRegistry,
					signal,
				);
				signal.throwIfAborted();
				if (!answer || answer.direction === "continue") {
					return end;
				}
				if (stopsTask(answer)) {
					await writeDeciderNote(cwd, answer, why);
					return { ...end, blocked: true };
				}
				consults.doneReturns++;
				await work(sendBackText(answer));
			}
		} finally {
			if (held.length > 0) {
				// Not delivered in this session: the attempt's next session, or the task's next attempt, gets them.
				this.unread.set(task.id, [...held, ...(this.unread.get(task.id) ?? [])]);
			}
			this.live.delete(task.id);
			unsubscribe();
			silence.stop();
			signal.removeEventListener("abort", abort);
			await state.checkpoints;
			await connection.dispose();
		}
	}

	/**
	 * Asks the task's own model which details of the request the task's changes do not meet (D-75), counting the call
	 * toward the attempt's spend. Nothing when the task changed nothing, or when the check could not run.
	 */
	private async checkAgainstRequest(
		request: RunRequest,
		session: { model: Model<Api> | undefined; modelRegistry: ModelRegistry },
		state: AttemptRunState,
	): Promise<UnmetRequirement[]> {
		const { task, cwd, signal } = request;
		const model = session.model;
		if (!model) {
			return [];
		}
		let diff: string;
		try {
			diff = await describeTaskDiff(cwd, request.base, REQUEST_CHECK_DIFF_CHARS, signal);
		} catch (error) {
			signal.throwIfAborted();
			this.options.log?.(`${task.id} could not read its changes for the request check: ${errorText(error)}`);
			return [];
		}
		if (!diff.trim()) {
			// Nothing to check: the supervisor finds the attempt changed nothing.
			return [];
		}
		const answer = await checkRequest(
			{
				model,
				registry: session.modelRegistry,
				signal,
				reasoning: "medium",
				onResponse: (response) => state.spend.add(response),
			},
			{
				request: request.planRequest ?? taskText(task),
				task,
				...(request.plannedWith ? { plannedWith: request.plannedWith } : {}),
				diff,
			},
		);
		const unmet = answer.value ?? [];
		request.onEvent?.({
			type: "request.check",
			turn: state.turns,
			model: answer.model,
			unmet,
			costUsd: answer.costUsd,
			tokens: answer.tokens,
			...(answer.error ? { note: answer.error } : {}),
		});
		this.options.log?.(
			answer.error
				? `${task.id}: the request check was skipped: ${requestCheckErrorWords(answer.error)}`
				: unmet.length > 0
					? `${task.id}: the request check found ${unmet.length} detail${unmet.length === 1 ? "" : "s"} the changes may not meet`
					: `${task.id}: the request check found every stated detail met`,
		);
		return unmet;
	}

	/**
	 * Records the stuck signal, and asks the task's model whether the task can still be finished, unless the attempt has
	 * already had its fresh start (D-43).
	 */
	private async judgeStuck(
		request: RunRequest,
		session: { model: Model<Api> | undefined; modelRegistry: ModelRegistry },
		finding: StuckFinding,
		recentTurns: readonly RecentTurn[],
		state: AttemptRunState,
		consults: TaskConsults | undefined,
	): Promise<NonNullable<SessionEnd["stuck"]>> {
		const { task, cwd, signal } = request;
		const worktreeChanges = await describeWorktreeChanges(cwd, signal);
		request.onEvent?.({ type: "attempt.stuck", signal: finding.signal, detail: finding.detail, turn: state.turns });
		const stuck = { finding, recentTurns: [...recentTurns], worktreeChanges };
		if (state.handoffs >= MAX_HANDOFFS) {
			this.options.log?.(`${task.id} is stuck again after a fresh start, at turn ${state.turns}: ${finding.detail}`);
			return stuck;
		}
		// D-48: the Decider takes the question when the run has one; without an answer, the task's own model does.
		if (consults) {
			const directed = await consults.consult(
				"stuck",
				{
					turn: state.turns,
					why: `the session looks stuck: ${finding.detail}`,
					detail: finding.detail,
					recentTurns,
				},
				session.modelRegistry,
				signal,
			);
			signal.throwIfAborted();
			if (directed) {
				return { ...stuck, answer: viabilityFrom(directed) };
			}
		}
		this.options.log?.(
			`${task.id} looks stuck at turn ${state.turns}: ${finding.detail}; asking its model whether the task can still be finished`,
		);
		const answer = await askViability({
			model: session.model,
			registry: session.modelRegistry,
			question: { brief: task.brief, finding, recentTurns, worktreeChanges },
			signal,
			onMessage: (message) => state.spend.add(message),
		});
		signal.throwIfAborted();
		request.onEvent?.({
			type: "attempt.viability",
			viable: answer.viable,
			reason: answer.reason,
			...(answer.nextStep ? { nextStep: answer.nextStep } : {}),
		});
		this.options.log?.(
			`${task.id} ${answer.viable ? "can still be finished" : "cannot be finished"}, its model says: ${answer.reason}`,
		);
		return { ...stuck, answer };
	}

	/** The control commands for `taskId` read so far and not yet applied. Commands for other tasks are kept for them. */
	private takeControl(taskId: string): ControlCommand[] {
		if (!this.control) {
			return [];
		}
		for (const command of this.control.take()) {
			const kept = this.unread.get(command.taskId) ?? [];
			kept.push(command);
			this.unread.set(command.taskId, kept);
		}
		const mine = this.unread.get(taskId) ?? [];
		this.unread.delete(taskId);
		return mine;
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

/**
 * The goal a task's session works toward: its brief and its done-criteria. The brief is cut first, so the criteria fit
 * in what a goal holds.
 */
export function goalObjective(task: Task): string {
	const criteria = doneCriteriaText(task);
	const room = MAX_THREAD_GOAL_OBJECTIVE_CHARS - criteria.length;
	if (room <= 3) {
		const whole = taskText(task);
		return `${whole.slice(0, MAX_THREAD_GOAL_OBJECTIVE_CHARS - 3)}...`;
	}
	return `${task.brief.length > room ? `${task.brief.slice(0, room - 3)}...` : task.brief}${criteria}`;
}

/**
 * What a queue task's subagent keeps of the options its parent chose for it at `rlm.run`: everything but an autonomous
 * mode and a goal, which are the attempt's own. The task's model, lessons, accounting and sandbox are set over these.
 */
function subagentOwnOptions(options: AgentSessionCreationOptions): AgentSessionCreationOptions {
	const { autonomous: _autonomous, initialGoal: _initialGoal, ...own } = options;
	return own;
}

export function buildAttemptPrompt(
	request: RunRequest,
	resuming: boolean,
	resume?: ResumeNote,
	options: { canAskDecider?: boolean; rules?: readonly string[] } = {},
): string {
	const { task, attempt } = request;
	const rules = personRulesText(options.rules ?? []);
	if (resuming) {
		const opening = resume
			? describeResume(request, resume)
			: `Attempt ${attempt} of ${task.maxAttempts} for this task.`;
		return [opening, retryText(request), acceptanceText(request), RULES].filter(Boolean).join("\n\n");
	}

	return [
		UNATTENDED,
		requestText(request),
		`<task>\n${taskText(task)}\n</task>`,
		passedOverText(request),
		worktreeText(request),
		retryText(request),
		acceptanceText(request),
		// D-92: a task the adapter gave a checked plan plans first. Only its first prompt says so: a later session of the
		// task resumes the one that made the plan.
		task.adaptation?.plan === "checked" ? checkedPlanText(options.canAskDecider === true) : "",
		rules,
		`${RULES} ${BLOCKED_RULE}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

/**
 * The person's rules for the repository (first-run fixes, 30 Oct 2026): the `never` list of `.relay/config.toml`, which
 * first run writes and leaves uncommitted. Tasks start from the last commit, so the file is read from the working tree
 * at each attempt's start, as the queue reads `.relay/blueprint.yaml`, and the worker is told the rules here. Nothing
 * when there are none.
 */
export function personRulesText(rules: readonly string[]): string {
	if (rules.length === 0) return "";
	return `The person's rules for this repository (.relay/config.toml) say never: ${rules.join("; ")}. Do not do what they rule out. If the task cannot be done without it, write BLOCKED.md naming the rule, and stop.`;
}

/**
 * What a task the adapter gave a checked plan is told (D-92): write the plan first, check it, then follow it. With a
 * Decider, the check is one `ask_decider` question, one of the attempt's design consults (D-48).
 */
export function checkedPlanText(canAskDecider: boolean): string {
	const check = canAskDecider
		? "Then ask the Decider with ask_decider whether the plan does what the task asks, and change it as the Decider says."
		: "Then check the plan against every done-criterion yourself, and change it where one would not hold.";
	return `Plan first. Before you change any file, write your plan: the files you will change, the steps in order, and how you will show each done-criterion holds. ${check} Only then make the changes, following the plan.`;
}

/**
 * Tells a planned task that the task of its plan it was to build on was parked, so its branch starts without that
 * task's changes (D-74).
 */
function passedOverText({ passedOver }: RunRequest): string {
	if (!passedOver?.length) {
		return "";
	}
	const names = passedOver.map((task) => `${task.id} "${task.title}"`);
	const one = names.length === 1;
	const which = one ? `task ${names[0]}, which was` : `tasks ${names.join(" and ")}, which were`;
	const its = one ? "its" : "their";
	return `This task was planned to build on ${which} parked without being finished. ${one ? "Its" : "Their"} changes are not in your branch. Do only this task's part, on the code as it is. If this task cannot be done without ${its} changes, write BLOCKED.md saying which of them it needs, and stop.`;
}

/** The first prompt of a fresh session, for an attempt whose session was stuck (D-43). */
export function buildHandoffPrompt(request: RunRequest, note: HandoffNote): string {
	const { task } = request;
	return [
		UNATTENDED,
		`An earlier session of this attempt got stuck (${note.finding.detail}) and was stopped. This is a fresh session in the same worktree, and the ${note.turns} turns it used count against this attempt's ${task.budgets.turns}.`,
		requestText(request),
		`<task>\n${taskText(task)}\n</task>`,
		passedOverText(request),
		`Asked whether the task can still be finished, ${note.answer.by ?? "the model"} said: ${note.answer.reason}${note.answer.nextStep ? ` Suggested next step: ${note.answer.nextStep}` : ""}`,
		`Uncommitted changes the earlier session left in the worktree:\n${note.worktreeChanges}`,
		`Its last turns:\n${formatRecentTurns(note.recentTurns)}`,
		worktreeText(request),
		retryText(request),
		acceptanceText(request),
		`${RULES} ${BLOCKED_RULE}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

/**
 * The whole request a planned task came from (D-47), since its brief is the Decider's summary of one part of it and
 * leaves out details the request states exactly. Nothing for a task added without a plan, or whose brief is the request.
 */
function requestText({ planRequest, task }: RunRequest): string {
	const whole = planRequest?.trim();
	if (!whole || whole === task.brief.trim()) {
		return "";
	}
	return `This task is one part of the request below. Do only this task's part, and where the request states exact behaviour, wording, formats or examples for it, follow the request exactly.\n<request>\n${whole}\n</request>`;
}

function worktreeText({ cwd, task }: RunRequest): string {
	return `Work only in ${cwd}. It is an isolated git worktree on branch ${task.branch}. Do not push; the supervisor commits your work and publishes it once verification passes.`;
}

function acceptanceText({ gates, task }: Pick<RunRequest, "gates" | "task">): string {
	if (isSetUpTask(task)) {
		// D-84: a new project's set-up task has no checks to meet yet; making the first one is the task.
		return "When you stop, the supervisor commits the worktree and runs Relay's setup on that commit, in a clean checkout. It accepts the task only when setup finds a test command that passes there, with at least one test passing: the test script of package.json, or the stack's own. Files git ignores are not in that checkout, so the tests must not depend on them.";
	}
	const gateList = gates.map((gate) => `- \`${gate}\``).join("\n");
	return `When you stop, the supervisor commits the worktree and accepts the task only when every one of these commands exits 0 in a clean checkout of that commit:\n${gateList}\nFiles git ignores are not in that checkout, so the commands must not depend on them.`;
}

/** The narrower brief of a second attempt (D-11): the failing command, what has changed, and to change only what it needs. */
function retryText(request: RunRequest): string {
	const { attempt, retry } = request;
	if (!retry) {
		return "";
	}
	if (retry.blockedNoteRemoved) {
		// D-74: the first attempt said it was blocked. This one is told what BLOCKED.md is for, not to change less.
		return [
			`Attempt ${attempt - 1} reported it was blocked:`,
			"<failure>",
			retry.failure,
			"</failure>",
			"",
			blockedRetryText(request),
		].join("\n");
	}
	return [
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
	].join("\n");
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

/** A consult's direction as the answer to whether a stuck task can still be finished (D-43, D-48). */
function viabilityFrom(answer: ConsultAnswer): ViabilityAnswer {
	switch (answer.direction) {
		case "continue":
			return {
				viable: true,
				reason: "it can, carrying on as it was",
				by: "the Decider",
				...(answer.instructions ? { nextStep: answer.instructions } : {}),
			};
		case "change_approach":
			return {
				viable: true,
				reason: "it can, with a change of approach",
				by: "the Decider",
				nextStep: answer.instructions,
			};
		case "split":
			return { viable: false, reason: `the task should be split: ${answer.instructions}`, by: "the Decider" };
		case "escalate":
			return { viable: false, reason: `a person must decide: ${answer.instructions}`, by: "the Decider" };
	}
}

/** The providerErrorType of a Claude plan call refused because another process holds the session's lock (S9). */
export const CLAUDE_PLAN_SESSION_LOCKED = "claude_plan_session_locked";

/** What reports say stopped a run on CLAUDE_PLAN_SESSION_LOCKED, instead of a provider's usage limit. */
export const CLAUDE_PLAN_SESSION_LOCKED_WHAT = "this task's Claude plan session is open in another Relay process";

/**
 * The last model call's failure, when the session ended on one. A provider's usage limit is named as such, since the
 * session has already waited for it as long as it would (see `AgentSession`).
 */
/**
 * The gateway's refusal behind the session's last reply, when it failed on one (D-118): the last assistant message is
 * an error, and its words or diagnostics carry `{ "code": … }`.
 */
export function lastGatewayRefusal(
	messages: readonly {
		role: string;
		stopReason?: string;
		errorMessage?: string;
		diagnostics?: readonly { type: string; details?: Record<string, unknown> }[];
	}[],
): ReturnType<typeof gatewayRefusalOf> {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		if (message.stopReason !== "error") return undefined;
		return gatewayRefusalOf(message);
	}
	return undefined;
}

export function lastModelFailure(
	messages: readonly {
		role: string;
		stopReason?: string;
		errorMessage?: string;
		diagnostics?: readonly { type: string; details?: Record<string, unknown> }[];
	}[],
): { error: string; providerLimit?: ProviderLimit } | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") {
			continue;
		}
		if (message.stopReason !== "error" && message.stopReason !== "aborted") {
			return undefined;
		}
		const error = message.errorMessage ?? `the agent stopped with ${message.stopReason}`;
		const failure = message.diagnostics?.find((diagnostic) => diagnostic.type === "provider_stream_failure")?.details;
		if (message.stopReason === "error" && failure?.providerErrorType === CLAUDE_PLAN_SESSION_LOCKED) {
			// Another Relay process holds this task's Claude plan session: not now, and not the task's fault.
			return {
				error,
				providerLimit: {
					message: error,
					what: CLAUDE_PLAN_SESSION_LOCKED_WHAT,
					nextStep: `Close that Relay session, or let it finish, then run \`${APP_NAME} queue run\` again`,
				},
			};
		}
		// D-117: a Relay models error that no wait lifts (credits, a plan's tier, the task's limit) stops the run, work kept.
		const relayLimit = message.stopReason === "error" ? relayModelsLimit(failure, error) : undefined;
		if (relayLimit) return { error, providerLimit: relayLimit };
		if (message.stopReason !== "error" || failure?.kind !== "quota") {
			return { error };
		}
		const retryAt = typeof failure.retryAt === "number" ? failure.retryAt : undefined;
		return { error, providerLimit: { message: error, ...(retryAt === undefined ? {} : { retryAt }) } };
	}
	return undefined;
}

function personSays(text: string): string {
	return `A person watching the run says: ${text}`;
}

/** The budgets held to the ceilings: the lower of each, and the spend ceiling for a task without a spend budget. */
function clampToCeilings(budgets: Task["budgets"], ceilings: { turns?: number; usd?: number }): Task["budgets"] {
	const turns = ceilings.turns === undefined ? budgets.turns : Math.min(budgets.turns, ceilings.turns);
	const usd = ceilings.usd === undefined ? budgets.usd : Math.min(budgets.usd ?? ceilings.usd, ceilings.usd);
	return { turns, ...(usd === undefined ? {} : { usd }) };
}

async function settle(pending: Promise<void>[]): Promise<void> {
	while (pending.length > 0) {
		await Promise.allSettled(pending.splice(0));
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sameWorktree(left: WorktreeState, right: WorktreeState): boolean {
	return left.head === right.head && left.changes === right.changes;
}

function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}

/** How a turn's message ended, when it is the model's. */
function stopReasonOf(message: { role: string }): string | undefined {
	return message.role === "assistant" ? (message as AssistantMessage).stopReason : undefined;
}

/**
 * Why the request check could not be used, in words for the person reading the log (24 Nov 2026): a customer read "its
 * answer failed the check twice: The answer holds no JSON object." The model's malformed answer is Relay's problem, and
 * the task is still held to Relay's other checks.
 */
export function requestCheckErrorWords(error: string): string {
	return /JSON|failed the check|could not be read|schema/iu.test(error)
		? "its model did not answer in a form Relay could read; the task is still held to Relay's other checks"
		: error;
}
