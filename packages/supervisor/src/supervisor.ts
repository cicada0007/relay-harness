import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { assignLearningArm } from "./ablation.js";
import { adaptable, describeAdaptation } from "./adaptation.js";
import {
	type BlueprintScope,
	type BlueprintService,
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	JUNIT_DIR,
} from "./blueprint.js";
import {
	BROWSER_RESULTS_DIR,
	type CheckFileKind,
	type CheckResult,
	type CheckRunner,
	LOCAL_CHECKS,
	LocalCheckRunner,
	type RunnerKind,
	type RunnerUse,
	type SandboxUse,
} from "./checks.js";
import type { RunReview, TaskReview } from "./consult.js";
import type { DependencyCache } from "./dependency-cache.js";
import type { RunEventLog } from "./events.js";
import { ranNoTests } from "./failing-tests.js";
import { hasOwnGate, taskCommands } from "./fix-command.js";
import { type GateReport, type GateRun, runEnding, runGates } from "./gates.js";
import {
	changedFilesBetween,
	changedFilesSince,
	checkoutBranchAtHead,
	commitAll,
	commitFiles,
	type DiffSize,
	diffBetween,
	diffSizeBetween,
	ensureWorktree,
	excludeFromCommits,
	fileChangesBetween,
	filesSetupLeft,
	headCommit,
	MergeConflictError,
	mergeBase,
	mergeCommitOf,
	removeWorktree,
} from "./git.js";
import { readPlanRecord } from "./plans.js";
import { collectReport, type PendingAttempt, parseEventLog } from "./report/collect.js";
import { shortTitle, TASK_REPORTS_DIR, taskReportPath } from "./report/format.js";
import { parseJUnit, totalsOf } from "./report/junit.js";
import type { LearningEntry } from "./report/model.js";
import { renderReport } from "./report/render.js";
import { checkScope, describeScopeViolations } from "./scope.js";
import type { DockerRunner } from "./services.js";
import {
	bringsChecks,
	buildsOnSetUp,
	checkSetUp,
	isSetUpTask,
	SET_UP_PARKED_REASON,
	type SetUpOptions,
	setUpChecksFor,
	setUpTaskOf,
	withSetUpChecks,
} from "./set-up-task.js";
import {
	type BranchPass,
	formatSetupStep,
	isVerified,
	readSetupRecord,
	recordBranchPass,
	SETUP_RECORD_FILE,
	type SetupStep,
	updateSetupRecord,
} from "./setup.js";
import { commandToFix, type QueueStore, upstreamsOf } from "./store.js";
import { addTokens, NO_TOKENS, tokensBeyond } from "./tokens.js";
import {
	type AttemptOutcome,
	type AttemptRecord,
	type CollectedTests,
	type FinalChecker,
	type FinalCheckInput,
	type GateResult,
	isPartlyProven,
	type ProviderLimit,
	type PublishContext,
	type PullRequestRef,
	type ReleasePinning,
	type RequirementsProof,
	type ResumedUsage,
	type RetryBrief,
	type ReviewOutcome,
	type RunResult,
	type RunReviewInput,
	type SetUpChecks,
	type StuckReport,
	type Task,
	type TaskAdaptation,
	type TaskAdapter,
	type TaskEvent,
	type TaskPublisher,
	type TaskRelease,
	type TaskReviewer,
	type TaskRouter,
	type TaskRunner,
	type TaskStop,
	type TokenBuckets,
	type UnprovenRequirement,
} from "./types.js";
import { branchBaseOf, type TaskBase, taskBase } from "./upstreams.js";
import { andList, outcomeWord, tryWord } from "./words.js";

const DEFAULT_GATE_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_HISTORY_DETAIL_CHARS = 2000;
/** How much of a task's diff the Decider reads when it reviews the task, and of all the run's diffs for the run (D-49). */
const TASK_REVIEW_DIFF_CHARS = 60_000;
const RUN_REVIEW_DIFF_CHARS = 120_000;
const DEFAULT_SCOPE: BlueprintScope = { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };

/** The note an agent leaves at the root of its worktree when something outside the worktree blocks it (D-38). */
export const BLOCKED_NOTE = "BLOCKED.md";

/**
 * How a BLOCKED.md the runner wrote with the Decider's words begins after its heading (D-48). The Decider sent the task
 * to a person or said to split it, so the task is parked at once, never tried again (D-74).
 */
export const DECIDER_BLOCKED_NOTE_OPENING = "The Decider, consulted because";

/** The blueprint's commands and scope, as the supervisor applies them. */
export interface QueueCommands {
	/** Once per new worktree, and first in every clean checkout. */
	initialize: string[];
	/** Before every attempt, and in every clean checkout after initialize. */
	maintenance: string[];
	/** test, lint and build, in that order. A task is verified only when all of them exit 0. */
	gates: string[];
	/** Where the commands run, relative to the repository root. */
	workingDirectory?: string;
	/** Which files a task may change (D-10). Absent means the default scope. */
	scope?: BlueprintScope;
	/** The JUnit file or folder each gate command writes, relative to the working directory (D-45). */
	junit?: Readonly<Record<string, string>>;
	/** The gates the blueprint lists under `test`. The report asks only these for JUnit output. */
	tests?: readonly string[];
	/**
	 * The services the test gates need, started in the clean checkout before them and brought down after (REPO-08). A
	 * run leaves them out when Docker is not here, and the test commands out of its gates with them.
	 */
	services?: readonly BlueprintService[];
	/**
	 * E6 (D-99's amendment of 30 Oct 2026): the tests the blueprint allows to fail (`allowed_failures`), each a test's
	 * name or part of it. A gate whose every failed test is one of them passes, and its run says which. Absent or empty,
	 * every gate must exit 0, as before.
	 */
	allowedFailures?: readonly string[];
	/**
	 * D-121: the test gates whose tests fail on the base already, because no command passes there, with the base they
	 * fail on. A task is still verified only when they pass; a failure of one says the tests were failing before the task.
	 */
	failingOnBase?: { base: string; commands: readonly string[] };
}

export interface SupervisorOptions {
	repo: string;
	store: QueueStore;
	runner: TaskRunner;
	/** Fixes each task's worker model before its first attempt (D-46). Without one, tasks run on the runner's model. */
	router?: TaskRouter;
	/** Reviews each verified task, and the run once it ends, with the Decider (D-49). */
	reviewer?: TaskReviewer;
	/**
	 * D-115 (17 Nov 2026): checks the combined result of each planned request this run finished against the whole
	 * request, once, before the final summary. Without one, the summary has the tasks' own verdicts only.
	 */
	finalChecker?: FinalChecker;
	/** Where verification runs (D-50). Without one, in a clean checkout beside the queue. */
	checkRunner?: CheckRunner;
	/** Starts and stops the services of checks run in a clean checkout beside the queue (REPO-08). Tests replace it. */
	docker?: DockerRunner;
	/**
	 * Stands in for `initialize` in a new task worktree when the same install is kept, and keeps what `initialize` left
	 * when it is not (REPO-10). Verification's clean checkout never uses it: it proves the commit installs on its own.
	 */
	dependencyCache?: DependencyCache;
	/**
	 * The runner prepares each attempt where its agent works (D-89: a queue task's E2B sandbox, made from a template
	 * where `initialize` already ran, runs `maintenance` itself). Relay then runs neither in the task's worktree here.
	 */
	runnerPrepares?: boolean;
	commands: QueueCommands;
	worktreesDir: string;
	/** `owner/name` on GitHub, so a task report refers to an issue in the same repository as `#n`. */
	fullName?: string;
	/** Receives every run and task state change. */
	events?: RunEventLog;
	/** Also told about every task state change, for example to record it in the task's session. Failures are logged, never fatal. */
	onTaskEvent?: (task: Task, event: TaskEvent) => Promise<void> | void;
	concurrency?: number;
	/**
	 * Tasks whose agent runs one at a time whatever the concurrency, such as tasks on a subscription plan whose limits
	 * assume one person's use. Asked once a task is routed; the rest of an attempt (worktree, gates) still overlaps.
	 */
	runsAlone?: (task: Task) => boolean;
	/** Epoch ms after which no new attempt starts. Running attempts finish. */
	deadline?: number;
	/** Model spend in US dollars after which no new attempt starts. Running attempts finish. */
	spendCapUsd?: number;
	gateTimeoutMs?: number;
	/** Wall clock for one agent run. A run still going then is stopped, and the attempt counts as failed. */
	attemptTimeoutMs?: number;
	/** Extra environment for the blueprint's commands. */
	env?: Record<string, string>;
	/** Pushes verified tasks and opens pull requests. A failure is recorded and never undoes a verified task. */
	publisher?: TaskPublisher;
	/** What refine wrote in a task's session during the run, for the task's report (D-44). */
	readLearning?: (task: Task) => Promise<LearningEntry[]>;
	/**
	 * Runs the standing learning ablation (TEAM-15, DASHBOARD §6): each task is put in one of the three learning arms,
	 * deterministically from its id. Off unless a policy turns it on, and then every task runs with learning on.
	 */
	learningAblation?: boolean;
	/**
	 * A new project's set-up task (D-84), while its switch is on: it is checked by Relay's setup on its commit, the tasks
	 * built on it with what setup found there, and on a fresh project it runs with no gate. Absent, a set-up task is a
	 * task like any other.
	 */
	setUp?: SetUpOptions;
	/**
	 * Pins each task to the Relay release and lessons it started with (D-88), and checks every later attempt against
	 * the pin. While it is not enforced, the pins and any mismatch are only recorded on the task.
	 */
	release?: ReleasePinning;
	/**
	 * Fits each task before its first attempt (D-92): its tier and model, a single run or a checked plan, how deep its
	 * sub-agents may go and which optional checks run. Asked after routing and before the release pin, so the pin names
	 * the model the task works on. Only while the adapter's switch is on; without one, a task runs as routed.
	 */
	adapter?: TaskAdapter;
	/**
	 * Asked before each claim whether the run may start another task. A returned reason, such as a daily spending
	 * ceiling that has been reached, stops the run from claiming; attempts already running finish.
	 */
	beforeClaim?: () => Promise<string | undefined>;
	signal?: AbortSignal;
	log?: (line: string) => void;
	/** `relay queue run --verbose`: the log also says each task's tier and routing row, and where its files are. */
	verbose?: boolean;
}

/** Why a run stopped claiming tasks. */
export type StopReason = "drained" | "until" | "spend_cap" | "stopped" | "provider_limit" | "paused" | "ceiling";

export interface SupervisorSummary {
	verified: number;
	parked: number;
	retried: number;
	interrupted: number;
	/** Attempts a person cancelled through the control channel. Their tasks are removed. */
	cancelled?: number;
	/**
	 * Attempts a person paused through the control channel (DASH-10). Each is also counted as interrupted: its task went
	 * back to the queue, and the next run resumes its session.
	 */
	paused?: number;
	/** What this run's attempts spent on models, in US dollars. */
	costUsd: number;
	stopReason: StopReason;
	/** The usage limit that stopped the run, when one did. */
	providerLimit?: ProviderLimit;
	/** The spending ceiling that stopped the run, when one did, as `beforeClaim` described it. */
	ceiling?: string;
	/**
	 * D-115 (17 Nov 2026): of `verified`, the tasks with a requirement their own checks marked "not met". Their changes
	 * are kept; the run does not call them done.
	 */
	partlyProven?: number;
	/**
	 * D-115: the requirements of every task this run verified, as Relay's own checks left them: how many were proven,
	 * and each one that was not, with its task and why. Absent when no task's attempt was checked for requirements.
	 */
	requirements?: { proven: number; total: number; unproven: Array<UnprovenRequirement & { taskId: string }> };
	/** D-115: the final check of each planned request's combined result, one entry a request. */
	finalChecks?: FinalCheckResult[];
}

/** D-115: one request's final check, as the run's summary keeps it. */
export interface FinalCheckResult {
	planId: string;
	/** The request's first line, to name it. */
	request: string;
	/** The details the check judged: how many it found met, and how many there were. */
	met: number;
	total: number;
	/** The details it found not met, with what the combined result does instead. */
	unmet: Array<{ requirement: string; problem: string }>;
	/** How many it could not judge either way. */
	unsure: number;
	/** The plan's tasks that handed nothing over, so their part of the request is not in the result. */
	setAside: string[];
	/** Why the check could not be used, when it could not. */
	note?: string;
}

class PreparationFailed extends Error {
	constructor(
		readonly stage: "initialize" | "maintenance",
		readonly report: GateReport,
	) {
		super(`Setting up the task's branch failed during ${stage}.\n\n${describeFailedRun(report)}`);
	}

	get command(): string | undefined {
		return this.report.runs.at(-1)?.command;
	}
}

export async function runSupervisor(options: SupervisorOptions): Promise<SupervisorSummary> {
	const log = options.log ?? (() => {});
	if (options.commands.gates.length === 0) {
		await checkGatelessRun(options, log);
	}
	const summary: SupervisorSummary = {
		verified: 0,
		parked: 0,
		retried: 0,
		interrupted: 0,
		costUsd: 0,
		stopReason: "drained",
	};
	// D-45: JUnit output the gates write, in a task's worktree as in a clean checkout, never lands in a commit.
	// D-51: nor do the traces, screenshots and videos browser tests leave.
	for (const dir of [JUNIT_DIR, BROWSER_RESULTS_DIR]) {
		await excludeFromCommits(options.repo, `/${dir}/`).catch((error: unknown) => {
			log(`could not keep ${dir} out of commits: ${errorMessage(error)}`);
		});
	}
	const recovered = await options.store.recoverInterrupted();
	for (const task of recovered.requeued) {
		log(`${task.id} back in the queue: a previous run stopped mid-attempt`);
		await emit(options, log, task, { type: "task.requeued", reason: "a previous run stopped mid-attempt" });
	}
	for (const task of recovered.parked) {
		// D-41: runs kept stopping during this attempt, so it no longer holds the queue.
		summary.parked++;
		await commitRecoveredTaskReport(task, options, log);
		log(`${task.id} set aside: ${task.parkedReason}`);
		await emit(options, log, task, { type: "task.parked", reason: task.parkedReason });
	}
	const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 1));
	const worked: string[] = [];
	const alone = new SoloLane();
	await Promise.all(Array.from({ length: concurrency }, () => work(options, summary, log, worked, alone)));
	// D-115: what the run proved, from its tasks' own verdicts, then one check of each finished request's whole result.
	await sumRequirements(options, summary, log, worked);
	await finalCheckRun(options, summary, log, worked);
	await reviewRun(options, summary, log, worked);
	if (options.signal?.aborted) {
		summary.stopReason = "stopped";
	}
	return summary;
}

/**
 * A RUN WITH NO GATE (REPO-12).
 *
 * With no command verified on this machine, the gates could verify no task, so none is claimed, except a task chosen to
 * fix a failing setup command: that command is its own gate (fix-command.ts). That is how a repository whose only test
 * command failed at setup gets it repaired. Every other task is refused as before, and stays queued for a run that has
 * a gate. With no such task there is nothing to run, and the run does not start.
 *
 * D-84: on a new project, its set-up task runs too, checked by Relay's setup on its commit, and so do the tasks built on
 * it once it is verified, checked with what setup found there.
 */
async function checkGatelessRun(options: SupervisorOptions, log: (line: string) => void): Promise<void> {
	const queue = await options.store.read();
	const { tasks } = queue;
	const brings = (task: Task) => bringsChecks(task, queue, options.setUp);
	// A running one is an attempt a stopped run left, which this run puts back in the queue first.
	const own = tasks.filter((task) => (task.status === "queued" || task.status === "running") && brings(task));
	if (own.length === 0) {
		const setUp = options.setUp ? setUpTaskOf(queue) : undefined;
		if (setUp?.status === "parked") {
			throw new Error(
				`${SET_UP_PARKED_REASON}, so nothing after it can be checked yet. Send ${setUp.id} back with \`relay queue retry ${setUp.id}\` and run the queue again.`,
			);
		}
		throw new Error(
			"The blueprint has no test, lint or build command, so no task could be verified. Add at least one to .relay/blueprint.yaml.",
		);
	}
	// A task built on a set-up task waits for that task, not for a check: it runs once that task is verified.
	const waiting = tasks.filter(
		(task) => task.status === "queued" && !brings(task) && !(options.setUp && buildsOnSetUp(queue, task)),
	).length;
	const others =
		waiting > 0
			? `; ${waiting === 1 ? "1 other task waits" : `${waiting} other tasks wait`} in the queue for a check`
			: "";
	const fixing = own.filter((task) => hasOwnGate(task));
	if (fixing.length === own.length) {
		log(
			`no test, lint or build command is a check on this machine, so only ${own.length === 1 ? "the task" : "tasks"} chosen to fix a failing command ${own.length === 1 ? "runs" : "run"}, each verified by that command${others}`,
		);
		return;
	}
	const setUp = own.find((task) => isSetUpTask(task));
	log(
		setUp
			? `the project has nothing to check yet, so ${setUp.id} sets it up first: it is verified once Relay's setup finds a test command that passes on its commit, and the tasks built on it are checked with what setup finds there${others}`
			: `no test, lint or build command is a check on this machine, so only the tasks built on the project's set-up task run, each checked with what Relay's setup found on its branch${others}`,
	);
}

/** One agent run at a time for the tasks `runsAlone` picks; the others never wait on it. */
class SoloLane {
	private tail: Promise<void> = Promise.resolve();

	async run<T>(job: () => Promise<T>): Promise<T> {
		const previous = this.tail;
		let release = () => {};
		this.tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await job();
		} finally {
			release();
		}
	}
}

async function work(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	worked: string[],
	alone: SoloLane,
) {
	while (!options.signal?.aborted) {
		if (summary.stopReason === "provider_limit") {
			return;
		}
		if (options.deadline !== undefined && Date.now() >= options.deadline) {
			summary.stopReason = "until";
			return;
		}
		if (options.spendCapUsd !== undefined && summary.costUsd >= options.spendCapUsd) {
			summary.stopReason = "spend_cap";
			return;
		}
		const ceiling = await ceilingReached(options, log);
		if (ceiling !== undefined) {
			summary.stopReason = "ceiling";
			summary.ceiling = ceiling;
			return;
		}
		// REPO-12, D-84: with no gate, only a task that brings its own can be verified, so only such a task is taken.
		const claim = await options.store.claimNext(
			Date.now(),
			options.commands.gates.length === 0 ? (task, queue) => bringsChecks(task, queue, options.setUp) : undefined,
		);
		if (claim.paused) {
			summary.stopReason = "paused";
			return;
		}
		for (const parked of claim.parked) {
			summary.parked++;
			log(`${parked.id} set aside: ${parked.parkedReason}`);
			await emit(options, log, parked, { type: "task.parked", reason: parked.parkedReason });
		}
		for (const rebased of claim.rebased) {
			// D-74: the plan's task it was to build on was parked, so it builds on the one before that, or on the base.
			const passedOver = rebased.passedOver?.at(-1) ?? "its upstream";
			const upstreams = upstreamsOf(rebased);
			const builds = upstreams.length > 0 ? andList(upstreams) : "the queue's base";
			log(`${rebased.id} builds on ${builds} instead: ${passedOver} was set aside`);
			await emit(options, log, rebased, {
				type: "task.rebased",
				passedOver,
				// D-97: one upstream is a string, as the event always had it; several are a list.
				...(rebased.dependsOn ? { dependsOn: rebased.dependsOn } : {}),
			});
		}
		if (!claim.task) {
			return;
		}
		if (!worked.includes(claim.task.id)) {
			worked.push(claim.task.id);
		}
		await runAttempt(claim.task, options, summary, log, alone);
	}
}

async function runAttempt(
	claimed: Task,
	runOptions: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	alone: SoloLane,
): Promise<void> {
	const queue = await runOptions.store.read();
	// REPO-12: a task chosen to fix a failing setup command is verified by that command as well as the gates, and its
	// agent is told so. D-84: a task built on a new project's set-up task is checked with what Relay's setup found on
	// that task's commit. Everything else this attempt does is the run's own.
	const commands = taskCommands(
		runOptions.setUp ? withSetUpChecks(runOptions.commands, setUpChecksFor(queue, claimed)) : runOptions.commands,
		claimed,
	);
	const options = commands === runOptions.commands ? runOptions : { ...runOptions, commands };
	const { store, signal } = options;
	let task = claimed;
	// D-12, D-97: the queue's base, its upstream's branch, or a commit merging its upstreams' branches.
	const start = taskBase(queue, task);
	let base = start.ref ?? queue.baseBranch;
	const attempt = task.attempts + 1;
	const startedAt = Date.now();
	const worktree = join(options.worktreesDir, task.id);
	const commandOptions = { timeoutMs: options.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS, signal, env: options.env };
	let costUsd: number | undefined;
	let tokens: TokenBuckets | undefined;
	let turns: number | undefined;
	let budget: AttemptRecord["budget"];
	let diff: DiffSize | undefined;
	const record = (outcome: AttemptOutcome, extra: Partial<AttemptRecord> = {}): AttemptRecord => ({
		attempt,
		startedAt,
		finishedAt: Date.now(),
		outcome,
		...(costUsd === undefined ? {} : { costUsd }),
		...(tokens === undefined ? {} : { tokens }),
		...(turns === undefined ? {} : { turns }),
		...(budget ? { budget } : {}),
		...(diff ? { diff } : {}),
		...extra,
		...(extra.detail === undefined ? {} : { detail: historyDetail(extra.detail) }),
	});

	log(`${task.id} ${tryWord(attempt)} started on ${task.branch} from ${start.words}`);
	await emit(options, log, task, {
		type: "attempt.started",
		attempt,
		branch: task.branch,
		base: start.words,
		...(task.route ? { model: task.route.model, tier: task.route.tier } : {}),
		// DASH-11: the session the attempt goes on with, when the task has one (a retry, or an attempt a stopped run cut
		// short, resumes it). A first attempt's is named by `attempt.session` once the runner starts it. A local path, as
		// `attempt.session`'s is: it stays in the run's log.
		...(task.sessionFile ? { sessionFile: task.sessionFile } : {}),
	});

	let outcome: AttemptOutcome;
	let failure: string;
	let failingCommand: string | undefined;
	/** E6: the attempt's structured stop, when its runner gave one, and whether another try could change it. */
	let runStop: { stop: TaskStop; final: boolean } | undefined;
	let gates: GateResult[] | undefined;
	let commit: string | undefined;
	let changedFiles: string[] | undefined;
	/** D-74: the agent's first report that it is blocked, which gets the task's next attempt instead of parking it. */
	let blockedRetry = false;
	try {
		// TEAM-15: the arm this task's learning runs in, fixed before its first attempt and never rolled again, so a
		// retry or an attempt a stopped run resumes counts in the arm the task started in. It is set whether or not a
		// router is configured: the ablation covers the whole task stream, and routing is optional.
		if (options.learningAblation && task.learningArm === undefined) {
			task = await options.store.update(task.id, (current) => {
				current.learningArm ??= assignLearningArm(current.id);
			});
		}
		if (options.router && !task.route) {
			task = await routeTask(task, options.router, options, summary, log);
			signal?.throwIfAborted();
		}
		// D-92: after routing, so the adapter starts from the table's choice, and before the pin, so the pin names the
		// model the task works on. Once, before the task starts: an attempt, a session or a pin keeps what it had.
		if (options.adapter && adaptable(task)) {
			task = await adaptTask(task, options.adapter, options, log);
			signal?.throwIfAborted();
		}
		// D-88: after routing, so the pin names the task's model and the lessons of its learning arm.
		if (options.release) {
			const pinned = await pinRelease(task, attempt, options.release, options, log);
			if (typeof pinned === "string") {
				await holdForRelease(options, summary, log, task, record("interrupted", { detail: pinned }), pinned);
				return;
			}
			task = pinned;
		}
		if (start.toMerge) {
			const merged = await mergeUpstreams(options, task, start.toMerge, log);
			if (merged === undefined) {
				await parkUnmergeable(options, summary, log, task, record("error", { detail: UNMERGEABLE_DETAIL }), start);
				return;
			}
			task = merged;
			base = merged.mergedBase ?? base;
		}
		const created = await ensureWorktree(options.repo, worktree, task.branch, base);
		const workDir = commandDir(worktree, commands.workingDirectory);
		// Whether this attempt set the worktree up: only then is everything uncommitted in it setup's, not an agent's.
		const settingUp = !options.runnerPrepares && commands.initialize.length > 0 && (created || !task.initialized);
		if (settingUp) {
			// REPO-10: only a worktree just made is offered the cache; one an earlier attempt left may hold anything.
			const cacheKey = created ? await dependencyCacheKey(options, worktree, commands, log) : undefined;
			const restored = cacheKey ? await restoreDependencies(options, cacheKey, worktree, task, log) : false;
			if (!restored) {
				log(`${task.id} setting up its branch`);
				const report = await runGates(commands.initialize, workDir, commandOptions);
				signal?.throwIfAborted();
				if (!report.passed) {
					throw new PreparationFailed("initialize", report);
				}
				// Kept only from a worktree of the queue's own base: a task's branch holds files an agent wrote.
				if (cacheKey && start.fromQueueBase) {
					await keepDependencies(options, cacheKey, worktree, base, task, log);
				}
			}
			await store.update(task.id, (current) => {
				current.initialized = true;
			});
		}
		if (!options.runnerPrepares && commands.maintenance.length > 0) {
			const report = await runGates(commands.maintenance, workDir, commandOptions);
			signal?.throwIfAborted();
			if (!report.passed) {
				throw new PreparationFailed("maintenance", report);
			}
		}
		// What setup left in the worktree (a lockfile npm install wrote) stays out of the task's commit and its count.
		const setupLeft = settingUp ? await filesSetupLeft(worktree).catch(() => undefined) : undefined;
		const retry = attempt > 1 ? await retryBrief(worktree, base, task) : undefined;
		const run = () =>
			runAgent(
				task,
				attempt,
				worktree,
				base,
				retry,
				options,
				(spent, used) => {
					costUsd = spent;
					tokens = used;
					summary.costUsd += spent;
				},
				(spent) => {
					summary.costUsd += spent;
				},
			);
		const result = options.runsAlone?.(task) ? await alone.run(run) : await run();
		signal?.throwIfAborted();
		turns = result.turns;
		budget = result.budget;
		if (result.resumed) {
			// D-42: a run that died left no record of what it used, but its checkpoint did. This record takes the part no
			// earlier record of the attempt holds.
			const unrecorded = unrecordedUsage(task, attempt, result.resumed);
			costUsd = (costUsd ?? 0) + unrecorded.costUsd;
			turns = (turns ?? 0) + unrecorded.turns;
			// DASH-07: a checkpoint written before tokens were recorded leaves the record's tokens unknown, not short.
			tokens = unrecorded.tokens ? addTokens(tokens ?? NO_TOKENS, unrecorded.tokens) : undefined;
		}
		if (result.cancelled !== undefined) {
			await finishCancelled(
				options,
				summary,
				log,
				task,
				result.cancelled,
				record("interrupted", {
					detail: result.cancelled ? `cancelled by a person: ${result.cancelled}` : "cancelled by a person",
				}),
				worktree,
			);
			return;
		}
		if (result.paused !== undefined) {
			await holdPaused(
				options,
				summary,
				log,
				task,
				result.paused,
				record("interrupted", {
					detail: result.paused ? `paused by a person: ${result.paused}` : "paused by a person",
				}),
			);
			return;
		}
		if (result.providerLimit) {
			await holdForProviderLimit(
				options,
				summary,
				log,
				task,
				result.providerLimit,
				record("interrupted", {
					detail: `${result.providerLimit.what ?? "the model provider's usage limit"}: ${result.providerLimit.message}`,
				}),
			);
			return;
		}
		if (result.stop) runStop = { stop: result.stop, final: result.stopNow === true };
		if (result.error) {
			outcome = "error";
			failure = `The agent run failed: ${result.error}`;
		} else {
			if (result.stoppedAtTurnBudget) {
				log(`${task.id} used its ${task.budgets.turns} turns; verifying what it did`);
			}
			await checkoutBranchAtHead(worktree, task.branch);
			await commitAll(worktree, commitMessage(task, attempt), setupLeft);
			const head = await headCommit(worktree);
			changedFiles = await changedFilesBetween(options.repo, base, head);
			// TEAM-14: the task horizon sizes a task from what its branch changes and the turns it took. A count git
			// cannot give is no reason to fail the attempt; its record just goes without one.
			diff = await diffSizeBetween(options.repo, base, head).catch(() => undefined);
			// E1: the worker says it is done. A claim, not a proof: the checks below decide. Only the task's own log keeps it.
			await options.events
				?.note({ type: "attempt.said", taskId: task.id, attempt, commit: head, ...(diff ? { diff } : {}) })
				.catch((error: unknown) => log(`${task.id} could not write its claim in its log: ${errorMessage(error)}`));
			if (changedFiles.includes(BLOCKED_NOTE)) {
				// D-38: the agent says something outside the worktree stops it.
				outcome = "blocked";
				commit = head;
				const note = await readFile(join(worktree, BLOCKED_NOTE), "utf8").catch(() => "");
				failure = describeBlocked(note);
				// D-74: an agent's first report gets the next attempt, told what BLOCKED.md is for, since most reports are a
				// conflict inside the repository that a second reading resolves. The Decider's, or a second one, parks.
				if (
					attempt < task.maxAttempts &&
					!note.includes(DECIDER_BLOCKED_NOTE_OPENING) &&
					!task.history.some((entry) => entry.outcome === "blocked")
				) {
					blockedRetry = await setBlockedNoteAside(worktree, task, attempt, head, log);
				}
			} else if (result.stuck) {
				// D-43: the session was stuck, and its model judged the task beyond it or a fresh start did not help.
				outcome = "stuck";
				if (changedFiles.length > 0) {
					commit = head;
				}
				failure = describeStuck(result.stuck);
			} else if (changedFiles.length === 0) {
				// D-34: nothing changed means nothing was done, however calmly the session said it was finished.
				outcome = "no_changes";
				failure = `The attempt changed nothing: ${task.branch} has no changes compared with ${base}.`;
			} else {
				commit = head;
				const violations = checkScope(changedFiles, commands.scope ?? DEFAULT_SCOPE);
				if (violations.length > 0) {
					outcome = "scope_failed";
					failure = describeScopeViolations(violations, `commit ${head.slice(0, 12)}`);
				} else {
					// D-84: a new project's set-up task is checked by Relay's setup on its commit, not by checks it has none of.
					// Where the project has checks of its own, it is held to them like any task.
					const verification =
						options.setUp && isSetUpTask(task) && options.commands.gates.length === 0
							? await verifySetUp(options, task, head, commandOptions, log)
							: await verifyCommit(options, task, attempt, head, base, commandOptions);
					signal?.throwIfAborted();
					gates = verification.gates;
					await recordCheck(options, log, task, attempt, verification);
					if (verification.failure === undefined) {
						await finishVerified(task, options, summary, log, {
							attempt,
							base,
							pullRequestBase: start.pullRequestBase,
							head,
							worktree,
							changedFiles,
							verification,
							...(result.proof ? { proof: result.proof } : {}),
							...(result.requirements ? { requirements: result.requirements } : {}),
							passed: record("verified", {
								detail: `commit ${head}`,
								gates: verification.gates,
								commit: head,
							}),
						});
						return;
					}
					outcome = "gate_failed";
					failure = failingBeforeTask(verification.failure, verification.failingCommand, options.commands);
					failingCommand = verification.failingCommand;
				}
			}
		}
	} catch (error) {
		if (signal?.aborted) {
			const stopped = record("interrupted", { detail: "the run was stopped" });
			const saved = await store.update(task.id, (current) => {
				current.status = "queued";
				current.history.push(stopped);
			});
			summary.interrupted++;
			await emit(options, log, saved, attemptFinished(stopped));
			await emit(options, log, saved, { type: "task.interrupted", attempt });
			log(`${task.id} interrupted, back in the queue`);
			return;
		}
		outcome = "error";
		failure = errorMessage(error);
		if (error instanceof PreparationFailed) {
			failingCommand = error.command;
		}
	}

	// E6: a stop another try cannot change (main is red before any agent ran) parks the task now.
	const exhausted =
		attempt >= task.maxAttempts ||
		(outcome === "blocked" && !blockedRetry) ||
		outcome === "stuck" ||
		runStop?.final === true;
	const failed = record(outcome, {
		detail: failure,
		...(gates ? { gates } : {}),
		...(commit ? { commit } : {}),
		...(failingCommand ? { failingCommand } : {}),
	});
	let reportPath: string | undefined;
	// D-84: whatever stopped a set-up task, a person reads one plain sentence; what happened is in its history and report.
	const parkedReason =
		options.setUp && isSetUpTask(task)
			? `${SET_UP_PARKED_REASON} (${tryWord(attempt)})`
			: parkReason(failure, attempt);
	if (exhausted && existsSync(join(worktree, ".git"))) {
		const report = await commitTaskReport(options, task, worktree, base, log, {
			record: failed,
			state: "parked",
			parkedReason,
		});
		reportPath = report.path;
	}
	const saved = await store.update(task.id, (current) => {
		current.attempts = attempt;
		current.recoveries = undefined;
		current.status = exhausted ? "parked" : "queued";
		current.lastFailure = failure;
		if (exhausted) {
			current.parkedReason = parkedReason;
			current.finishedAt = Date.now();
			// E6: the structured stop of the attempt that parked it, when its runner gave one.
			if (runStop) current.stop = runStop.stop;
			else delete current.stop;
		}
		if (reportPath) {
			current.reportPath = reportPath;
		}
		current.history.push(failed);
	});
	await emit(options, log, saved, attemptFinished(failed));
	if (exhausted) {
		summary.parked++;
		await emit(options, log, saved, {
			type: "task.parked",
			attempt,
			outcome,
			reason: saved.parkedReason,
			...(saved.stop ? { stop: saved.stop } : {}),
		});
		log(
			`${task.id} set aside: ${saved.parkedReason}; its branch is kept${options.verbose ? `, at ${worktree}` : ""}`,
		);
	} else {
		summary.retried++;
		await emit(options, log, saved, { type: "task.retry", attempt, outcome, failingCommand });
		log(`${task.id} ${tryWord(attempt)} not verified (${outcomeWord(outcome)}); it gets a ${tryWord(attempt + 1)}`);
	}
}

/**
 * THE RELEASE A TASK STARTED WITH (D-88). Its first attempt pins it. Every attempt after that, a retry (D-11) or a resume
 * after a stopped run (D-40), is checked against the pin, and a different release of Relay is recorded on the task.
 * While the pinning is enforced the task is then held, with one plain sentence, instead of going on with two versions
 * mixed. A pin that cannot be made never stops the task. Returns the task, or the sentence it is held with.
 */
async function pinRelease(
	task: Task,
	attempt: number,
	pinning: ReleasePinning,
	options: SupervisorOptions,
	log: (line: string) => void,
): Promise<Task | string> {
	const pinned = task.release;
	if (!pinned) {
		let release: TaskRelease;
		try {
			release = await pinning.pin(task, attempt);
		} catch (error) {
			if (pinning.enforced) {
				log(`${task.id} could not be pinned to this release of Relay, so it runs unpinned: ${errorMessage(error)}`);
			}
			return task;
		}
		const saved = await options.store.update(task.id, (current) => {
			current.release = release;
		});
		if (pinning.enforced) {
			await emit(options, log, saved, { type: "release.pinned", attempt, ...releaseFields(release) });
			if (options.verbose) {
				log(
					`${task.id} runs on Relay ${release.version} (${release.build}) with ${release.lessons.count === 1 ? "1 lesson" : `${release.lessons.count} lessons`}, pinned for every attempt`,
				);
			}
		}
		return saved;
	}
	const check = pinning.check(task, pinned);
	if (!check) {
		return task;
	}
	const { running } = check;
	if (!running && !pinning.enforced) {
		return task;
	}
	const saved = await options.store.update(task.id, (current) => {
		if (!current.release) {
			return;
		}
		if (running) {
			current.release.mismatches = [...(current.release.mismatches ?? []), { attempt, at: Date.now(), ...running }];
		}
		if (pinning.enforced) {
			current.release.held = check.reason;
		}
	});
	if (!pinning.enforced) {
		return saved;
	}
	await emit(options, log, saved, {
		type: "release.held",
		attempt,
		reason: check.reason,
		pinned: { version: pinned.version, build: pinned.build },
		...(running ? { running } : {}),
	});
	return check.reason;
}

/** What a `release.pinned` event says about a pin (D-88): the release, never the lessons themselves. */
function releaseFields(release: TaskRelease): Record<string, unknown> {
	return {
		releaseId: release.id,
		version: release.version,
		build: release.build,
		...(release.arch ? { arch: release.arch } : {}),
		catalog: release.catalog,
		lessons: release.lessons,
		...(release.model ? { model: `${release.model.provider}/${release.model.id}` } : {}),
	};
}

/** What the history records when the branches a task builds on do not merge (D-97). */
const UNMERGEABLE_DETAIL = "the branches it builds on do not merge cleanly";

/**
 * D-97: the commit merging the branches of the tasks a task builds on, made once, before its branch, and kept on the
 * task. Undefined when they do not merge cleanly: no attempt could start from all of them.
 */
async function mergeUpstreams(
	options: SupervisorOptions,
	task: Task,
	branches: readonly string[],
	log: (line: string) => void,
): Promise<Task | undefined> {
	let commit: string;
	try {
		commit = await mergeCommitOf(options.repo, branches, `Merge ${andList(branches)} for ${task.slug}`);
	} catch (error) {
		if (error instanceof MergeConflictError) {
			log(`${task.id} cannot start: ${error.message}`);
			return undefined;
		}
		throw error;
	}
	log(`${task.id} starts from ${commit.slice(0, 10)}, which merges ${andList(branches)}`);
	return options.store.update(task.id, (current) => {
		current.mergedBase = commit;
	});
}

/**
 * D-97: a task whose upstreams' branches change the same lines is set aside at once, without spending an attempt: no
 * attempt could start from all of them. A person merges one of them, or changes what it builds on, and sends it back.
 */
async function parkUnmergeable(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	task: Task,
	stopped: AttemptRecord,
	start: TaskBase,
): Promise<void> {
	const reason = `it builds on ${start.words}, which change the same lines, so it cannot start from all of them; merge one of them first`;
	const saved = await options.store.update(task.id, (current) => {
		current.status = "parked";
		current.parkedReason = reason;
		current.lastFailure = reason;
		current.recoveries = undefined;
		current.finishedAt = Date.now();
		current.history.push(stopped);
	});
	summary.parked++;
	await emit(options, log, saved, attemptFinished(stopped));
	await emit(options, log, saved, { type: "task.parked", attempt: stopped.attempt, outcome: stopped.outcome, reason });
	log(`${task.id} set aside: ${reason}`);
}

/**
 * A task held for a different release of Relay (D-88) is set aside without spending its attempt: it did nothing wrong.
 * The tasks built on it wait for it, and `relay queue retry` sends it on, pinned again to the Relay that runs it then.
 */
async function holdForRelease(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	task: Task,
	held: AttemptRecord,
	reason: string,
): Promise<void> {
	const saved = await options.store.update(task.id, (current) => {
		current.status = "parked";
		current.parkedReason = reason;
		current.recoveries = undefined;
		current.finishedAt = Date.now();
		current.history.push(held);
	});
	summary.parked++;
	await emit(options, log, saved, attemptFinished(held));
	await emit(options, log, saved, { type: "task.parked", attempt: held.attempt, outcome: held.outcome, reason });
	log(`${task.id} set aside: ${reason}`);
}

/**
 * A provider's usage limit ends the run. The task did nothing wrong, so it goes back to the queue without spending its
 * attempt, and resumes its session in the next run. Every task after it would meet the same limit, so none starts.
 */
async function holdForProviderLimit(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	task: Task,
	limit: ProviderLimit,
	held: AttemptRecord,
): Promise<void> {
	// E1: at a provider's usage limit (not something else that stopped the run, `what`), the task waits for it to lift;
	// and at anything else that says it `waits` (Relay's models paused for the day, 20 Nov 2026), with its own words.
	const waiting: Task["waiting"] =
		limit.what === undefined || limit.waits
			? {
					since: Date.now(),
					reason: limit.what ?? limit.message,
					...(limit.retryAt === undefined ? {} : { resumesAt: limit.retryAt }),
					...(limit.provider ? { provider: limit.provider } : {}),
					...(limit.waits && limit.nextStep ? { next: limit.nextStep } : {}),
				}
			: undefined;
	const saved = await options.store.update(task.id, (current) => {
		current.status = "queued";
		current.history.push(held);
		if (waiting) current.waiting = waiting;
		// The route's model cannot run until the limit lifts: the next run routes the task again (20 Nov 2026).
		if (limit.reroute) delete current.route;
	});
	summary.interrupted++;
	summary.stopReason = "provider_limit";
	summary.providerLimit = limit;
	await emit(options, log, saved, attemptFinished(held));
	await emit(options, log, saved, {
		type: "task.requeued",
		// A wait that is not a plan's limit says what stopped it and the way on now, which the task's log shows.
		reason:
			limit.waits && limit.what
				? `${limit.what}.${limit.nextStep ? ` ${limit.nextStep}.` : ""}`
				: `${limit.what ?? "the model provider's usage limit"}: ${limit.message}`,
		...(waiting
			? {
					waiting: true,
					...(waiting.resumesAt === undefined ? {} : { resumesAt: waiting.resumesAt }),
					...(waiting.provider ? { provider: waiting.provider } : {}),
				}
			: {}),
	});
	log(`${task.id} back in the queue, and the run stops: ${limit.message}`);
}

/**
 * A person paused the attempt through the control channel (DASH-10). Its session stopped at the end of a turn, so the
 * task goes back to the queue without spending its attempt, as after a provider's usage limit, and the next run resumes
 * the session with what its checkpoint says it used (D-40, D-42). The pause came with the queue's own, so this run
 * claims nothing more and stops with "the queue was paused".
 */
async function holdPaused(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	task: Task,
	reason: string,
	held: AttemptRecord,
): Promise<void> {
	const saved = await options.store.update(task.id, (current) => {
		current.status = "queued";
		current.history.push(held);
	});
	summary.interrupted++;
	summary.paused = (summary.paused ?? 0) + 1;
	await emit(options, log, saved, attemptFinished(held));
	await emit(options, log, saved, {
		type: "task.paused",
		attempt: held.attempt,
		...(held.turns === undefined ? {} : { turns: held.turns }),
		...(reason ? { reason } : {}),
	});
	log(`${task.id} paused at the end of its turn, back in the queue; the next run resumes its session`);
}

/**
 * A person cancelled the attempt through the control channel. The task is taken off the queue with their note; its
 * worktree and branch are kept, so nothing the attempt did is lost.
 */
async function finishCancelled(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	task: Task,
	note: string,
	stopped: AttemptRecord,
	worktree: string,
): Promise<void> {
	const reason = stopped.detail ?? "cancelled by a person";
	const saved = await options.store.update(task.id, (current) => {
		current.status = "removed";
		current.removedReason = reason;
		current.recoveries = undefined;
		current.finishedAt = Date.now();
		current.history.push(stopped);
	});
	summary.cancelled = (summary.cancelled ?? 0) + 1;
	await emit(options, log, saved, attemptFinished(stopped));
	await emit(options, log, saved, { type: "task.cancelled", attempt: stopped.attempt, note });
	log(`${task.id} ${reason}; its branch is kept${options.verbose ? `, at ${worktree}` : ""}`);
}

/** Why the run must not claim another task, when it must not. A check that fails stops the run too. */
async function ceilingReached(options: SupervisorOptions, log: (line: string) => void): Promise<string | undefined> {
	if (!options.beforeClaim) {
		return undefined;
	}
	try {
		return await options.beforeClaim();
	} catch (error) {
		log(`could not check the spending ceilings: ${errorMessage(error)}`);
		return `the spending ceilings could not be checked: ${errorMessage(error)}`;
	}
}

/** The Decider's review of a verified task (D-49), logged as `review.final` before its report is written. */
async function reviewTask(
	options: SupervisorOptions,
	task: Task,
	summary: SupervisorSummary,
	log: (line: string) => void,
	base: string,
	head: string,
): Promise<void> {
	const { reviewer, signal } = options;
	if (!reviewer) {
		return;
	}
	try {
		const changes = (await fileChangesBetween(options.repo, base, head)).filter(
			(change) => !change.path.startsWith(`${TASK_REPORTS_DIR}/`),
		);
		const diff = await diffBetween(options.repo, base, head, TASK_REVIEW_DIFF_CHARS, [TASK_REPORTS_DIR]);
		const plannedWith = task.planId
			? (await options.store.read()).tasks.filter((other) => other.planId === task.planId && other.id !== task.id)
			: [];
		const outcome = await reviewer.reviewTask({
			task,
			request: await requestOf(options, task),
			...(plannedWith.length > 0 ? { plannedWith } : {}),
			changes,
			diff,
			...(signal ? { signal } : {}),
		});
		summary.costUsd += outcome.costUsd;
		await emit(options, log, task, { type: "review.final", scope: "task", ...reviewFields(outcome) });
		log(
			`${task.id} reviewed by the planner${outcome.review ? "" : `: no review (${outcome.note ?? outcome.skipped ?? "no answer"})`}`,
		);
	} catch (error) {
		signal?.throwIfAborted();
		log(`${task.id} could not be reviewed: ${errorMessage(error)}`);
	}
}

/** The most of the combined result one final check reads, shared between the request's tasks. */
const FINAL_CHECK_DIFF_CHARS = 120_000;

/**
 * WHAT THE RUN PROVED (D-115). The requirements of every task this run verified, as the meta-harness verifier left them
 * on the task: how many were proven, and each one that was not, with its task and why. A task that was not checked for
 * requirements adds nothing. Never fails the run.
 */
async function sumRequirements(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	ids: readonly string[],
): Promise<void> {
	try {
		const queue = await options.store.read();
		const worked = queue.tasks.filter((task) => ids.includes(task.id) && task.status === "verified");
		const checked = worked.filter((task) => task.requirements !== undefined);
		if (checked.length === 0) return;
		summary.requirements = {
			proven: checked.reduce((sum, task) => sum + (task.requirements?.proven ?? 0), 0),
			total: checked.reduce((sum, task) => sum + (task.requirements?.total ?? 0), 0),
			unproven: checked.flatMap((task) =>
				(task.requirements?.unproven ?? []).map((entry) => ({ ...entry, taskId: task.id })),
			),
		};
	} catch (error) {
		log(`could not add up what the run proved: ${errorMessage(error)}`);
	}
}

/**
 * THE FINAL CHECK (D-115, 17 Nov 2026). In the 12-task benchmark Relay ended 8 runs with every task verified, and 7 of
 * them had missed a requirement: nothing looked at the finished, combined result against the whole request. So once
 * every task of a planned request has ended (verified, set aside or taken off), and this run worked at least one of
 * them, the request is checked once against what its verified tasks changed, each task's own diff from where it
 * started. A request with a task still waiting is not checked: the run stopped before it was finished. One call a
 * request, counted in the run's spend, logged as `check.final`. Never fails the run.
 */
async function finalCheckRun(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	ids: readonly string[],
): Promise<void> {
	const { finalChecker, signal } = options;
	if (!finalChecker || ids.length === 0 || signal?.aborted) return;
	try {
		const queue = await options.store.read();
		const planIds = [
			...new Set(queue.tasks.flatMap((task) => (ids.includes(task.id) && task.planId ? [task.planId] : []))),
		];
		for (const planId of planIds) {
			if (signal?.aborted) return;
			const planned = queue.tasks.filter((task) => task.planId === planId && task.status !== "removed");
			if (planned.some((task) => task.status === "queued" || task.status === "running")) continue;
			const verified = planned.filter((task) => task.status === "verified");
			if (verified.length === 0) continue;
			const plan = await readPlanRecord(options.store.dir, planId);
			if (!plan?.prompt.trim()) continue;
			const tasks: FinalCheckInput["tasks"] = [];
			for (const task of planned) {
				const diff =
					task.status === "verified"
						? await diffBetween(
								options.repo,
								branchBaseOf(queue, task),
								task.branch,
								Math.floor(FINAL_CHECK_DIFF_CHARS / verified.length),
								[TASK_REPORTS_DIR],
							).catch(() => "")
						: "";
				tasks.push({ task, diff });
			}
			const outcome = await finalChecker.check({ request: plan.prompt, tasks, ...(signal ? { signal } : {}) });
			summary.costUsd += outcome.costUsd;
			const details = outcome.details ?? [];
			const result: FinalCheckResult = {
				planId,
				request: firstLine(plan.prompt),
				met: details.filter((detail) => detail.verdict === "met").length,
				total: details.length,
				unmet: details
					.filter((detail) => detail.verdict === "not met")
					.map((detail) => ({ requirement: detail.requirement, problem: detail.problem ?? "" })),
				unsure: details.filter((detail) => detail.verdict === "unsure").length,
				setAside: planned.filter((task) => task.status === "parked").map((task) => task.id),
				...(outcome.details === undefined ? { note: outcome.note ?? "no answer" } : {}),
			};
			summary.finalChecks = [...(summary.finalChecks ?? []), result];
			await options.events?.append({
				type: "check.final",
				...result,
				...(outcome.checker ? { checker: outcome.checker } : {}),
				costUsd: outcome.costUsd,
				...(outcome.tokens ? { tokens: outcome.tokens } : {}),
			});
			log(
				result.note !== undefined
					? `the final check of the request could not be used: ${result.note}`
					: `the final check of the request found ${result.met} of ${result.total} stated details met${result.unmet.length > 0 ? `, ${result.unmet.length} not met` : ""}`,
			);
		}
	} catch (error) {
		signal?.throwIfAborted();
		log(`the final check of the request could not run: ${errorMessage(error)}`);
	}
}

function firstLine(text: string): string {
	const line = text.trim().split("\n")[0]?.trim() ?? "";
	return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

/**
 * THE RUN'S FINAL WORDS ABOUT WHAT IT PROVED (D-115). Never a bare "done": how many requirements Relay's own checks
 * proved of how many, each one they did not with its task and why, each task set aside, and what the final check of
 * the combined result found. `done` is true only when the queue was drained, every task was verified, none is partly
 * proven, every requirement is proven, and no final check found a detail not met or could not be used.
 */
export function proofSummary(summary: SupervisorSummary): { done: boolean; lines: string[] } {
	const lines: string[] = [];
	const requirements = summary.requirements;
	const unproven = requirements?.unproven ?? [];
	const finals = summary.finalChecks ?? [];
	const unmetFinal = finals.some((check) => check.unmet.length > 0 || check.note !== undefined);
	const done =
		summary.stopReason === "drained" &&
		summary.verified > 0 &&
		summary.parked === 0 &&
		(summary.partlyProven ?? 0) === 0 &&
		requirements !== undefined &&
		unproven.length === 0 &&
		!unmetFinal;
	if (requirements) {
		lines.push(
			`${done ? "Done" : "Not done"}: ${requirements.proven} of ${requirements.total} ${requirements.total === 1 ? "requirement" : "requirements"} proven by Relay's own checks.`,
		);
		for (const entry of unproven) {
			lines.push(
				`  not proven: ${entry.taskId} ${entry.id ? `${entry.id} ` : ""}"${entry.text}" (${entry.verdict}: ${entry.reason})`,
			);
		}
	}
	if (summary.parked > 0) {
		lines.push(
			`  ${summary.parked} ${summary.parked === 1 ? "task was" : "tasks were"} set aside: ${summary.parked === 1 ? "its part" : "their parts"} of the request ${summary.parked === 1 ? "is" : "are"} not proven.`,
		);
	}
	for (const check of finals) {
		if (check.note !== undefined) {
			lines.push(`Final check of the whole request ("${check.request}") could not be used: ${check.note}`);
			continue;
		}
		lines.push(
			`Final check of the combined result against the whole request ("${check.request}"): ${check.met} of ${check.total} stated details met${check.unsure > 0 ? `, ${check.unsure} could not be judged` : ""}.`,
		);
		for (const entry of check.unmet) lines.push(`  not met: "${entry.requirement}" (${entry.problem})`);
		if (check.setAside.length > 0) {
			lines.push(`  not in the result: ${check.setAside.join(", ")}, set aside with nothing handed over`);
		}
	}
	return { done, lines };
}

/** The Decider's review of what the run did (D-49), logged as `review.final` for the run report. */
async function reviewRun(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	ids: readonly string[],
): Promise<void> {
	const { reviewer, signal } = options;
	if (!reviewer || ids.length === 0 || signal?.aborted) {
		return;
	}
	try {
		const queue = await options.store.read();
		const worked = ids.flatMap((id) => queue.tasks.filter((task) => task.id === id));
		const requests: string[] = [];
		const tasks: RunReviewInput["tasks"] = [];
		const listed = await taskNeedsYou(options);
		for (const task of worked) {
			const request = await requestOf(options, task);
			if (!requests.includes(request)) {
				requests.push(request);
			}
			const base = branchBaseOf(queue, task);
			const changes = (await fileChangesBetween(options.repo, base, task.branch).catch(() => [])).filter(
				(change) => !change.path.startsWith(`${TASK_REPORTS_DIR}/`),
			);
			const diff = await diffBetween(
				options.repo,
				base,
				task.branch,
				Math.floor(RUN_REVIEW_DIFF_CHARS / worked.length),
				[TASK_REPORTS_DIR],
			).catch(() => "");
			const needsYou = listed.get(task.id);
			tasks.push({ task, changes, diff, ...(needsYou && needsYou.length > 0 ? { needsYou } : {}) });
		}
		const outcome = await reviewer.reviewRun({ requests, tasks, ...(signal ? { signal } : {}) });
		summary.costUsd += outcome.costUsd;
		await options.events?.append({ type: "review.final", scope: "run", ...reviewFields(outcome) });
		log(
			`the planner reviewed the run${outcome.review ? "" : `: no review (${outcome.note ?? outcome.skipped ?? "no answer"})`}`,
		);
	} catch (error) {
		log(`the run could not be reviewed: ${errorMessage(error)}`);
	}
}

/** What each task's review in this run put under Needs you, from the run's log. */
async function taskNeedsYou(options: SupervisorOptions): Promise<Map<string, string[]>> {
	const listed = new Map<string, string[]>();
	if (!options.events) {
		return listed;
	}
	const text = await readFile(options.events.file, "utf8").catch(() => "");
	for (const event of parseEventLog(text)) {
		if (event.type === "review.final" && event.scope === "task" && typeof event.taskId === "string") {
			const items = Array.isArray(event.needsYou) ? event.needsYou : [];
			listed.set(
				event.taskId,
				items.filter((item): item is string => typeof item === "string"),
			);
		}
	}
	return listed;
}

/** The request a task came from: its plan's prompt (D-47), or its own brief. */
async function requestOf(options: SupervisorOptions, task: Task): Promise<string> {
	return (await plannedRequestOf(options, task)) ?? task.brief;
}

/** The prompt of the plan a task came from (D-47), or undefined for a task without one or a plan that cannot be read. */
async function plannedRequestOf(options: SupervisorOptions, task: Task): Promise<string | undefined> {
	const plan = task.planId ? await readPlanRecord(options.store.dir, task.planId) : undefined;
	return plan?.prompt.trim() ? plan.prompt : undefined;
}

function reviewFields(outcome: ReviewOutcome<TaskReview | RunReview>): Record<string, unknown> {
	const { review } = outcome;
	return {
		...(review ? { summary: review.summary, needsYou: review.needsYou } : {}),
		...(review && "changes" in review ? { changes: review.changes } : {}),
		...(outcome.decider ? { decider: outcome.decider } : {}),
		costUsd: outcome.costUsd,
		...(outcome.tokens ? { tokens: outcome.tokens } : {}),
		...(outcome.skipped ? { skipped: outcome.skipped } : {}),
		...(outcome.note ? { note: outcome.note } : {}),
	};
}

/** Fixes where a task runs, before its first attempt (D-46). What the Decider spent counts toward the run's spend cap. */
async function routeTask(
	task: Task,
	router: TaskRouter,
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
): Promise<Task> {
	const routed = await router.route(task, options.signal);
	summary.costUsd += routed.costUsd;
	const { route } = routed;
	const saved = await options.store.update(task.id, (current) => {
		current.route = route;
		if (routed.profile && !current.profile) {
			current.profile = routed.profile;
		}
		if (route.suggested && !current.suggestedTier) {
			current.suggestedTier = route.suggested;
		}
		if (routed.doneCriteria && routed.doneCriteria.length > 0 && !current.doneCriteria?.length) {
			current.doneCriteria = routed.doneCriteria;
		}
	});
	log(
		`${task.id} runs on ${route.model}${options.verbose ? ` (${route.tier} tier, row ${route.row})` : ""}${routed.note ? `: ${routed.note}` : ""}`,
	);
	await emit(options, log, saved, {
		type: "route.assigned",
		tier: route.tier,
		model: route.model,
		decider: route.decider,
		row: route.row,
		reviewAtDone: route.reviewAtDone,
		...(route.suggested ? { suggested: route.suggested } : {}),
		policyVersion: route.policyVersion,
		...(saved.profile ? { profile: saved.profile } : {}),
		costUsd: routed.costUsd,
		...(routed.tokens ? { tokens: routed.tokens } : {}),
		// TEAM-15: which arm of the learning ablation the task runs in, so the arms can be counted from the run log
		// alone. An enum, never anything the task said.
		...(saved.learningArm ? { learningArm: saved.learningArm } : {}),
		...(routed.skipped ? { skipped: routed.skipped } : {}),
		...(routed.note ? { note: routed.note } : {}),
	});
	return saved;
}

/**
 * Fits a task before its first attempt (D-92). The adapter's tier and model replace the route's, so the session, the
 * pin and the report all name the model the task works on; the route keeps its row and policy version. An adapter that
 * fails leaves the task as routed.
 */
async function adaptTask(
	task: Task,
	adapter: TaskAdapter,
	options: SupervisorOptions,
	log: (line: string) => void,
): Promise<Task> {
	let adaptation: TaskAdaptation;
	try {
		adaptation = await adapter.adapt(task, await options.store.read(), options.signal);
	} catch (error) {
		options.signal?.throwIfAborted();
		log(`${task.id} could not be fitted by the adapter, so it runs as routed: ${errorMessage(error)}`);
		return task;
	}
	const saved = await options.store.update(task.id, (current) => {
		current.adaptation = adaptation;
		if (current.route) {
			current.route.tier = adaptation.tier;
			current.route.model = adaptation.model;
		}
	});
	log(`${task.id} fitted: ${describeAdaptation(adaptation)}`);
	await emit(options, log, saved, {
		type: "task.adapted",
		tier: adaptation.tier,
		model: adaptation.model,
		...(adaptation.table ? { from: adaptation.table } : {}),
		plan: adaptation.plan,
		subagentDepth: adaptation.subagentDepth,
		checks: adaptation.checks,
		reasons: adaptation.reasons,
		arch: adaptation.arch,
	});
	return saved;
}

/** What a resumed attempt had used by its checkpoint, less what earlier records of the attempt already hold. */
function unrecordedUsage(task: Task, attempt: number, resumed: ResumedUsage): ResumedUsage {
	const earlier = task.history.filter((entry) => entry.attempt === attempt);
	const turns = earlier.reduce((total, entry) => total + (entry.turns ?? 0), 0);
	const costUsd = earlier.reduce((total, entry) => total + (entry.costUsd ?? 0), 0);
	const tokens = resumed.tokens
		? tokensBeyond(
				resumed.tokens,
				earlier.reduce((total, entry) => addTokens(total, entry.tokens ?? NO_TOKENS), NO_TOKENS),
			)
		: undefined;
	return {
		turns: Math.max(0, resumed.turns - turns),
		costUsd: Math.max(0, resumed.costUsd - costUsd),
		...(tokens ? { tokens } : {}),
	};
}

/** Commits the report of a task parked because runs kept stopping during its attempt, when its worktree is still there. */
async function commitRecoveredTaskReport(
	task: Task,
	options: SupervisorOptions,
	log: (line: string) => void,
): Promise<void> {
	const worktree = join(options.worktreesDir, task.id);
	if (!existsSync(join(worktree, ".git"))) {
		return;
	}
	const queue = await options.store.read();
	const base = branchBaseOf(queue, task);
	const { path: reportPath } = await commitTaskReport(options, task, worktree, base, log);
	if (reportPath) {
		await options.store.update(task.id, (current) => {
			current.reportPath = reportPath;
		});
	}
}

/** Commits the report on the branch, publishes, and records the task as verified. */
async function finishVerified(
	task: Task,
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	done: {
		attempt: number;
		base: string;
		/** The branch the pull request targets (D-12, D-97). */
		pullRequestBase: string;
		head: string;
		worktree: string;
		changedFiles: string[];
		/** What verified it: its gates, and the test counts they wrote. */
		verification: Verification;
		passed: AttemptRecord;
		/** The meta-harness verifier's proof for the pull request (D-99), when its run gave one. */
		proof?: string;
		/** D-115: what the verifier proved of the task's requirements on the attempt it picked. */
		requirements?: RequirementsProof;
	},
): Promise<void> {
	const { attempt, base, pullRequestBase, head, worktree, changedFiles, verification, passed } = done;
	const verified: Task = {
		...task,
		status: "verified",
		attempts: attempt,
		commit: head,
		history: [...task.history, passed],
	};
	delete verified.lastFailure;
	// REPO-06: before the report, which says how it went.
	await recordFixedCommand(options, task, log, attempt, head, verification);
	await reviewTask(options, task, summary, log, base, head);
	// D-35: the gates ran on `head`; the report is its own commit on top, and the pull request's body is the same text.
	const report = await commitTaskReport(options, task, worktree, base, log, { record: passed, state: "verified" });
	const reportPath = report.path;
	await removeWorktree(options.repo, worktree).catch((error: unknown) => {
		log(
			`${task.id} could not clean up its copy of the repository${options.verbose ? ` at ${worktree}` : ""}: ${errorMessage(error)}`,
		);
	});
	const published = await publish(options, verified, {
		gates: passed.gates ?? [],
		baseBranch: pullRequestBase,
		changedFiles,
		...(report.text ? { report: report.text } : {}),
		...(done.proof ? { proof: done.proof } : {}),
	});
	const saved = await options.store.update(task.id, (current) => {
		current.status = "verified";
		current.attempts = attempt;
		current.recoveries = undefined;
		current.commit = head;
		current.lastFailure = undefined;
		current.initialized = undefined;
		current.pullRequest = published.pullRequest;
		current.publishError = published.error;
		current.finishedAt = Date.now();
		// D-115: what its own checks proved of its requirements; an earlier attempt's verdicts are not this one's.
		if (done.requirements) current.requirements = done.requirements;
		else delete current.requirements;
		if (reportPath) {
			current.reportPath = reportPath;
		}
		if (verification.setUpChecks) {
			current.setUpChecks = verification.setUpChecks;
		}
		current.history.push(passed);
	});
	await emit(options, log, saved, attemptFinished(passed));
	if (verification.setUpChecks) {
		const found = verification.setUpChecks;
		const checks = [...found.test, ...found.lint, ...found.build];
		log(
			`${task.id} set the project up: the tasks built on it are checked with ${checks.map((command) => `\`${command}\``).join(", then ")}`,
		);
		await emit(options, log, saved, {
			type: "setup.found",
			attempt,
			commit: head,
			initialize: found.initialize,
			test: found.test,
			lint: found.lint,
			build: found.build,
		});
	}
	summary.verified++;
	// D-115: a requirement Relay's own checks marked "not met" makes the task partly proven, never plain verified.
	const partly = isPartlyProven(saved);
	if (partly) summary.partlyProven = (summary.partlyProven ?? 0) + 1;
	await emit(options, log, saved, {
		type: "task.verified",
		attempt,
		commit: head,
		pullRequest: published.pullRequest?.url,
		publishError: published.error,
		...(done.requirements ? { requirements: done.requirements } : {}),
		...(partly ? { partlyProven: true } : {}),
	});
	const where = published.pullRequest ? published.pullRequest.url : `${task.branch} (${head.slice(0, 10)})`;
	if (partly && done.requirements) {
		const unmet = done.requirements.unproven.filter((entry) => entry.verdict === "not met");
		log(
			`${task.id} partly proven: ${done.requirements.proven} of ${done.requirements.total} requirements proven, ${unmet.length} not met (${unmet
				.slice(0, 3)
				.map((entry) => `${entry.id ? `${entry.id} ` : ""}"${entry.text}": ${entry.reason}`)
				.join("; ")}${unmet.length > 3 ? `; and ${unmet.length - 3} more` : ""}); its change is kept at ${where}`,
		);
	} else {
		log(`${task.id} verified: ${where}`);
	}
	if (published.error) {
		log(`${task.id} is verified and committed, but opening the pull request failed: ${published.error}`);
	}
}

/**
 * THE COMMAND A VERIFIED TASK WAS CHOSEN TO FIX (REPO-06, REPO-12).
 *
 * The command was one of the task's gates (fix-command.ts), so a verified task has just seen it pass on its commit, in
 * the clean checkout its gates ran in. That pass is kept in setup.json as a pass on the task's branch, and the log, the
 * run's events and so the task's report say so. The base, where every other task starts, still fails the command until
 * the branch is merged, so it is no gate for them yet: a later run's pre-task check tries it there, and it becomes a
 * gate once it passes (fix-command.ts). It is not run again here: the gate's result is that run.
 */
async function recordFixedCommand(
	options: SupervisorOptions,
	task: Task,
	log: (line: string) => void,
	attempt: number,
	head: string,
	verification: Verification,
): Promise<void> {
	const fix = commandToFix(task.fixes);
	if (!fix) {
		return;
	}
	const named = `${fix.field} \`${fix.command}\``;
	const queueDir = options.store.dir;
	const record = await readSetupRecord(queueDir);
	if (record && isVerified(record, fix.field, fix.command)) {
		log(`${task.id} fixes ${named}, which is a check on this machine already, so there is no pass to keep`);
		return;
	}
	if (!record?.unverified.some((entry) => entry.field === fix.field && entry.command === fix.command)) {
		log(
			`${task.id} fixes ${named}, which ${SETUP_RECORD_FILE} no longer lists as failing on this machine, so its pass on ${task.branch} is not kept`,
		);
		return;
	}
	const gate = verification.gates.find((run) => run.command === fix.command);
	if (!gate) {
		// Not reached: the command is one of the task's gates, and every gate passed.
		log(`${task.id} fixes ${named}, which was not among the checks it was verified by, so no pass is kept`);
		return;
	}
	const counts = verification.tests.find((collected) => collected.command === fix.command);
	const step: SetupStep = {
		field: fix.field,
		command: fix.command,
		outcome: "passed",
		exitCode: gate.exitCode,
		durationMs: gate.durationMs,
		...(counts ? { tests: { tests: counts.tests, failed: counts.failed, skipped: counts.skipped } } : {}),
	};
	const { baseBranch } = await options.store.read();
	// Where the branch left the base: the base there has not got the fix, so the pre-task check waits for it to move.
	const left = await mergeBase(options.repo, baseBranch, head);
	const pass: BranchPass = {
		task: task.id,
		branch: task.branch,
		commit: head,
		at: new Date().toISOString(),
		...(step.tests ? { tests: step.tests } : {}),
		...(left ? { baseCommit: left } : {}),
	};
	const recorded = await updateSetupRecord(queueDir, (current) => recordBranchPass(current, fix, pass)).then(
		(written) => written !== undefined,
		(error: unknown) => {
			log(`${task.id} could not record in ${SETUP_RECORD_FILE} that ${named} passes: ${errorMessage(error)}`);
			return false;
		},
	);
	log(`${task.id} ${formatSetupStep(step)}`);
	log(
		`${task.id} ${
			recorded
				? `\`${fix.command}\` passes on ${task.branch}; it becomes a check once that branch is merged`
				: `\`${fix.command}\` passes on ${task.branch}, but it could not be recorded, so it will not be tried on the base on its own`
		}`,
	);
	await emit(options, log, task, {
		type: "fix.tried",
		attempt,
		field: fix.field,
		command: fix.command,
		branch: task.branch,
		commit: head,
		outcome: step.outcome,
		exitCode: step.exitCode,
		durationMs: step.durationMs,
		...(step.tests ? { tests: step.tests } : {}),
		recorded,
	});
}

/**
 * Writes the task's report (D-44) into its worktree, with the files for any long tables, and commits only those files.
 * The report is gathered from the run's events so far and `pending`, the attempt that just ended. Returns the report's
 * path and text, or nothing when it could not be written.
 */
async function commitTaskReport(
	options: SupervisorOptions,
	task: Task,
	worktree: string,
	base: string,
	log: (line: string) => void,
	pending?: PendingAttempt,
): Promise<{ path?: string; text?: string }> {
	const path = taskReportPath(task, new Date());
	try {
		const { events } = options;
		const logged = events ? parseEventLog(await readFile(events.file, "utf8").catch(() => "")) : [];
		const firstSeen = Date.parse(logged.find((event) => event.taskId === task.id)?.ts ?? "");
		const data = await collectReport({
			events: logged,
			...(events ? { runDir: events.dir } : {}),
			repo: options.repo,
			queueDir: options.store.dir,
			repoName: options.fullName ?? basename(options.repo),
			...(options.fullName ? { fullName: options.fullName } : {}),
			runId: events?.runId ?? "without a log",
			baseBranch: base,
			tasks: (await options.store.read()).tasks,
			startedAt: Number.isFinite(firstSeen) ? firstSeen : (pending?.record.startedAt ?? Date.now()),
			finishedAt: Date.now(),
			taskId: task.id,
			...(pending ? { pending } : {}),
			...(options.readLearning ? { readLearning: options.readLearning } : {}),
			// D-88: the Release line, while the pinning is enforced.
			...(options.release?.enforced ? { showRelease: true } : {}),
			// D-92: the adapter's line, while it is on.
			...(options.adapter ? { showAdaptation: true } : {}),
		});
		const rendered = renderReport(data, basename(path).replace(/\.md$/u, ""));
		await mkdir(dirname(join(worktree, path)), { recursive: true });
		await writeFile(join(worktree, path), rendered.text);
		const paths = [path];
		for (const table of rendered.overflow) {
			const tablePath = `${dirname(path)}/${table.name}`;
			await writeFile(join(worktree, tablePath), table.text);
			paths.push(tablePath);
		}
		await commitFiles(worktree, paths, `Add the relay queue report for ${task.slug}`);
		return { path, text: rendered.text };
	} catch (error) {
		log(`${task.id} could not commit its report: ${errorMessage(error)}`);
		return {};
	}
}

/** Runs the agent once. A run that failed returns its reason; a supervisor stop is rethrown. */
async function runAgent(
	task: Task,
	attempt: number,
	worktree: string,
	base: string,
	retry: RetryBrief | undefined,
	options: SupervisorOptions,
	onCost: (costUsd: number, tokens?: TokenBuckets) => void,
	onDeciderCost: (costUsd: number) => void,
): Promise<RunResult> {
	const { store, signal, attemptTimeoutMs } = options;
	const deadline = new AbortController();
	const timer = attemptTimeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(), attemptTimeoutMs);
	const runSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
	const outOfTime = `it did not finish within ${describeDuration(attemptTimeoutMs ?? 0)} and was stopped`;
	let sessionFile = task.sessionFile;
	let progress: Promise<void> = Promise.resolve();
	const logEvent = (event: TaskEvent) => {
		const events = options.events;
		if (events) {
			// In order, and awaited before the attempt is recorded, so the log never ends a turn short.
			progress = progress.then(() => events.append({ ...event, taskId: task.id, attempt })).catch(() => {});
		}
	};
	const saveSessionFile = async (file: string) => {
		if (file === sessionFile) {
			return;
		}
		sessionFile = file;
		await store.update(task.id, (current) => {
			current.sessionFile = file;
		});
		// DASH-11: the attempt's link to the session it writes, when the runner first names one it did not start with:
		// a first attempt's session, or the fresh one after a stuck session (D-43). The run page opens it from here.
		// Only the run's log holds it, on this machine: the report and the fleet snapshot never read it (D-57).
		logEvent({ type: "attempt.session", sessionFile: file });
	};
	try {
		const planRequest = await plannedRequestOf(options, task);
		const { passedOver, plannedWith } = await planNeighbours(options, task);
		const result = await options.runner.run({
			task,
			cwd: worktree,
			attempt,
			gates: options.commands.gates,
			base,
			...(planRequest ? { planRequest } : {}),
			...(passedOver.length > 0 ? { passedOver } : {}),
			...(plannedWith.length > 0 ? { plannedWith } : {}),
			...(retry ? { retry } : {}),
			signal: runSignal,
			onSessionFile: saveSessionFile,
			onCost,
			onDeciderCost,
			onProgress: (update) => logEvent({ type: "attempt.progress", ...update }),
			onEvent: logEvent,
		});
		if (result.sessionFile) {
			await saveSessionFile(result.sessionFile);
		}
		return result.error && deadline.signal.aborted ? { ...result, error: outOfTime, budget: "time" } : result;
	} catch (error) {
		if (signal?.aborted || !deadline.signal.aborted) {
			throw error;
		}
		return { error: outOfTime, budget: "time" };
	} finally {
		clearTimeout(timer);
		await progress;
	}
}

/** What verifying a commit found, and what it kept (D-45, D-50, D-51). */
interface Verification {
	gates: GateResult[];
	failure?: string;
	failingCommand?: string;
	tests: CollectedTests[];
	artifacts: StoredArtifact[];
	/** Where the checks ran, as the report shows it. */
	where: string;
	sandbox?: SandboxUse;
	/** The person's own runner the checks ran on (D-69). */
	runner?: RunnerUse;
	fallback?: string;
	/** The runner the checks were meant for when they fell back to this machine (D-69). */
	fallbackFrom?: RunnerKind;
	quotaExhausted?: boolean;
	/** What Relay's setup found on a new project's set-up task's commit: the checks of the tasks built on it (D-84). */
	setUpChecks?: SetUpChecks;
}

/**
 * A NEW PROJECT'S SET-UP TASK, CHECKED (D-84): Relay's setup runs again, on the task's commit in a clean checkout, and
 * the task is verified when it finds a test command that passes there (set-up-task.ts). Setup runs on this machine, as
 * it always does. What it kept is the project's checks from then on.
 */
async function verifySetUp(
	options: SupervisorOptions,
	task: Task,
	head: string,
	commandOptions: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> },
	log: (line: string) => void,
): Promise<Verification> {
	log(`${task.id} running Relay's setup on its commit, to find the project's checks`);
	const checked = await checkSetUp({
		repo: options.repo,
		head,
		scratchDir: options.worktreesDir,
		timeoutMs: commandOptions.timeoutMs,
		...(commandOptions.signal ? { signal: commandOptions.signal } : {}),
		...(commandOptions.env ? { env: commandOptions.env } : {}),
		log: (line) => log(`${task.id} ${line}`),
	});
	return {
		gates: checked.gates,
		tests: [],
		artifacts: [],
		where: LOCAL_CHECKS,
		...(checked.failure === undefined ? {} : { failure: checked.failure }),
		...(checked.failingCommand ? { failingCommand: checked.failingCommand } : {}),
		...(checked.checks ? { setUpChecks: checked.checks } : {}),
	};
}

/** A browser result a check handed back, kept in the run's `artifacts/` by SHA-256 (D-51). */
interface StoredArtifact {
	command: string;
	kind: CheckFileKind;
	/** Where the gate wrote it, relative to the working directory. */
	path: string;
	digest: string;
	/** Where the copy is, relative to the run's folder. */
	artifact: string;
	bytes: number;
}

/** Runs the blueprint's preparation and gates on `head` through the check runner (D-50), and keeps what they wrote. */
async function verifyCommit(
	options: SupervisorOptions,
	task: Task,
	attempt: number,
	head: string,
	base: string,
	commandOptions: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<Verification> {
	if (options.commands.gates.length === 0) {
		// Not reached: a run with no gate takes only tasks that bring their own (REPO-12). An empty list of gates would
		// pass by running nothing, and nothing is verified by no check at all.
		return {
			gates: [],
			tests: [],
			artifacts: [],
			where: LOCAL_CHECKS,
			failure: "No test, lint or build command is a check for this task, so nothing could verify its change.",
		};
	}
	const runner =
		options.checkRunner ??
		new LocalCheckRunner({
			repo: options.repo,
			worktreesDir: options.worktreesDir,
			...(options.docker ? { docker: options.docker } : {}),
			...(options.log ? { log: options.log } : {}),
		});
	const result = await runner.check({
		task,
		attempt,
		head,
		base,
		commands: options.commands,
		timeoutMs: commandOptions.timeoutMs,
		...(commandOptions.signal ? { signal: commandOptions.signal } : {}),
		...(commandOptions.env ? { env: commandOptions.env } : {}),
	});
	const stored = await storeCheckFiles(options, result);
	const kept: Verification = {
		gates: [],
		tests: stored.tests,
		artifacts: stored.artifacts,
		where: result.where,
		...(result.sandbox ? { sandbox: result.sandbox } : {}),
		...(result.runner ? { runner: result.runner } : {}),
		...(result.fallback ? { fallback: result.fallback } : {}),
		...(result.fallbackFrom ? { fallbackFrom: result.fallbackFrom } : {}),
		...(result.quotaExhausted ? { quotaExhausted: true } : {}),
	};
	const failed = result.report.runs.at(-1);
	if (result.failedStage === "services") {
		// REPO-08: no test gate runs without the services it needs, so the check fails, as a failing install fails it.
		const what = result.servicesFailure ? `: ${result.servicesFailure}` : "";
		return {
			...kept,
			failure:
				`The services the test commands need did not come up in ${result.place}${what}. No check ran.\n\n${failed?.output ?? ""}`.trimEnd(),
			...(failed ? { failingCommand: failed.command } : {}),
		};
	}
	if (result.failedStage) {
		return {
			...kept,
			failure: `Preparing ${result.place} failed during ${result.failedStage}.\n\n${describeFailedRun(result.report)}`,
			...(failed ? { failingCommand: failed.command } : {}),
		};
	}
	const tests = options.commands.tests;
	kept.gates = result.report.runs.map((run) => ({
		...toGateResult(run),
		where: result.where,
		...(tests ? { test: tests.includes(run.command) } : {}),
	}));
	if (result.report.passed) {
		return kept;
	}
	return {
		...kept,
		failure: `${describeFailedRun(result.report, result.place)}\nThat ${heldIn(result)} holds only committed files; anything git ignores in the task's copy of the repository is not there.`,
		...(failed ? { failingCommand: failed.command } : {}),
	};
}

/**
 * What held the commit a check ran on, in a word: a checkout here, by a runner's command or by a GitHub Actions workflow,
 * a sandbox, or an ssh copy.
 */
function heldIn(result: CheckResult): string {
	if (result.runner) {
		return result.runner.kind === "ssh" ? "copy" : "checkout";
	}
	return result.where === LOCAL_CHECKS ? "checkout" : "sandbox";
}

/** Keeps a check's files in the run's `artifacts/` by SHA-256: JUnit files as tests (D-45), the rest as artifacts (D-51). */
async function storeCheckFiles(
	options: SupervisorOptions,
	result: CheckResult,
): Promise<{ tests: CollectedTests[]; artifacts: StoredArtifact[] }> {
	const { events } = options;
	const tests: CollectedTests[] = [];
	const artifacts: StoredArtifact[] = [];
	if (!events || result.files.length === 0) {
		return { tests, artifacts };
	}
	await mkdir(join(events.dir, "artifacts"), { recursive: true });
	for (const file of result.files) {
		const digest = createHash("sha256").update(file.content).digest("hex");
		const extension = file.kind === "junit" ? ".xml" : extname(file.path).toLowerCase();
		const artifact = `artifacts/${digest}${extension}`;
		await writeFile(join(events.dir, artifact), file.content);
		if (file.kind === "junit") {
			const xml = Buffer.from(file.content).toString("utf8");
			tests.push({ command: file.command, artifact, digest, ...totalsOf(parseJUnit(xml)), where: result.where });
		} else {
			artifacts.push({
				command: file.command,
				kind: file.kind,
				path: file.path,
				digest,
				artifact,
				bytes: file.content.byteLength,
			});
		}
	}
	return { tests, artifacts };
}

/** Logs where a check ran, the sandbox or runner it used and what it kept (D-45, D-50, D-51, D-69). */
async function recordCheck(
	options: SupervisorOptions,
	log: (line: string) => void,
	task: Task,
	attempt: number,
	verification: Verification,
): Promise<void> {
	if (verification.fallback) {
		log(`${task.id} checks ran ${LOCAL_CHECKS}: ${verification.fallback}`);
		await emit(options, log, task, {
			type: "check.fallback",
			attempt,
			reason: verification.fallback,
			// D-69: a runner's fallback is no sandbox's, which the sandbox counts must not take it for.
			...(verification.fallbackFrom ? { runner: verification.fallbackFrom } : {}),
			...(verification.quotaExhausted ? { quotaExhausted: true } : {}),
		});
	}
	const { runner } = verification;
	if (runner) {
		// D-69: no `quota.tick`, since a runner of the person's books no sandbox minutes.
		log(`${task.id} checks ran ${verification.where}${runner.url ? `: ${runner.url}` : ""}`);
		await emit(options, log, task, {
			type: "check.runner",
			attempt,
			kind: runner.kind,
			target: runner.target,
			// D-70: the GitHub Actions run, for the report and the panel.
			...(runner.url ? { runUrl: runner.url } : {}),
			durationMs: runner.durationMs,
		});
	}
	const { sandbox } = verification;
	if (sandbox) {
		log(`${task.id} checks ran in sandbox ${sandbox.id} (${sandbox.minutes} min)`);
		await emit(options, log, task, {
			type: "check.sandbox",
			attempt,
			sandboxId: sandbox.id,
			template: sandbox.template,
			minutes: sandbox.minutes,
			...(sandbox.usd === undefined ? {} : { usd: sandbox.usd }),
			commands: verification.gates.map((gate) => ({
				command: gate.command,
				exitCode: gate.exitCode,
				timedOut: gate.timedOut,
				durationMs: gate.durationMs,
			})),
			artifacts: [
				...verification.tests.map((tests) => tests.digest),
				...verification.artifacts.map((artifact) => artifact.digest),
			],
		});
		if (sandbox.quota) {
			await emit(options, log, task, { type: "quota.tick", attempt, minutes: sandbox.minutes, ...sandbox.quota });
		}
	}
	for (const tests of verification.tests) {
		await emit(options, log, task, { type: "check.tests", attempt, ...tests });
	}
	for (const artifact of verification.artifacts) {
		await emit(options, log, task, { type: "check.artifact", attempt, ...artifact });
	}
}

/**
 * The other tasks of a planned task's plan (D-47), and the parked ones among them it was moved past, with their titles,
 * nearest first (D-74).
 */
async function planNeighbours(
	options: SupervisorOptions,
	task: Task,
): Promise<{ passedOver: Array<{ id: string; title: string }>; plannedWith: Task[] }> {
	if (task.planId === undefined) {
		return { passedOver: [], plannedWith: [] };
	}
	const { tasks } = await options.store.read();
	return {
		passedOver: (task.passedOver ?? []).map((id) => ({
			id,
			title: tasks.find((other) => other.id === id)?.title ?? id,
		})),
		plannedWith: tasks.filter((other) => other.planId === task.planId && other.id !== task.id),
	};
}

async function retryBrief(worktree: string, base: string, task: Task): Promise<RetryBrief | undefined> {
	if (!task.lastFailure) {
		return undefined;
	}
	const last = [...task.history].reverse().find((entry) => entry.outcome !== "interrupted");
	// D-74: the note was taken out of the branch for this attempt. One a person sent back with the note still in it is
	// theirs to resolve, as the retry's own words say.
	const blockedNoteRemoved = last?.outcome === "blocked" && !existsSync(join(worktree, BLOCKED_NOTE));
	return {
		failure: task.lastFailure,
		...(last?.failingCommand ? { failingCommand: last.failingCommand } : {}),
		changedFiles: await changedFilesSince(worktree, base).catch(() => []),
		...(blockedNoteRemoved ? { blockedNoteRemoved: true } : {}),
	};
}

/**
 * Takes BLOCKED.md out of the task's branch in a commit of its own, so the next attempt starts without it and only a
 * new report blocks the task again (D-74). The note stays in `head` and in the next attempt's brief. False when git
 * could not do it: the task is then parked with the note, as before.
 */
async function setBlockedNoteAside(
	worktree: string,
	task: Task,
	attempt: number,
	head: string,
	log: (line: string) => void,
): Promise<boolean> {
	try {
		await rm(join(worktree, BLOCKED_NOTE), { force: true });
		await commitAll(
			worktree,
			`Set ${BLOCKED_NOTE} aside for attempt ${attempt + 1}\n\nRelay queue task ${task.id}: attempt ${attempt} reported it was blocked. Its note is in commit ${head} and in the next attempt's brief.`,
		);
		return true;
	} catch (error) {
		log(`${task.id} could not set ${BLOCKED_NOTE} aside for another attempt: ${errorMessage(error)}`);
		return false;
	}
}

async function emit(
	options: SupervisorOptions,
	log: (line: string) => void,
	task: Task,
	event: TaskEvent,
): Promise<void> {
	const full: TaskEvent = { ...event, taskId: task.id };
	try {
		await options.events?.append(full);
		// DASH-11: a session file's path stays in the run's log. What is handed on goes into the task's own session,
		// which a person may choose to upload (agent traces), and a session never needs its own path.
		const { sessionFile: _local, ...handed } = full;
		await options.onTaskEvent?.(task, handed);
	} catch (error) {
		log(`${task.id} could not record ${event.type}: ${errorMessage(error)}`);
	}
}

async function publish(
	options: SupervisorOptions,
	task: Task,
	context: PublishContext,
): Promise<{ pullRequest?: PullRequestRef; error?: string }> {
	if (!options.publisher) {
		return {};
	}
	try {
		return { pullRequest: await options.publisher.publish(task, context) };
	} catch (error) {
		return { error: errorMessage(error) };
	}
}

/** The first line names the command, how it ended, and where; the output follows. */
function describeFailedRun(report: GateReport, where?: string): string {
	const failed = report.runs.at(-1);
	if (!failed) {
		return "No command ran.";
	}
	const how = runEnding(failed);
	return `Check \`${failed.command}\` ${how}${where ? ` in ${where}` : ""}.\n\n${failed.output}`.trimEnd();
}

/** The agent's own account of what blocks it (D-38): the opening of its note, then the whole note. */
function describeBlocked(note: string): string {
	const body = note.trim();
	return `Waiting on you: ${blockedReason(body)}\n\n${body.slice(0, 1800)}`;
}

/**
 * The first paragraph of the note as whole sentences, as many as fit a one-line reason. Agents hard-wrap their notes, so
 * the paragraph's lines are joined first; a bare "Blocked" heading is not a reason.
 */
function blockedReason(note: string): string {
	const paragraph = note
		.split("\n")
		.map((line) => line.replace(/^#+\s*/u, "").trim())
		.filter((line) => !/^blocked\.?$/iu.test(line))
		.join("\n")
		.split(/\n{2,}/u)
		.map((block) => block.replaceAll("\n", " ").trim())
		.find((block) => block.length > 0);
	if (paragraph === undefined) {
		return "the agent gave no reason";
	}
	let reason = "";
	for (const sentence of paragraph.split(/(?<=[.!?])\s+/u)) {
		if (reason.length > 0 && reason.length + 1 + sentence.length > MAX_BLOCKED_REASON_CHARS) {
			break;
		}
		reason = reason.length > 0 ? `${reason} ${sentence}` : sentence;
	}
	return reason;
}

/** Leaves room for the "Waiting on you: " prefix inside the 200 characters a parked reason keeps. */
const MAX_BLOCKED_REASON_CHARS = 160;

/** The failure of a stuck attempt: why its model gave up on it, or that a fresh start did not help (D-43). */
function describeStuck(stuck: StuckReport): string {
	if (stuck.handoffs > 0) {
		return `The agent was still stuck after a fresh start: ${stuck.detail}.\n\nIts model's view before the fresh start: ${stuck.reason}`;
	}
	return `The agent was stuck and its model judged that the task cannot be finished: ${stuck.reason}\n\nWhat showed it was stuck: ${stuck.detail}.`;
}

/** An attempt's record as an event, so the report reads what each attempt used from the log (D-44). */
function attemptFinished(record: AttemptRecord): TaskEvent {
	return {
		type: "attempt.finished",
		attempt: record.attempt,
		outcome: record.outcome,
		startedAt: record.startedAt,
		finishedAt: record.finishedAt,
		...(record.turns === undefined ? {} : { turns: record.turns }),
		...(record.costUsd === undefined ? {} : { costUsd: record.costUsd }),
		...(record.tokens ? { tokens: record.tokens } : {}),
		...(record.commit ? { commit: record.commit } : {}),
		...(record.failingCommand ? { failingCommand: record.failingCommand } : {}),
		...(record.budget ? { budget: record.budget } : {}),
		...(record.diff ? { diff: record.diff } : {}),
		...(record.gates && record.gates.length > 0 ? { gates: record.gates } : {}),
		...(record.detail ? { detail: record.detail.split("\n", 1)[0] } : {}),
	};
}

/**
 * A failure as an attempt's history keeps it: whole when short, else its first line, which says what failed, over the
 * end of the output, which holds the error. The run log shows the first line, so cutting the start off would leave it a
 * fragment of the output.
 */
export function historyDetail(detail: string): string {
	if (detail.length <= MAX_HISTORY_DETAIL_CHARS) {
		return detail;
	}
	const first = (detail.split("\n", 1)[0] ?? "").slice(0, 300);
	const gap = "\n...\n";
	return `${first}${gap}${detail.slice(-(MAX_HISTORY_DETAIL_CHARS - first.length - gap.length))}`;
}

/**
 * A gate's failure, said with what it was before the task when its tests were failing on the base already (D-121): the
 * task was held to making them pass, and did not. The first line is what the run log, the retry and the parked reason
 * show, so it is said there.
 */
export function failingBeforeTask(
	failure: string,
	command: string | undefined,
	commands: Pick<QueueCommands, "failingOnBase">,
): string {
	const failing = commands.failingOnBase;
	if (!failing || command === undefined || !failing.commands.includes(command)) {
		return failure;
	}
	const [first = "", ...rest] = failure.split("\n");
	return [
		`${first.replace(/\.$/u, "")}: its tests were already failing on ${failing.base} before this task, and they still fail after its change.`,
		...rest,
	].join("\n");
}

function parkReason(failure: string, attempt: number): string {
	const first = (failure.split("\n", 1)[0] ?? "").trim();
	const reason = first.length > 200 ? `${first.slice(0, 197)}...` : first;
	return `${reason} (${tryWord(attempt)})`;
}

function toGateResult(run: GateRun): GateResult {
	return {
		command: run.command,
		exitCode: run.exitCode,
		timedOut: run.timedOut,
		durationMs: run.durationMs,
		...(run.exitCode === 0 && !run.timedOut && ranNoTests(run.output) ? { noTests: true as const } : {}),
	};
}

/** What the dependency cache has said in this process, so each reason is logged once rather than per task. */
const cacheNotes = new WeakMap<DependencyCache, Set<string>>();

function logCacheOnce(cache: DependencyCache, log: (line: string) => void, line: string): void {
	const said = cacheNotes.get(cache) ?? new Set<string>();
	cacheNotes.set(cache, said);
	if (!said.has(line)) {
		said.add(line);
		log(line);
	}
}

/**
 * THE DEPENDENCY CACHE IS A SHORTCUT, NEVER A GATE (REPO-10). Whatever goes wrong with it — a disk that is full, an
 * entry another run is evicting — is logged and the worktree runs `initialize` as it always did.
 */
async function dependencyCacheKey(
	options: SupervisorOptions,
	worktree: string,
	commands: QueueCommands,
	log: (line: string) => void,
): Promise<string | undefined> {
	const cache = options.dependencyCache;
	if (!cache) {
		return undefined;
	}
	try {
		const found = await cache.keyFor(worktree, commands);
		if ("unusable" in found) {
			logCacheOnce(cache, log, `the dependency cache is not used: ${found.unusable}`);
			return undefined;
		}
		return found.key;
	} catch (error) {
		log(`the dependency cache could not be read: ${errorMessage(error)}`);
		return undefined;
	}
}

async function restoreDependencies(
	options: SupervisorOptions,
	key: string,
	worktree: string,
	task: Task,
	log: (line: string) => void,
): Promise<boolean> {
	const cache = options.dependencyCache;
	if (!cache) {
		return false;
	}
	try {
		const restored = await cache.restore(key, worktree);
		if (!restored) {
			return false;
		}
		const folders = restored.folders.map((folder) => `${folder.path} (${folder.placement})`).join(", ");
		log(`${task.id} took its dependencies from the cache instead of running initialize: ${folders}`);
		return true;
	} catch (error) {
		log(`the dependency cache could not be used for ${task.id}: ${errorMessage(error)}`);
		return false;
	}
}

async function keepDependencies(
	options: SupervisorOptions,
	key: string,
	worktree: string,
	base: string,
	task: Task,
	log: (line: string) => void,
): Promise<void> {
	const cache = options.dependencyCache;
	if (!cache) {
		return;
	}
	try {
		const saved = await cache.save(key, worktree, options.repo, base);
		if (saved.saved) {
			log(
				`${task.id} kept its dependencies in the cache for the next task: ${saved.folders.join(", ")} (${formatMegabytes(saved.size)})`,
			);
		} else if (saved.reason !== "the cache already has it") {
			logCacheOnce(cache, log, `the dependency cache keeps nothing: ${saved.reason}`);
		}
	} catch (error) {
		log(`the dependency cache could not keep ${task.id}'s dependencies: ${errorMessage(error)}`);
	}
}

function formatMegabytes(bytes: number): string {
	return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function commandDir(root: string, workingDirectory: string | undefined): string {
	return workingDirectory ? join(root, workingDirectory) : root;
}

function commitMessage(task: Task, attempt: number): string {
	const subject = shortTitle(task.title);
	return `${subject}\n\n${task.brief}\n\nRelay queue task ${task.id}, attempt ${attempt} of ${task.maxAttempts}.`;
}

function describeDuration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	return minutes > 0 ? `${minutes} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
