/**
 * WORKING A GITHUB TASK (D-102): from the issue relayevals.com handed over to its pull request.
 *
 * Every turn of the sync loop moves each unfinished task on by one step, in the background, so a clone or a push never
 * holds up a sync:
 *
 * - **accepted → queued.** A token for the repository from relayevals.com (`site.ts`); the repository found among this
 *   machine's queues, or cloned into the agent folder's `repos/` with that token (`cloneRepository`, so a private one
 *   can be); its queue opened, or made; the issue read from GitHub, and the comment that asked when it was a mention;
 *   the issue added as a task, as `relay queue add #<n>` adds one (D-28: its title, its text and its link, and the
 *   source that makes the pull request say "Closes #<n>"), past the plan's gate; then a run started on the queue, as
 *   relayevals.com's "Run" starts one (unattended: on Free, the plan's own sentence and nothing starts). The queue run
 *   works it as it works every task: through the meta-harness when RELAY_META is on (D-98), otherwise the normal queue.
 * - **queued → opened or stopped.** The queue task is read: its pull request is the answer. A verified task the run
 *   could not publish (this machine has no GitHub token, or its token cannot push there) is published here, with the
 *   existing publisher and the App's token, so the pull request links the issue all the same, and carries the
 *   verifier's proof of the verified attempt when the meta run kept one (D-103, amended 25 Oct 2026). Set aside, taken off the
 *   queue, or verified with nothing changed, it stopped, and the reason is the queue's own words. A run that ended
 *   while the task still waits is started again, at most every five minutes.
 *
 * A FOLLOW-UP ON A PULL REQUEST Relay opened (`github.pull_request`, 25 Oct 2026) goes the same way, with three
 * differences. The pull request is read from GitHub (it must be open, and its branch in this repository), its branch is
 * fetched with the App's token, and the task added is the queue's follow-up (`followsUp`): it starts from that branch
 * as GitHub has it, and the publisher pushes its commit to that branch rather than opening another pull request
 * (`publish.ts`). Its brief is the pull request's title and link, then what was asked: the comment, or the review and
 * its comments on lines. Its answer is the same pull request.
 *
 * A TASK RELAYEVALS.COM TOLD THIS MACHINE TO STOP (`github.stop`: it had gone quiet, and another machine has it now) is
 * already `stopped` with `cancel`; here its queue task is cancelled, if it is queued or running, as Cancel on the
 * panel cancels one, and `cancel` is cleared once it is. A step under way when the stop came finishes without moving
 * the task on.
 *
 * A CORRECTION OF THE REQUIREMENTS (`github.requirements`, 30 Oct 2026), which `command.ts` recorded on a task still
 * being worked, is carried out here in two turns. First the reply is read from GitHub with the App's token and added to
 * the queue task's brief, the attempt's kept plan is forgotten (and a list the person edited, which Understand would
 * otherwise keep), and an attempt under way is paused, as Pause on the panel pauses one: its arms stop at the end of
 * their turn and the task goes back to the queue without spending the attempt. The run takes it again, and Understand
 * writes the requirements from the corrected request. Then, once the list kept is newer than the correction, the
 * record's revision goes up by one and the correction is done (`replies.ts` reports it meanwhile). An attempt that went
 * on with the old plan all the same (it was between Understand and its first arm) is paused once more; one that reached
 * verifying first keeps the list it is verified against, and the correction is let go.
 *
 * What may pass (relayevals.com or GitHub out of reach) is tried again on later syncs, five times; what will not (the
 * site no longer has the task for this machine, a folder in the way, the plan's refusal, a closed pull request) stops
 * the task at once.
 *
 * Every step goes through `GitHubWork`, so a test drives the whole of it with fakes; `defaultGitHubWork` is the real
 * one, built from the functions `relay queue` and the panel already use.
 */

import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	CloneRefused,
	cloneRepository,
	defaultBaseBranch,
	ENV_CREDENTIAL_HELPER,
	fetchRemoteBranch,
	GitHubError,
	GitHubPublisher,
	getIssue,
	getIssueComment,
	getPullRequest,
	getPullRequestReview,
	issueBrief,
	listReviewComments,
	type NewTask,
	type PublishContext,
	type PullRequestDetails,
	PullRequestMovedError,
	priorityFromLabels,
	QueueStore,
	queueDirFor,
	readCloneSource,
	resolveRepoIdentity,
	runningSupervisor,
	sendControl,
	type Task,
} from "@relay/supervisor";
import { HttpError } from "../../../panel/http.js";
import { PanelState } from "../../../panel/state.js";
import {
	addSuggestedQueueTask,
	cancelQueueTask,
	openQueueScope,
	type QueueScope,
	queueCeilings,
	retryQueueTask,
	runQueue,
} from "../../fleet/actions.js";
import type { startUnattendedRun } from "../../queue/control.js";
import type { RelayAccount } from "../../relay-account/store.js";
import { armTaskDir } from "../arms/run-arms.js";
import { readUnderstanding, understandingFile } from "../understand/understanding.js";
import { readProof } from "../verify/proof.js";
import { taskWords } from "./command.js";
import { type GitHubTaskRecord, readGitHubTasks, updateGitHubTask } from "./records.js";
import { correctionLanded, readTaskRunEvents, viewOfFacts } from "./replies.js";
import { GitHubTaskRefused, type RepoTokenSource, siteTokens } from "./site.js";

/** Getting a task ready is tried this many times for a reason that may pass, then it stops. */
export const MAX_TRIES = 5;

/** A run that ended while its GitHub task still waits is started again, but not more often than this. */
export const RESTART_RUN_MS = 5 * 60 * 1000;

/** ...and at most this many times: a run that keeps ending without the task has a reason a retry will not mend. */
export const MAX_RESTARTS = 2;

type PullRequestRef = NonNullable<Task["pullRequest"]>;

const PULL_REQUEST = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[0-9]{1,10}$/u;

/**
 * A branch name a follow-up may fetch and push: git's own characters for one, never a refspec or an option. GitHub
 * refuses anything else as a branch name anyway.
 */
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/u;

/** A follow-up cannot be worked, and trying again will not change that: the pull request's own state says why. */
export class FollowUpRefused extends Error {}

/** What a follow-up asks, as its brief says it: the comment that asked, or the review and its comments on lines. */
export interface FollowUpRequest {
	title: string;
	brief: string;
}

/** Each step of the work, so a test can play GitHub, relayevals.com and the queue. */
export interface GitHubWork {
	/** relayevals.com's token for the task's repository. */
	token: RepoTokenSource;
	/** The repository's folder on this machine: a queue's checkout of it, or a clone. */
	repository(repo: string, token: string): Promise<string>;
	/** The repository's queue, made when it has none. */
	queue(repoPath: string): Promise<QueueScope>;
	/** The issue as a queue task: its title, its text with the comment that asked, its link, its priority. */
	issue(record: GitHubTaskRecord, token: string): Promise<NewTask>;
	/** The pull request a follow-up is on, as GitHub has it. */
	pullRequest(record: GitHubTaskRecord, token: string): Promise<PullRequestDetails>;
	/** Fetches the pull request's branch into `origin/<branch>`, with the App's token. */
	fetchBranch(repoPath: string, branch: string, token: string): Promise<void>;
	/** What the follow-up asks, from the comment or the review that asked. */
	followUp(record: GitHubTaskRecord, pull: PullRequestDetails, token: string): Promise<FollowUpRequest>;
	/** Adds the task past the plan's gate; an issue already in the queue is the task there. */
	add(scope: QueueScope, task: NewTask): Promise<Task>;
	/** Starts a run on the queue, as relayevals.com's Run does. */
	run(scope: QueueScope): Promise<void>;
	/** Whether a run is working the queue. */
	running(scope: QueueScope): Promise<boolean>;
	/** Opens a verified task's pull request with the App's token, or pushes a follow-up to its own. */
	publish(scope: QueueScope, task: Task, token: string, repo: string): Promise<PullRequestRef>;
	/** Cancels a queue task relayevals.com told this machine to stop, as the panel's Cancel does. */
	cancel(scope: QueueScope, task: Task, note: string): Promise<void>;
	/** A comment on the issue, as GitHub has it: a reply that corrects the requirements (30 Oct 2026). */
	comment(record: GitHubTaskRecord, comment: number, token: string): Promise<{ author: string; body: string }>;
	/** Pauses the attempt a run is working on a queue task, as the panel's Pause does: it goes back to the queue. */
	pause(scope: QueueScope, task: Task, reason: string): Promise<void>;
	/** The last line the queue's unattended run wrote, to say why runs keep ending without the task. */
	lastRunLine?(scope: QueueScope): Promise<string | undefined>;
}

export interface AdvanceInput {
	agentDir: string;
	work: GitHubWork;
	now?: () => number;
	log?: (line: string) => void;
	/** Says the snapshot changed, so the site hears sooner. */
	nudge?: () => void;
	/** Waits for this turn's steps to finish: tests, and nothing else. */
	wait?: boolean;
}

/** The steps under way, by agent folder and task, so one task never has two at once. */
const busy = new Map<string, Promise<void>>();

/**
 * Moves every unfinished GitHub task on by one step, and cancels the queue task of one relayevals.com told this
 * machine to stop, each in the background. Resolves at once (or, with `wait`, when the steps are done). Never throws.
 */
export async function advanceGitHubTasks(input: AdvanceInput): Promise<void> {
	const now = input.now ?? Date.now;
	let records: GitHubTaskRecord[];
	try {
		records = await readGitHubTasks(input.agentDir);
	} catch {
		return;
	}
	const started: Promise<void>[] = [];
	for (const record of records) {
		const cancelling = record.state === "stopped" && record.cancel === true;
		if ((record.state === "opened" || record.state === "stopped") && !cancelling) continue;
		const key = `${input.agentDir}\u0000${record.ref}`;
		if (busy.has(key)) continue;
		const step = (
			cancelling
				? cancel(record, input, now)
				: record.state === "accepted"
					? prepare(record, input, now)
					: record.correction
						? correct(record, input, now)
						: watch(record, input, now)
		)
			.catch((error: unknown) => {
				input.log?.(`GitHub task ${record.ref}: ${message(error)}`);
			})
			.finally(() => busy.delete(key));
		busy.set(key, step);
		started.push(step);
	}
	if (input.wait) await Promise.all(started);
}

/** Whether a failure will happen again however often it is tried. */
function lasting(error: unknown): boolean {
	if (
		error instanceof GitHubTaskRefused ||
		error instanceof CloneRefused ||
		error instanceof HttpError ||
		error instanceof FollowUpRefused ||
		error instanceof PullRequestMovedError
	) {
		return true;
	}
	if (error instanceof GitHubError) return error.status !== undefined && error.status >= 400 && error.status < 500;
	return false;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Where the work is: kept on a record even when it was stopped while a step ran, so its queue task can be cancelled. */
const WHERE = ["repoPath", "queueKey", "taskId"] as const;

/**
 * Moves a task on, unless relayevals.com stopped it while this step ran: then only where its work is is kept, so its
 * queue task can be cancelled.
 */
async function finish(
	input: AdvanceInput,
	now: () => number,
	ref: string,
	change: Partial<GitHubTaskRecord>,
): Promise<void> {
	await updateGitHubTask(
		input.agentDir,
		ref,
		(record) => {
			if (record.state === "accepted" || record.state === "queued") {
				Object.assign(record, change);
				return;
			}
			for (const key of WHERE) {
				const value = change[key];
				if (value !== undefined && record[key] === undefined) record[key] = value;
			}
		},
		now(),
	);
	input.nudge?.();
}

async function failed(input: AdvanceInput, now: () => number, record: GitHubTaskRecord, error: unknown, what: string) {
	const tries = (record.tries ?? 0) + 1;
	if (lasting(error) || tries >= MAX_TRIES) {
		await finish(input, now, record.ref, {
			state: "stopped",
			reason: lasting(error) ? message(error) : `${what} failed ${tries} times: ${message(error)}`,
		});
		return;
	}
	await updateGitHubTask(input.agentDir, record.ref, (current) => {
		if (current.state === "accepted" || current.state === "queued") current.tries = tries;
	});
}

/** The queue task for this issue already in the queue, when there is one still worth working. */
function inQueue(tasks: readonly Task[], record: GitHubTaskRecord): Task | undefined {
	return tasks.find(
		(task) =>
			task.source.kind === "issue" &&
			task.source.number === record.issue &&
			task.source.repo.toLowerCase() === record.repo.toLowerCase() &&
			task.status !== "removed",
	);
}

/** A follow-up on this pull request already waiting or running in the queue: one asked again before it finished. */
function followUpInQueue(tasks: readonly Task[], record: GitHubTaskRecord): Task | undefined {
	return tasks.find(
		(task) =>
			task.followsUp?.pullRequest.number === record.issue && (task.status === "queued" || task.status === "running"),
	);
}

/** The follow-up's queue task: the pull request read and checked, its branch fetched, and what was asked. */
async function addFollowUp(
	record: GitHubTaskRecord,
	scope: QueueScope,
	repoPath: string,
	token: string,
	work: GitHubWork,
): Promise<Task> {
	const pull = await work.pullRequest(record, token);
	if (pull.state !== "open") {
		throw new FollowUpRefused(
			pull.merged
				? `Pull request #${pull.number} was merged, so Relay did not change it.`
				: `Pull request #${pull.number} is closed, so Relay did not change it.`,
		);
	}
	if (!pull.sameRepository) {
		throw new FollowUpRefused(
			`Pull request #${pull.number}'s branch is in another repository, so Relay cannot push to it.`,
		);
	}
	if (!BRANCH.test(pull.headRef)) {
		throw new FollowUpRefused(`Pull request #${pull.number}'s branch has a name Relay does not push to.`);
	}
	await work.fetchBranch(repoPath, pull.headRef, token);
	const waiting = followUpInQueue((await scope.store.read()).tasks, record);
	if (waiting) return waiting;
	const asked = await work.followUp(record, pull, token);
	return work.add(scope, {
		title: asked.title,
		brief: asked.brief,
		source: { kind: "text" },
		followsUp: { pullRequest: { number: pull.number, url: pull.url }, branch: pull.headRef },
	});
}

async function prepare(record: GitHubTaskRecord, input: AdvanceInput, now: () => number): Promise<void> {
	const { work } = input;
	try {
		const { token } = await work.token(record.ref);
		const repoPath = record.repoPath ?? (await work.repository(record.repo, token));
		const scope = await work.queue(repoPath);
		let task: Task | undefined;
		if (record.followUp) {
			task = await addFollowUp(record, scope, repoPath, token, work);
		} else {
			task = inQueue((await scope.store.read()).tasks, record);
			if (task?.status === "parked") {
				// Asked again after it was set aside: one more attempt, as Retry gives one.
				await retryQueueTask(scope, task.id, {});
			}
			if (!task) task = await work.add(scope, await work.issue(record, token));
		}
		await work.run(scope);
		await finish(input, now, record.ref, {
			state: "queued",
			repoPath,
			queueKey: scope.key,
			taskId: task.id,
			runStartedAt: now(),
			tries: 0,
		});
		input.log?.(`GitHub task ${record.ref}: ${taskWords(record)} is ${task.id} in the queue of ${scope.key}`);
	} catch (error) {
		await failed(input, now, record, error, "Getting it ready");
	}
}

async function watch(record: GitHubTaskRecord, input: AdvanceInput, now: () => number): Promise<void> {
	const { work } = input;
	if (!record.repoPath || !record.taskId) {
		await finish(input, now, record.ref, {
			state: "stopped",
			reason: "Relay lost track of the task on this machine.",
		});
		return;
	}
	let scope: QueueScope;
	try {
		scope = await work.queue(record.repoPath);
	} catch (error) {
		await finish(input, now, record.ref, {
			state: "stopped",
			reason: `The repository's queue could not be opened on this machine: ${message(error)}`,
		});
		return;
	}
	const task = (await scope.store.read()).tasks.find((candidate) => candidate.id === record.taskId);
	if (!task) {
		await finish(input, now, record.ref, {
			state: "stopped",
			reason: "The task is no longer in the queue on this machine.",
		});
		return;
	}
	if (task.pullRequest && PULL_REQUEST.test(task.pullRequest.url)) {
		await finish(input, now, record.ref, { state: "opened", pullRequest: task.pullRequest.url });
		return;
	}
	switch (task.status) {
		case "verified": {
			if (!task.commit) {
				await finish(input, now, record.ref, {
					state: "stopped",
					reason: record.followUp
						? "Relay finished without changing anything, so it pushed nothing to the pull request."
						: "Relay finished without changing anything, so there is no pull request.",
				});
				return;
			}
			try {
				const { token } = await work.token(record.ref);
				const pullRequest = await work.publish(scope, task, token, record.repo);
				await scope.store.update(task.id, (current) => {
					current.pullRequest = pullRequest;
					current.publishError = undefined;
				});
				await finish(input, now, record.ref, { state: "opened", pullRequest: pullRequest.url });
			} catch (error) {
				await failed(
					input,
					now,
					record,
					error,
					record.followUp ? "Pushing to the pull request" : "Opening the pull request",
				);
			}
			return;
		}
		case "parked":
			await finish(input, now, record.ref, {
				state: "stopped",
				reason: task.parkedReason ?? "Relay set the task aside without a pull request.",
			});
			return;
		case "removed":
			await finish(input, now, record.ref, {
				state: "stopped",
				reason: task.removedReason
					? `It was taken off the queue on the machine: ${task.removedReason}`
					: "It was taken off the queue on the machine.",
			});
			return;
		default:
			break;
	}
	// Still waiting or running: a run that ended early is started again, now and then, and not for ever.
	if (now() - (record.runStartedAt ?? 0) < RESTART_RUN_MS || (await work.running(scope))) return;
	if ((record.restarts ?? 0) >= MAX_RESTARTS) {
		const said = await work.lastRunLine?.(scope);
		await finish(input, now, record.ref, {
			state: "stopped",
			reason: `Relay started a run on the repository's queue ${MAX_RESTARTS + 1} times and none worked the task${said ? `. The last run said: ${said}` : "."}`,
		});
		return;
	}
	try {
		await work.run(scope);
		await updateGitHubTask(input.agentDir, record.ref, (current) => {
			if (current.state !== "queued") return;
			current.runStartedAt = now();
			current.restarts = (current.restarts ?? 0) + 1;
		});
	} catch (error) {
		await failed(input, now, record, error, "Starting a run");
	}
}

/** What a paused attempt says, as the reason it went back to the queue. */
export const PAUSED_FOR_CORRECTION = "the requirements were corrected on the issue, so Relay writes them again";

/** An attempt is paused for one correction at most this many times. */
export const MAX_CORRECTION_PAUSES = 2;

/** What the queue task's brief gains: the reply, in its author's words, after what was asked before. */
export function correctionBrief(brief: string, author: string, body: string): string {
	return `${brief.trimEnd()}\n\nThe requirements were corrected on the issue by @${author}:\n\n${body.trim()}`;
}

/** Forgets what made the attempt's requirements: its kept plan, and a list the person edited, so Understand writes anew. */
async function forgetRequirements(queueDir: string, taskId: string): Promise<void> {
	await rm(join(armTaskDir(join(queueDir, "meta", "arms"), taskId), "plan.json"), { force: true });
	const kept = await readUnderstanding(queueDir, taskId);
	// Understand keeps a person's edit whatever the request says; the corrected request must win over it.
	if (kept?.writtenBy === "person") await rm(understandingFile(queueDir, taskId), { force: true });
}

/** A run went on with the attempt's old plan after `since`: it was saved after the plan was forgotten. */
function resumedSince(events: readonly { type: string; ts?: string; resumed?: unknown }[], since: number): boolean {
	return events.some(
		(event) => event.type === "meta.route" && event.resumed === true && Date.parse(event.ts ?? "") > since,
	);
}

/**
 * A correction of the requirements (see the file's comment): the reply read into the brief and the attempt paused,
 * then the revision counted once Understand wrote the list again. Never throws.
 */
async function correct(record: GitHubTaskRecord, input: AdvanceInput, now: () => number): Promise<void> {
	const correction = record.correction;
	if (!correction) return;
	const letGo = async (why: string) => {
		await updateGitHubTask(input.agentDir, record.ref, (current) => {
			current.correction = undefined;
		});
		input.log?.(`GitHub task ${record.ref}: the correction of its requirements was let go: ${why}`);
		input.nudge?.();
	};
	if (!record.repoPath || !record.taskId) return letGo("Relay lost track of the task on this machine");
	let scope: QueueScope;
	try {
		scope = await input.work.queue(record.repoPath);
	} catch (error) {
		return letGo(`its queue could not be opened: ${message(error)}`);
	}
	const task = (await scope.store.read()).tasks.find((candidate) => candidate.id === record.taskId);
	if (!task || (task.status !== "queued" && task.status !== "running")) return letGo("the task already finished");
	const understanding = await readUnderstanding(scope.dir, task.id);
	if (correction.applied && correctionLanded(record, understanding)) {
		await updateGitHubTask(
			input.agentDir,
			record.ref,
			(current) => {
				if (!current.correction) return;
				current.revision = (current.revision ?? 1) + 1;
				current.correction = undefined;
			},
			now(),
		);
		input.log?.(
			`GitHub task ${record.ref}: its requirements were written again (revision ${(record.revision ?? 1) + 1})`,
		);
		input.nudge?.();
		return;
	}
	if (!correction.applied) {
		let reply: { author: string; body: string };
		try {
			const { token } = await input.work.token(record.ref);
			reply = await input.work.comment(record, correction.comment, token);
		} catch (error) {
			// What may pass is tried on the next turn; what will not lets the correction go.
			if (lasting(error)) return letGo(`the reply could not be read: ${message(error)}`);
			input.log?.(`GitHub task ${record.ref}: the reply could not be read yet: ${message(error)}`);
			return;
		}
		await scope.store.update(task.id, (current) => {
			current.brief = correctionBrief(current.brief, reply.author || correction.by, reply.body);
		});
		await forgetRequirements(scope.dir, task.id);
		const running = task.status === "running";
		if (running) await input.work.pause(scope, task, PAUSED_FOR_CORRECTION);
		else if (!(await input.work.running(scope))) await input.work.run(scope);
		await updateGitHubTask(
			input.agentDir,
			record.ref,
			(current) => {
				if (!current.correction) return;
				current.correction.applied = true;
				current.correction.pauses = running ? 1 : 0;
			},
			now(),
		);
		input.log?.(
			`GitHub task ${record.ref}: the reply by @${reply.author || correction.by} is in ${task.id}'s brief${running ? ", and its attempt was paused so Understand writes the requirements again" : ""}`,
		);
		return;
	}
	// Applied, and not written again yet.
	if (task.status !== "running") return;
	const events = await readTaskRunEvents(scope.dir, task.id);
	const view = viewOfFacts({
		task,
		queueDir: scope.dir,
		events,
		log: [],
		...(understanding ? { understanding } : {}),
	});
	if (view.phase === "verifying") return letGo("the attempt reached verifying with the list it had");
	if ((correction.pauses ?? 0) < MAX_CORRECTION_PAUSES && resumedSince(events, correction.at)) {
		await forgetRequirements(scope.dir, task.id);
		await input.work.pause(scope, task, PAUSED_FOR_CORRECTION);
		await updateGitHubTask(input.agentDir, record.ref, (current) => {
			if (current.correction) current.correction.pauses = (current.correction.pauses ?? 0) + 1;
		});
		input.log?.(`GitHub task ${record.ref}: ${task.id} went on with its old plan, so it was paused once more`);
	}
}

/** The words a queue task cancelled from relayevals.com keeps, as its reason for leaving the queue. */
export const CANCELLED_FROM_SITE = "relayevals.com gave this GitHub task to another machine";

/**
 * Cancels the queue task of a task relayevals.com told this machine to stop, once it is queued or running here; one
 * that already finished is left as it is. `cancel` stays while a running task has no live run to receive the cancel
 * (it is tried again on later turns), and is cleared once there is nothing more to do.
 */
async function cancel(record: GitHubTaskRecord, input: AdvanceInput, now: () => number): Promise<void> {
	const done = () =>
		updateGitHubTask(
			input.agentDir,
			record.ref,
			(current) => {
				current.cancel = undefined;
			},
			now(),
		);
	if (!record.repoPath || !record.taskId) {
		await done();
		return;
	}
	let scope: QueueScope;
	try {
		scope = await input.work.queue(record.repoPath);
	} catch (error) {
		input.log?.(`GitHub task ${record.ref}: its queue could not be opened to cancel it: ${message(error)}`);
		await done();
		return;
	}
	const task = (await scope.store.read()).tasks.find((candidate) => candidate.id === record.taskId);
	if (task && (task.status === "queued" || task.status === "running" || task.status === "parked")) {
		try {
			await input.work.cancel(scope, task, CANCELLED_FROM_SITE);
		} catch (error) {
			// Most often a running task no run is working yet: the cancel is sent once a run picks it up.
			input.log?.(`GitHub task ${record.ref}: ${task.id} is not cancelled yet: ${message(error)}`);
			return;
		}
		input.log?.(`GitHub task ${record.ref}: cancelled ${task.id}, which relayevals.com gave to another machine`);
	}
	await done();
	input.nudge?.();
}

/** The last line a queue's unattended run wrote: why it ended, when it ended early (a check it could not verify). */
async function lastRunLine(scope: QueueScope): Promise<string | undefined> {
	const log = await readFile(join(scope.dir, "runs", "unattended.log"), "utf8").catch(() => "");
	const line = log
		.split("\n")
		.map((text) => text.trim())
		.filter(Boolean)
		.at(-1);
	return line ? line.slice(0, 240) : undefined;
}

/** A follow-up's title and brief: the pull request, then what was asked of it, in the asker's words. */
export function followUpRequest(
	pull: Pick<PullRequestDetails, "number" | "title" | "url" | "headRef">,
	asked:
		| { kind: "comment"; author: string; body: string }
		| {
				kind: "review";
				author: string;
				body: string;
				comments: ReadonlyArray<{ path: string; line?: number; body: string }>;
		  },
): FollowUpRequest {
	const lines = [
		`Follow up on pull request #${pull.number}: ${pull.title}`,
		"",
		`Pull request #${pull.number} (${pull.url}) is one Relay opened. Its branch, ${pull.headRef}, is checked out here as it is on GitHub, with everything on it so far. Make the change asked below on top of it; Relay pushes your commit to the same pull request.`,
		"",
	];
	if (asked.kind === "comment") {
		lines.push(`Asked on the pull request by @${asked.author}:`, "", asked.body.trim());
	} else {
		lines.push(`A review by @${asked.author} asked for changes:`);
		if (asked.body.trim()) lines.push("", asked.body.trim());
		for (const comment of asked.comments) {
			lines.push(
				"",
				`On ${comment.path}${comment.line === undefined ? "" : ` line ${comment.line}`}:`,
				comment.body.trim(),
			);
		}
	}
	return { title: `Follow up on pull request #${pull.number}: ${pull.title}`, brief: lines.join("\n") };
}

/**
 * What a verified task's pull request is opened with here: its committed report, then the meta-harness verifier's proof
 * of the attempt that was verified, when the meta run kept one beside the queue (D-99, D-103, amended 25 Oct 2026).
 */
export async function publishContextFor(scope: Pick<QueueScope, "dir" | "file">, task: Task): Promise<PublishContext> {
	const report = task.reportPath ? await readFile(task.reportPath, "utf8").catch(() => undefined) : undefined;
	const proof = await readProof(scope.dir, task.id, task.attempts);
	return {
		gates: [],
		baseBranch: scope.file.baseBranch,
		changedFiles: [],
		...(report ? { report } : {}),
		...(proof ? { proof } : {}),
	};
}

/** The real work: this machine's queues, clones and runs, GitHub, and relayevals.com for the token. */
export function defaultGitHubWork(input: {
	agentDir: string;
	/** The supervisor home the queues live under. */
	home: string;
	account: Pick<RelayAccount, "server" | "token">;
	fetch?: typeof globalThis.fetch;
	/** Starts queue runs; tests replace it. */
	startRun?: typeof startUnattendedRun;
	/** GitHub's API, for tests. */
	api?: string;
}): GitHubWork {
	const { agentDir, home, api } = input;
	const state = new PanelState(home);
	return {
		token: siteTokens(input.account, input.fetch ? { fetch: input.fetch } : {}),
		async repository(repo, token) {
			for (const key of await state.queueKeys()) {
				const file = await state.readQueueFile(key);
				if (file?.repo.github?.toLowerCase() === repo.toLowerCase() && existsSync(file.repo.path))
					return file.repo.path;
			}
			const cloned = await cloneRepository({
				source: readCloneSource(repo),
				reposDir: join(agentDir, "repos"),
				token,
			});
			return cloned.path;
		},
		async queue(repoPath) {
			const identity = await resolveRepoIdentity(repoPath);
			await QueueStore.init(queueDirFor(home, identity), {
				repo: identity,
				baseBranch: await defaultBaseBranch(identity.path),
			});
			return openQueueScope(state, agentDir, `${identity.owner}/${identity.name}`);
		},
		async issue(record, token) {
			const issue = await getIssue(token, record.repo, record.issue, api);
			const comment =
				record.comment === undefined ? undefined : await getIssueComment(token, record.repo, record.comment, api);
			const asked = comment?.body.trim();
			return {
				title: issue.title,
				brief: asked
					? `${issueBrief(issue)}\n\nAsked on the issue by @${comment?.author || record.by}:\n\n${asked}`
					: issueBrief(issue),
				source: { kind: "issue", repo: record.repo, number: issue.number, url: issue.url },
				priority: priorityFromLabels(issue.labels),
			};
		},
		pullRequest(record, token) {
			return getPullRequest(token, record.repo, record.issue, api);
		},
		async fetchBranch(repoPath, branch, token) {
			await fetchRemoteBranch(repoPath, branch, {
				helper: ENV_CREDENTIAL_HELPER,
				env: { RELAY_GITHUB_TOKEN: token },
			});
		},
		async followUp(record, pull, token) {
			if (record.review !== undefined) {
				const review = await getPullRequestReview(token, record.repo, pull.number, record.review, api);
				const comments = await listReviewComments(token, record.repo, pull.number, record.review, api);
				return followUpRequest(pull, {
					kind: "review",
					author: review.author || record.by,
					body: review.body,
					comments,
				});
			}
			const comment =
				record.comment === undefined ? undefined : await getIssueComment(token, record.repo, record.comment, api);
			return followUpRequest(pull, {
				kind: "comment",
				author: comment?.author || record.by,
				body: comment?.body ?? "Relay was asked to follow up on this pull request.",
			});
		},
		async add(scope, task) {
			return (await addSuggestedQueueTask(scope, task)).task;
		},
		async run(scope) {
			await runQueue(scope, {}, "remote", input.startRun ? { start: input.startRun } : {});
		},
		async running(scope) {
			return (await runningSupervisor(scope.dir)) !== undefined;
		},
		lastRunLine,
		async publish(scope, task, token, repo) {
			// The ceilings in force decide a draft, as the run's own publisher is told (`propose` opens drafts).
			const draft = (await queueCeilings(scope)).autonomy.value === "propose";
			const ref = await new GitHubPublisher({
				repo: scope.file.repo.path,
				fullName: repo,
				token: async () => token,
				...(draft ? { draft: true } : {}),
				...(api ? { api } : {}),
			}).publish(task, await publishContextFor(scope, task));
			if (!ref) throw new Error("GitHub did not say which pull request it opened.");
			return ref;
		},
		async cancel(scope, task, note) {
			await cancelQueueTask(scope, task.id, { note });
		},
		async comment(record, comment, token) {
			const read = await getIssueComment(token, record.repo, comment, api);
			return { author: read.author, body: read.body };
		},
		async pause(scope, task, reason) {
			await sendControl(scope.dir, { action: "pause", taskId: task.id, reason });
		},
	};
}
