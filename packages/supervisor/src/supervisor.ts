import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { formatGateFailure, runGates } from "./gates.js";
import {
	addDetachedWorktree,
	checkoutBranchAtHead,
	commitAll,
	commitsAhead,
	ensureWorktree,
	headCommit,
	removeWorktree,
	worktreeFingerprint,
} from "./git.js";
import type { QueueStore } from "./store.js";
import type { AttemptOutcome, AttemptRecord, PullRequestRef, Task, TaskPublisher, TaskRunner } from "./types.js";

const DEFAULT_GATE_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_POLL_MS = 5000;
const MAX_HISTORY_DETAIL_CHARS = 2000;

export interface SupervisorOptions {
	repo: string;
	store: QueueStore;
	runner: TaskRunner;
	worktreesDir: string;
	concurrency?: number;
	/** Keep polling for new tasks instead of exiting when the queue is drained. */
	watch?: boolean;
	pollMs?: number;
	/** Epoch ms after which no new attempt starts. Running attempts finish. */
	deadline?: number;
	/** Model spend in US dollars after which no new attempt starts. Running attempts finish. */
	budgetUsd?: number;
	gateTimeoutMs?: number;
	/** Wall clock for one agent run. A run still going then is aborted, and the attempt counts as failed. */
	attemptTimeoutMs?: number;
	/** Extra environment for setup and gate commands. */
	env?: Record<string, string>;
	/** Pushes done tasks and opens pull requests. A failure is recorded and never undoes a verified task. */
	publisher?: TaskPublisher;
	signal?: AbortSignal;
	log?: (line: string) => void;
}

export interface SupervisorSummary {
	done: number;
	blocked: number;
	retried: number;
	interrupted: number;
	/** What this run's attempts spent on models, in US dollars. */
	costUsd: number;
}

class SetupFailed extends Error {}

export async function runSupervisor(options: SupervisorOptions): Promise<SupervisorSummary> {
	const summary: SupervisorSummary = { done: 0, blocked: 0, retried: 0, interrupted: 0, costUsd: 0 };
	const log = options.log ?? (() => {});
	for (const task of await options.store.recoverInterrupted()) {
		log(`${task.id} recovered: previous supervisor stopped mid-attempt`);
	}
	const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 1));
	await Promise.all(Array.from({ length: concurrency }, () => work(options, summary, log)));
	if (budgetSpent(options, summary)) {
		log(
			`spend budget reached: ${formatUsd(summary.costUsd)} of ${formatUsd(options.budgetUsd ?? 0)}, so no new attempts start`,
		);
	}
	return summary;
}

async function work(options: SupervisorOptions, summary: SupervisorSummary, log: (line: string) => void) {
	while (!options.signal?.aborted) {
		if (options.deadline !== undefined && Date.now() >= options.deadline) {
			return;
		}
		if (budgetSpent(options, summary)) {
			return;
		}
		const task = await options.store.claimNext();
		if (!task) {
			if (!options.watch) {
				return;
			}
			try {
				await sleep(options.pollMs ?? DEFAULT_POLL_MS, undefined, { signal: options.signal });
			} catch {
				return;
			}
			continue;
		}
		await runAttempt(task, options, summary, log);
	}
}

async function runAttempt(
	task: Task,
	options: SupervisorOptions,
	summary: SupervisorSummary,
	log: (line: string) => void,
): Promise<void> {
	const { store, signal } = options;
	const queue = await store.read();
	const gates = task.gates.length > 0 ? task.gates : queue.defaultGates;
	const setup = queue.setup ?? [];
	const attempt = task.attempts + 1;
	const startedAt = Date.now();
	const worktree = join(options.worktreesDir, task.id);
	const timeoutMs = options.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
	let costUsd: number | undefined;
	const record = (outcome: AttemptOutcome, detail?: string): AttemptRecord => ({
		attempt,
		startedAt,
		finishedAt: Date.now(),
		outcome,
		detail: detail?.slice(-MAX_HISTORY_DETAIL_CHARS),
		costUsd,
	});

	if (gates.length === 0) {
		const reason =
			"No gates configured. Add gates to the task or set queue default gates; unverified work is never marked done.";
		await store.update(task.id, (current) => {
			current.status = "blocked";
			current.lastFailure = reason;
			current.finishedAt = Date.now();
		});
		await store.appendEvent({ type: "blocked", taskId: task.id, reason: "no_gates" });
		summary.blocked++;
		log(`${task.id} blocked: no gates`);
		return;
	}

	log(`${task.id} attempt ${attempt}/${task.maxAttempts} started`);
	await store.appendEvent({ type: "attempt_start", taskId: task.id, attempt });

	let outcome: AttemptOutcome;
	let failure: string;
	// Only a failed check shows that an attempt made no progress. A failed agent run, such as a provider outage,
	// says nothing about the work, so it never blocks the task early.
	let checked = false;
	try {
		const created = await ensureWorktree(options.repo, worktree, task.branch, queue.baseBranch);
		if (setup.length > 0 && (created || !task.setupCompleted)) {
			log(`${task.id} preparing worktree`);
			const report = await runGates(setup, worktree, { timeoutMs, signal, env: options.env });
			signal?.throwIfAborted();
			if (!report.passed) {
				throw new SetupFailed(formatGateFailure(report));
			}
			await store.update(task.id, (current) => {
				current.setupCompleted = true;
			});
		}
		const agentError = await runAgent(task, attempt, gates, worktree, options, (spent) => {
			costUsd = spent;
			summary.costUsd += spent;
		});
		signal?.throwIfAborted();
		if (agentError) {
			outcome = "error";
			failure = `The agent run failed: ${agentError}`;
		} else {
			await checkoutBranchAtHead(worktree, task.branch);
			await commitAll(worktree, commitMessage(task, attempt));
			const head = await headCommit(worktree);
			const verificationFailure = await verifyCommit(options, task, head, setup, gates, timeoutMs);
			signal?.throwIfAborted();
			if (verificationFailure === undefined) {
				const changed = (await commitsAhead(options.repo, queue.baseBranch, head).catch(() => 1)) > 0;
				const commit = changed ? head : undefined;
				await removeWorktree(options.repo, worktree).catch((error: unknown) => {
					log(`${task.id} could not remove its worktree ${worktree}: ${errorMessage(error)}`);
				});
				const passed = record("passed", commit ? `commit ${commit}` : "gates passed with no changes");
				const published = await publish(
					options,
					{ ...task, attempts: attempt, commit, history: [...task.history, passed] },
					gates,
				);
				await store.update(task.id, (current) => {
					current.status = "done";
					current.attempts = attempt;
					current.commit = commit;
					current.lastFailure = undefined;
					current.lastFingerprint = undefined;
					current.setupCompleted = undefined;
					current.pullRequest = published.pullRequest;
					current.publishError = published.error;
					current.finishedAt = Date.now();
					current.history.push(passed);
				});
				await store.appendEvent({
					type: "done",
					taskId: task.id,
					attempt,
					commit,
					pullRequest: published.pullRequest?.url,
					publishError: published.error,
				});
				summary.done++;
				const where = published.pullRequest
					? published.pullRequest.url
					: `${task.branch}${commit ? ` (${commit.slice(0, 10)})` : " (no changes)"}`;
				log(`${task.id} done: ${where}`);
				if (published.error) {
					log(`${task.id} verified and committed, but opening the pull request failed: ${published.error}`);
				}
				return;
			}
			outcome = "gate_failed";
			failure = verificationFailure;
			checked = true;
		}
	} catch (error) {
		if (signal?.aborted) {
			await store.update(task.id, (current) => {
				current.status = "pending";
				current.history.push(record("interrupted", "supervisor was stopped"));
			});
			await store.appendEvent({ type: "interrupted", taskId: task.id, attempt });
			summary.interrupted++;
			log(`${task.id} interrupted, back in the queue`);
			return;
		}
		outcome = "error";
		checked = error instanceof SetupFailed;
		failure =
			error instanceof SetupFailed ? `Preparing the worktree failed.\n\n${error.message}` : errorMessage(error);
	}

	const fingerprint = await worktreeFingerprint(worktree).catch(() => undefined);
	if (checked && fingerprint !== undefined && fingerprint === task.lastFingerprint) {
		outcome = "no_progress";
		failure = `Two consecutive attempts left the worktree unchanged; stopping instead of retrying.\n\n${failure}`;
	}
	const exhausted = outcome === "no_progress" || attempt >= task.maxAttempts;
	await store.update(task.id, (current) => {
		current.attempts = attempt;
		current.status = exhausted ? "blocked" : "pending";
		current.lastFailure = failure;
		current.lastFingerprint = fingerprint;
		if (exhausted) {
			current.finishedAt = Date.now();
		}
		current.history.push(record(outcome, failure));
	});
	await store.appendEvent({ type: exhausted ? "blocked" : "retry", taskId: task.id, attempt, outcome });
	if (exhausted) {
		summary.blocked++;
		log(`${task.id} blocked after attempt ${attempt} (${outcome}); worktree kept at ${worktree}`);
	} else {
		summary.retried++;
		log(`${task.id} attempt ${attempt} ${outcome}, retrying`);
	}
}

/** Runs the agent once. Returns why the run failed, or undefined when it finished. A supervisor stop is rethrown. */
async function runAgent(
	task: Task,
	attempt: number,
	gates: string[],
	worktree: string,
	options: SupervisorOptions,
	onCost: (costUsd: number) => void,
): Promise<string | undefined> {
	const { store, signal, attemptTimeoutMs } = options;
	const deadline = new AbortController();
	const timer = attemptTimeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(), attemptTimeoutMs);
	const runSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
	const outOfTime = `it did not finish within ${describeDuration(attemptTimeoutMs ?? 0)} and was stopped`;
	let sessionFile = task.sessionFile;
	const saveSessionFile = async (file: string) => {
		if (file === sessionFile) {
			return;
		}
		sessionFile = file;
		await store.update(task.id, (current) => {
			current.sessionFile = file;
		});
	};
	try {
		const result = await options.runner.run({
			task,
			cwd: worktree,
			attempt,
			gates,
			feedback: task.lastFailure,
			signal: runSignal,
			onSessionFile: saveSessionFile,
			onCost,
		});
		if (result.sessionFile) {
			await saveSessionFile(result.sessionFile);
		}
		return result.error && deadline.signal.aborted ? outOfTime : result.error;
	} catch (error) {
		if (signal?.aborted || !deadline.signal.aborted) {
			throw error;
		}
		return outOfTime;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Runs setup and the gates in a clean checkout of `head`, so only committed work is verified: files git ignores in the
 * task worktree are not there. Returns why verification failed, or undefined when every gate passed.
 */
async function verifyCommit(
	options: SupervisorOptions,
	task: Task,
	head: string,
	setup: string[],
	gates: string[],
	timeoutMs: number,
): Promise<string | undefined> {
	const dir = join(options.worktreesDir, `${task.id}.verify`);
	const commandOptions = { timeoutMs, signal: options.signal, env: options.env };
	const where = `The gates ran in a clean checkout of commit ${head.slice(0, 12)}, which holds only committed files; anything git ignores in the worktree is not there.`;
	await discardWorktree(options.repo, dir);
	await addDetachedWorktree(options.repo, dir, head);
	try {
		if (setup.length > 0) {
			const report = await runGates(setup, dir, commandOptions);
			if (!report.passed) {
				return `${where} Preparing that checkout failed.\n\n${formatGateFailure(report)}`;
			}
		}
		const report = await runGates(gates, dir, commandOptions);
		return report.passed ? undefined : `${where}\n\n${formatGateFailure(report)}`;
	} finally {
		await discardWorktree(options.repo, dir);
	}
}

async function discardWorktree(repo: string, dir: string): Promise<void> {
	await removeWorktree(repo, dir).catch(() => undefined);
	await rm(dir, { recursive: true, force: true });
}

async function publish(
	options: SupervisorOptions,
	task: Task,
	gates: string[],
): Promise<{ pullRequest?: PullRequestRef; error?: string }> {
	if (!options.publisher || !task.commit) {
		return {};
	}
	try {
		return { pullRequest: await options.publisher.publish(task, gates) };
	} catch (error) {
		return { error: errorMessage(error) };
	}
}

function budgetSpent(options: SupervisorOptions, summary: SupervisorSummary): boolean {
	return options.budgetUsd !== undefined && summary.costUsd >= options.budgetUsd;
}

function commitMessage(task: Task, attempt: number): string {
	const firstLine = task.prompt.split("\n", 1)[0].trim();
	const subject = firstLine.length > 64 ? `${firstLine.slice(0, 61)}...` : firstLine;
	return `supervisor(${task.id}): ${subject}\n\n${task.prompt}\n\nAttempt ${attempt} of ${task.maxAttempts}.`;
}

function describeDuration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	return minutes > 0 ? `${minutes} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
}

function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
