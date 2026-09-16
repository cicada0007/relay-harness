import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type BlueprintScope, DEFAULT_SCOPE_ALLOW, DEFAULT_SCOPE_DENY, JUNIT_DIR } from "./blueprint.js";
import type { RunReview, TaskReview } from "./consult.js";
import type { RunEventLog } from "./events.js";
import { type GateReport, type GateRun, runGates } from "./gates.js";
import {
	addDetachedWorktree,
	changedFilesBetween,
	changedFilesSince,
	checkoutBranchAtHead,
	commitAll,
	commitFiles,
	diffBetween,
	ensureWorktree,
	excludeFromCommits,
	fileChangesBetween,
	headCommit,
	removeWorktree,
} from "./git.js";
import { readPlanRecord } from "./plans.js";
import { collectReport, type PendingAttempt, parseEventLog } from "./report/collect.js";
import { shortTitle, TASK_REPORTS_DIR, taskReportPath } from "./report/format.js";
import { parseJUnit, totalsOf } from "./report/junit.js";
import type { LearningEntry } from "./report/model.js";
import { renderReport } from "./report/render.js";
import { checkScope, describeScopeViolations } from "./scope.js";
import type { QueueStore } from "./store.js";
import type {
	AttemptOutcome,
	AttemptRecord,
	CollectedTests,
	GateResult,
	PublishContext,
	PullRequestRef,
	ResumedUsage,
	RetryBrief,
	ReviewOutcome,
	RunResult,
	RunReviewInput,
	StuckReport,
	Task,
	TaskEvent,
	TaskPublisher,
	TaskReviewer,
	TaskRouter,
	TaskRunner,
} from "./types.js";

const DEFAULT_GATE_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_HISTORY_DETAIL_CHARS = 2000;
/** How much of a task's diff the Decider reads when it reviews the task, and of all the run's diffs for the run (D-49). */
const TASK_REVIEW_DIFF_CHARS = 60_000;
const RUN_REVIEW_DIFF_CHARS = 120_000;
const DEFAULT_SCOPE: BlueprintScope = { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };

/** The note an agent leaves at the root of its worktree when something outside the worktree blocks it (D-38). */
export const BLOCKED_NOTE = "BLOCKED.md";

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
}

export interface SupervisorOptions {
	repo: string;
	store: QueueStore;
	runner: TaskRunner;
	/** Fixes each task's worker model before its first attempt (D-46). Without one, tasks run on the runner's model. */
	router?: TaskRouter;
	/** Reviews each verified task, and the run once it ends, with the Decider (D-49). */
	reviewer?: TaskReviewer;
	commands: QueueCommands;
	worktreesDir: string;
	/** `owner/name` on GitHub, so a task report refers to an issue in the same repository as `#n`. */
	fullName?: string;
	/** Receives every run and task state change. */
	events?: RunEventLog;
	/** Also told about every task state change, for example to record it in the task's session. Failures are logged, never fatal. */
	onTaskEvent?: (task: Task, event: TaskEvent) => Promise<void> | void;
	concurrency?: number;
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
	signal?: AbortSignal;
	log?: (line: string) => void;
}

/** Why a run stopped claiming tasks. */
export type StopReason = "drained" | "until" | "spend_cap" | "stopped";

export interface SupervisorSummary {
	verified: number;
	parked: number;
	retried: number;
	interrupted: number;
	/** What this run's attempts spent on models, in US dollars. */
	costUsd: number;
	stopReason: StopReason;
}

class PreparationFailed extends Error {
	constructor(
		readonly stage: "initialize" | "maintenance",
		readonly report: GateReport,
	) {
		super(`Preparing the worktree failed during ${stage}.\n\n${describeFailedRun(report)}`);
	}

	get command(): string | undefined {
		return this.report.runs.at(-1)?.command;
	}
}

export async function runSupervisor(options: SupervisorOptions): Promise<SupervisorSummary> {
	if (options.commands.gates.length === 0) {
		throw new Error(
			"The blueprint has no test, lint or build command, so no task could be verified. Add at least one to .relay/blueprint.yaml.",
		);
	}
	const summary: SupervisorSummary = {
		verified: 0,
		parked: 0,
		retried: 0,
		interrupted: 0,
		costUsd: 0,
		stopReason: "drained",
	};
	const log = options.log ?? (() => {});
	// D-45: JUnit output the gates write, in a task's worktree as in a clean checkout, never lands in a commit.
	await excludeFromCommits(options.repo, `/${JUNIT_DIR}/`).catch((error: unknown) => {
		log(`could not keep ${JUNIT_DIR} out of commits: ${errorMessage(error)}`);
	});
	const recovered = await options.store.recoverInterrupted();
	for (const task of recovered.requeued) {
		log(`${task.id} back in the queue: a previous run stopped mid-attempt`);
		await emit(options, log, task, { type: "task.requeued", reason: "a previous run stopped mid-attempt" });
	}
	for (const task of recovered.parked) {
		// D-41: runs kept stopping during this attempt, so it no longer holds the queue.
		summary.parked++;
		await commitRecoveredTaskReport(task, options, log);
		log(`${task.id} parked: ${task.parkedReason}`);
		await emit(options, log, task, { type: "task.parked", reason: task.parkedReason });
	}
	const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 1));
	const worked: string[] = [];
	await Promise.all(Array.from({ length: concurrency }, () => work(options, summary, log, worked)));
	await reviewRun(options, summary, log, worked);
	if (options.signal?.aborted) {
		summary.stopReason = "stopped";
	}
	return summary;
}

async function work(
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
	worked: string[],
) {
	while (!options.signal?.aborted) {
		if (options.deadline !== undefined && Date.now() >= options.deadline) {
			summary.stopReason = "until";
			return;
		}
		if (options.spendCapUsd !== undefined && summary.costUsd >= options.spendCapUsd) {
			summary.stopReason = "spend_cap";
			return;
		}
		const claim = await options.store.claimNext();
		for (const parked of claim.parked) {
			summary.parked++;
			log(`${parked.id} parked: ${parked.parkedReason}`);
			await emit(options, log, parked, { type: "task.parked", reason: parked.parkedReason });
		}
		if (!claim.task) {
			return;
		}
		if (!worked.includes(claim.task.id)) {
			worked.push(claim.task.id);
		}
		await runAttempt(claim.task, options, summary, log);
	}
}

async function runAttempt(
	claimed: Task,
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
): Promise<void> {
	const { store, signal, commands } = options;
	let task = claimed;
	const queue = await store.read();
	const upstream = task.dependsOn === undefined ? undefined : queue.tasks.find((c) => c.id === task.dependsOn);
	const base = upstream ? upstream.branch : queue.baseBranch;
	const attempt = task.attempts + 1;
	const startedAt = Date.now();
	const worktree = join(options.worktreesDir, task.id);
	const commandOptions = { timeoutMs: options.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS, signal, env: options.env };
	let costUsd: number | undefined;
	let turns: number | undefined;
	let budget: AttemptRecord["budget"];
	const record = (outcome: AttemptOutcome, extra: Partial<AttemptRecord> = {}): AttemptRecord => ({
		attempt,
		startedAt,
		finishedAt: Date.now(),
		outcome,
		...(costUsd === undefined ? {} : { costUsd }),
		...(turns === undefined ? {} : { turns }),
		...(budget ? { budget } : {}),
		...extra,
		...(extra.detail === undefined ? {} : { detail: extra.detail.slice(-MAX_HISTORY_DETAIL_CHARS) }),
	});

	log(`${task.id} attempt ${attempt}/${task.maxAttempts} started on ${task.branch} from ${base}`);
	await emit(options, log, task, {
		type: "attempt.started",
		attempt,
		branch: task.branch,
		base,
		...(task.route ? { model: task.route.model, tier: task.route.tier } : {}),
	});

	let outcome: AttemptOutcome;
	let failure: string;
	let failingCommand: string | undefined;
	let gates: GateResult[] | undefined;
	let commit: string | undefined;
	let changedFiles: string[] | undefined;
	try {
		if (options.router && !task.route) {
			task = await routeTask(task, options.router, options, summary, log);
			signal?.throwIfAborted();
		}
		const created = await ensureWorktree(options.repo, worktree, task.branch, base);
		const workDir = commandDir(worktree, commands.workingDirectory);
		if (commands.initialize.length > 0 && (created || !task.initialized)) {
			log(`${task.id} initializing its worktree`);
			const report = await runGates(commands.initialize, workDir, commandOptions);
			signal?.throwIfAborted();
			if (!report.passed) {
				throw new PreparationFailed("initialize", report);
			}
			await store.update(task.id, (current) => {
				current.initialized = true;
			});
		}
		if (commands.maintenance.length > 0) {
			const report = await runGates(commands.maintenance, workDir, commandOptions);
			signal?.throwIfAborted();
			if (!report.passed) {
				throw new PreparationFailed("maintenance", report);
			}
		}
		const retry = attempt > 1 ? await retryBrief(worktree, base, task) : undefined;
		const result = await runAgent(
			task,
			attempt,
			worktree,
			base,
			retry,
			options,
			(spent) => {
				costUsd = spent;
				summary.costUsd += spent;
			},
			(spent) => {
				summary.costUsd += spent;
			},
		);
		signal?.throwIfAborted();
		turns = result.turns;
		budget = result.budget;
		if (result.resumed) {
			// D-42: a run that died left no record of what it used, but its checkpoint did. This record takes the part no
			// earlier record of the attempt holds.
			const unrecorded = unrecordedUsage(task, attempt, result.resumed);
			costUsd = (costUsd ?? 0) + unrecorded.costUsd;
			turns = (turns ?? 0) + unrecorded.turns;
		}
		if (result.error) {
			outcome = "error";
			failure = `The agent run failed: ${result.error}`;
		} else {
			if (result.stoppedAtTurnBudget) {
				log(`${task.id} used its ${task.budgets.turns} turns; verifying what it did`);
			}
			await checkoutBranchAtHead(worktree, task.branch);
			await commitAll(worktree, commitMessage(task, attempt));
			const head = await headCommit(worktree);
			changedFiles = await changedFilesBetween(options.repo, base, head);
			if (changedFiles.includes(BLOCKED_NOTE)) {
				// D-38: the agent says something outside the worktree stops it, and a second attempt would meet the same wall.
				outcome = "blocked";
				commit = head;
				failure = describeBlocked(await readFile(join(worktree, BLOCKED_NOTE), "utf8").catch(() => ""));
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
					const verification = await verifyCommit(options, task, head, commandOptions);
					signal?.throwIfAborted();
					gates = verification.gates;
					for (const tests of verification.tests) {
						await emit(options, log, task, { type: "check.tests", attempt, ...tests });
					}
					if (verification.failure === undefined) {
						await finishVerified(task, options, summary, log, {
							attempt,
							base,
							head,
							worktree,
							changedFiles,
							passed: record("verified", {
								detail: `commit ${head}`,
								gates: verification.gates,
								commit: head,
							}),
						});
						return;
					}
					outcome = "gate_failed";
					failure = verification.failure;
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

	const exhausted = attempt >= task.maxAttempts || outcome === "blocked" || outcome === "stuck";
	const failed = record(outcome, {
		detail: failure,
		...(gates ? { gates } : {}),
		...(commit ? { commit } : {}),
		...(failingCommand ? { failingCommand } : {}),
	});
	let reportPath: string | undefined;
	if (exhausted && existsSync(join(worktree, ".git"))) {
		const report = await commitTaskReport(options, task, worktree, base, log, {
			record: failed,
			state: "parked",
			parkedReason: parkReason(failure, attempt, task.maxAttempts),
		});
		reportPath = report.path;
	}
	const saved = await store.update(task.id, (current) => {
		current.attempts = attempt;
		current.recoveries = undefined;
		current.status = exhausted ? "parked" : "queued";
		current.lastFailure = failure;
		if (exhausted) {
			current.parkedReason = parkReason(failure, attempt, task.maxAttempts);
			current.finishedAt = Date.now();
		}
		if (reportPath) {
			current.reportPath = reportPath;
		}
		current.history.push(failed);
	});
	await emit(options, log, saved, attemptFinished(failed));
	if (exhausted) {
		summary.parked++;
		await emit(options, log, saved, { type: "task.parked", attempt, outcome, reason: saved.parkedReason });
		log(`${task.id} parked after attempt ${attempt}: ${saved.parkedReason}; worktree kept at ${worktree}`);
	} else {
		summary.retried++;
		await emit(options, log, saved, { type: "task.retry", attempt, outcome, failingCommand });
		log(`${task.id} attempt ${attempt} not verified (${outcome}); it gets one more`);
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
		const outcome = await reviewer.reviewTask({
			task,
			request: await requestOf(options, task),
			changes,
			diff,
			...(signal ? { signal } : {}),
		});
		summary.costUsd += outcome.costUsd;
		await emit(options, log, task, { type: "review.final", scope: "task", ...reviewFields(outcome) });
		log(
			`${task.id} reviewed by the Decider${outcome.review ? "" : `: no review (${outcome.note ?? outcome.skipped ?? "no answer"})`}`,
		);
	} catch (error) {
		signal?.throwIfAborted();
		log(`${task.id} could not be reviewed: ${errorMessage(error)}`);
	}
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
		for (const task of worked) {
			const request = await requestOf(options, task);
			if (!requests.includes(request)) {
				requests.push(request);
			}
			const upstream = task.dependsOn === undefined ? undefined : queue.tasks.find((c) => c.id === task.dependsOn);
			const base = upstream ? upstream.branch : queue.baseBranch;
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
			tasks.push({ task, changes, diff });
		}
		const outcome = await reviewer.reviewRun({ requests, tasks, ...(signal ? { signal } : {}) });
		summary.costUsd += outcome.costUsd;
		await options.events?.append({ type: "review.final", scope: "run", ...reviewFields(outcome) });
		log(
			`the Decider reviewed the run${outcome.review ? "" : `: no review (${outcome.note ?? outcome.skipped ?? "no answer"})`}`,
		);
	} catch (error) {
		log(`the run could not be reviewed: ${errorMessage(error)}`);
	}
}

/** The request a task came from: its plan's prompt (D-47), or its own brief. */
async function requestOf(options: SupervisorOptions, task: Task): Promise<string> {
	const plan = task.planId ? await readPlanRecord(options.store.dir, task.planId) : undefined;
	return plan?.prompt ?? task.brief;
}

function reviewFields(outcome: ReviewOutcome<TaskReview | RunReview>): Record<string, unknown> {
	const { review } = outcome;
	return {
		...(review ? { summary: review.summary, needsYou: review.needsYou } : {}),
		...(review && "changes" in review ? { changes: review.changes } : {}),
		...(outcome.decider ? { decider: outcome.decider } : {}),
		costUsd: outcome.costUsd,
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
		`${task.id} runs on ${route.model} (${route.tier} tier, row ${route.row})${routed.note ? `: ${routed.note}` : ""}`,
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
		...(routed.skipped ? { skipped: routed.skipped } : {}),
		...(routed.note ? { note: routed.note } : {}),
	});
	return saved;
}

/** What a resumed attempt had used by its checkpoint, less what earlier records of the attempt already hold. */
function unrecordedUsage(task: Task, attempt: number, resumed: ResumedUsage): ResumedUsage {
	const earlier = task.history.filter((entry) => entry.attempt === attempt);
	const turns = earlier.reduce((total, entry) => total + (entry.turns ?? 0), 0);
	const costUsd = earlier.reduce((total, entry) => total + (entry.costUsd ?? 0), 0);
	return { turns: Math.max(0, resumed.turns - turns), costUsd: Math.max(0, resumed.costUsd - costUsd) };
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
	const upstream = task.dependsOn === undefined ? undefined : queue.tasks.find((c) => c.id === task.dependsOn);
	const base = upstream ? upstream.branch : queue.baseBranch;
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
		head: string;
		worktree: string;
		changedFiles: string[];
		passed: AttemptRecord;
	},
): Promise<void> {
	const { attempt, base, head, worktree, changedFiles, passed } = done;
	const verified: Task = {
		...task,
		status: "verified",
		attempts: attempt,
		commit: head,
		history: [...task.history, passed],
	};
	delete verified.lastFailure;
	await reviewTask(options, task, summary, log, base, head);
	// D-35: the gates ran on `head`; the report is its own commit on top, and the pull request's body is the same text.
	const report = await commitTaskReport(options, task, worktree, base, log, { record: passed, state: "verified" });
	const reportPath = report.path;
	await removeWorktree(options.repo, worktree).catch((error: unknown) => {
		log(`${task.id} could not remove its worktree ${worktree}: ${errorMessage(error)}`);
	});
	const published = await publish(options, verified, {
		gates: passed.gates ?? [],
		baseBranch: base,
		changedFiles,
		...(report.text ? { report: report.text } : {}),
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
		if (reportPath) {
			current.reportPath = reportPath;
		}
		current.history.push(passed);
	});
	await emit(options, log, saved, attemptFinished(passed));
	summary.verified++;
	await emit(options, log, saved, {
		type: "task.verified",
		attempt,
		commit: head,
		pullRequest: published.pullRequest?.url,
		publishError: published.error,
	});
	log(
		`${task.id} verified: ${published.pullRequest ? published.pullRequest.url : `${task.branch} (${head.slice(0, 10)})`}`,
	);
	if (published.error) {
		log(`${task.id} is verified and committed, but opening the pull request failed: ${published.error}`);
	}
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
	onCost: (costUsd: number) => void,
	onDeciderCost: (costUsd: number) => void,
): Promise<RunResult> {
	const { store, signal, attemptTimeoutMs } = options;
	const deadline = new AbortController();
	const timer = attemptTimeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(), attemptTimeoutMs);
	const runSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
	const outOfTime = `it did not finish within ${describeDuration(attemptTimeoutMs ?? 0)} and was stopped`;
	let sessionFile = task.sessionFile;
	let progress: Promise<void> = Promise.resolve();
	const saveSessionFile = async (file: string) => {
		if (file === sessionFile) {
			return;
		}
		sessionFile = file;
		await store.update(task.id, (current) => {
			current.sessionFile = file;
		});
	};
	const logEvent = (event: TaskEvent) => {
		const events = options.events;
		if (events) {
			// In order, and awaited before the attempt is recorded, so the log never ends a turn short.
			progress = progress.then(() => events.append({ ...event, taskId: task.id, attempt })).catch(() => {});
		}
	};
	try {
		const result = await options.runner.run({
			task,
			cwd: worktree,
			attempt,
			gates: options.commands.gates,
			base,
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

/**
 * Runs initialize, maintenance and the gates in a clean checkout of `head`, so only committed work is verified: files
 * git ignores in the task worktree are not there.
 */
async function verifyCommit(
	options: SupervisorOptions,
	task: Task,
	head: string,
	commandOptions: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<{ gates: GateResult[]; failure?: string; failingCommand?: string; tests: CollectedTests[] }> {
	const { commands } = options;
	const dir = join(options.worktreesDir, `${task.id}.verify`);
	const where = `a clean checkout of commit ${head.slice(0, 12)}`;
	await discardWorktree(options.repo, dir);
	await addDetachedWorktree(options.repo, dir, head);
	try {
		const workDir = commandDir(dir, commands.workingDirectory);
		for (const [stage, list] of [
			["initialize", commands.initialize],
			["maintenance", commands.maintenance],
		] as const) {
			if (list.length === 0) {
				continue;
			}
			const report = await runGates(list, workDir, commandOptions);
			if (!report.passed) {
				return {
					gates: [],
					failure: `Preparing ${where} failed during ${stage}.\n\n${describeFailedRun(report)}`,
					failingCommand: report.runs.at(-1)?.command,
					tests: [],
				};
			}
		}
		const report = await runGates(commands.gates, workDir, commandOptions);
		const gates = report.runs.map(toGateResult);
		const tests = await collectTests(options, report.runs, workDir);
		if (report.passed) {
			return { gates, tests };
		}
		const failed = report.runs.at(-1);
		return {
			gates,
			tests,
			failure: `${describeFailedRun(report, where)}\nThat checkout holds only committed files; anything git ignores in the worktree is not there.`,
			failingCommand: failed?.command,
		};
	} finally {
		await discardWorktree(options.repo, dir);
	}
}

/** Copies each gate's JUnit output out of the clean checkout into the run's artifacts, and counts its tests (D-45). */
async function collectTests(
	options: SupervisorOptions,
	runs: readonly GateRun[],
	workDir: string,
): Promise<CollectedTests[]> {
	const { events } = options;
	const junit = options.commands.junit ?? {};
	if (!events) {
		return [];
	}
	const collected: CollectedTests[] = [];
	for (const run of runs) {
		const declared = junit[run.command];
		if (!declared) {
			continue;
		}
		for (const file of await junitFiles(join(workDir, declared))) {
			const xml = await readFile(file, "utf8");
			const digest = createHash("sha256").update(xml).digest("hex");
			const artifact = `artifacts/${digest}.xml`;
			await mkdir(join(events.dir, "artifacts"), { recursive: true });
			await writeFile(join(events.dir, artifact), xml);
			collected.push({ command: run.command, artifact, digest, ...totalsOf(parseJUnit(xml)) });
		}
	}
	return collected;
}

/** The JUnit file at `path`, or the XML files in the folder at `path`; none when nothing is there. */
async function junitFiles(path: string): Promise<string[]> {
	const info = await stat(path).catch(() => undefined);
	if (info?.isFile()) {
		return [path];
	}
	if (!info?.isDirectory()) {
		return [];
	}
	return (await readdir(path))
		.filter((name) => name.endsWith(".xml"))
		.sort()
		.map((name) => join(path, name));
}

async function retryBrief(worktree: string, base: string, task: Task): Promise<RetryBrief | undefined> {
	if (!task.lastFailure) {
		return undefined;
	}
	const last = [...task.history].reverse().find((entry) => entry.outcome !== "interrupted");
	return {
		failure: task.lastFailure,
		...(last?.failingCommand ? { failingCommand: last.failingCommand } : {}),
		changedFiles: await changedFilesSince(worktree, base).catch(() => []),
	};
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
		await options.onTaskEvent?.(task, full);
	} catch (error) {
		log(`${task.id} could not record ${event.type}: ${errorMessage(error)}`);
	}
}

async function discardWorktree(repo: string, dir: string): Promise<void> {
	await removeWorktree(repo, dir).catch(() => undefined);
	await rm(dir, { recursive: true, force: true });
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
	const how = failed.timedOut ? "timed out" : `exited ${failed.exitCode ?? "without a code"}`;
	return `Gate \`${failed.command}\` ${how}${where ? ` in ${where}` : ""}.\n\n${failed.output}`.trimEnd();
}

/** The agent's own account of what blocks it (D-38): the opening of its note, then the whole note. */
function describeBlocked(note: string): string {
	const body = note.trim();
	return `The agent reported it is blocked: ${blockedReason(body)}\n\n${body.slice(0, 1800)}`;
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
		return "no reason given in BLOCKED.md";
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

/** Leaves room for the "The agent reported it is blocked: " prefix inside the 200 characters a parked reason keeps. */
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
		...(record.commit ? { commit: record.commit } : {}),
		...(record.failingCommand ? { failingCommand: record.failingCommand } : {}),
		...(record.budget ? { budget: record.budget } : {}),
		...(record.gates && record.gates.length > 0 ? { gates: record.gates } : {}),
		...(record.detail ? { detail: record.detail.split("\n", 1)[0] } : {}),
	};
}

function parkReason(failure: string, attempt: number, maxAttempts: number): string {
	const first = (failure.split("\n", 1)[0] ?? "").trim();
	const reason = first.length > 200 ? `${first.slice(0, 197)}...` : first;
	return `${reason} (attempt ${attempt} of ${maxAttempts})`;
}

function toGateResult(run: GateRun): GateResult {
	return { command: run.command, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs };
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
