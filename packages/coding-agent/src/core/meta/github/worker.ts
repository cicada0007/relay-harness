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
 * What may pass (relayevals.com or GitHub out of reach) is tried again on later syncs, five times; what will not (the
 * site no longer has the task for this machine, a folder in the way, the plan's refusal) stops the task at once.
 *
 * Every step goes through `GitHubWork`, so a test drives the whole of it with fakes; `defaultGitHubWork` is the real
 * one, built from the functions `relay queue` and the panel already use.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	CloneRefused,
	cloneRepository,
	defaultBaseBranch,
	GitHubError,
	GitHubPublisher,
	getIssue,
	getIssueComment,
	issueBrief,
	type PublishContext,
	priorityFromLabels,
	QueueStore,
	queueDirFor,
	readCloneSource,
	resolveRepoIdentity,
	runningSupervisor,
	type SuggestedTask,
	type Task,
} from "@relay/supervisor";
import { HttpError } from "../../../panel/http.js";
import { PanelState } from "../../../panel/state.js";
import {
	addSuggestedQueueTask,
	openQueueScope,
	type QueueScope,
	queueCeilings,
	retryQueueTask,
	runQueue,
} from "../../fleet/actions.js";
import type { startUnattendedRun } from "../../queue/control.js";
import type { RelayAccount } from "../../relay-account/store.js";
import { readProof } from "../verify/proof.js";
import { type GitHubTaskRecord, readGitHubTasks, updateGitHubTask } from "./records.js";
import { GitHubTaskRefused, type RepoTokenSource, siteTokens } from "./site.js";

/** Getting a task ready is tried this many times for a reason that may pass, then it stops. */
export const MAX_TRIES = 5;

/** A run that ended while its GitHub task still waits is started again, but not more often than this. */
export const RESTART_RUN_MS = 5 * 60 * 1000;

/** ...and at most this many times: a run that keeps ending without the task has a reason a retry will not mend. */
export const MAX_RESTARTS = 2;

type PullRequestRef = NonNullable<Task["pullRequest"]>;

const PULL_REQUEST = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[0-9]{1,10}$/u;

/** Each step of the work, so a test can play GitHub, relayevals.com and the queue. */
export interface GitHubWork {
	/** relayevals.com's token for the task's repository. */
	token: RepoTokenSource;
	/** The repository's folder on this machine: a queue's checkout of it, or a clone. */
	repository(repo: string, token: string): Promise<string>;
	/** The repository's queue, made when it has none. */
	queue(repoPath: string): Promise<QueueScope>;
	/** The issue as a queue task: its title, its text with the comment that asked, its link, its priority. */
	issue(record: GitHubTaskRecord, token: string): Promise<SuggestedTask>;
	/** Adds the task past the plan's gate; an issue already in the queue is the task there. */
	add(scope: QueueScope, task: SuggestedTask): Promise<Task>;
	/** Starts a run on the queue, as relayevals.com's Run does. */
	run(scope: QueueScope): Promise<void>;
	/** Whether a run is working the queue. */
	running(scope: QueueScope): Promise<boolean>;
	/** Opens a verified task's pull request with the App's token. */
	publish(scope: QueueScope, task: Task, token: string, repo: string): Promise<PullRequestRef>;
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
 * Moves every unfinished GitHub task on by one step, each in the background. Resolves at once (or, with `wait`, when
 * the steps are done). Never throws.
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
		if (record.state === "opened" || record.state === "stopped") continue;
		const key = `${input.agentDir}\u0000${record.ref}`;
		if (busy.has(key)) continue;
		const step = (record.state === "accepted" ? prepare(record, input, now) : watch(record, input, now))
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
	if (error instanceof GitHubTaskRefused || error instanceof CloneRefused || error instanceof HttpError) return true;
	if (error instanceof GitHubError) return error.status !== undefined && error.status >= 400 && error.status < 500;
	return false;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function finish(
	input: AdvanceInput,
	now: () => number,
	ref: string,
	change: Partial<GitHubTaskRecord>,
): Promise<void> {
	await updateGitHubTask(input.agentDir, ref, (record) => Object.assign(record, change), now());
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
		current.tries = tries;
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

async function prepare(record: GitHubTaskRecord, input: AdvanceInput, now: () => number): Promise<void> {
	const { work } = input;
	try {
		const { token } = await work.token(record.ref);
		const repoPath = record.repoPath ?? (await work.repository(record.repo, token));
		const scope = await work.queue(repoPath);
		let task = inQueue((await scope.store.read()).tasks, record);
		if (task?.status === "parked") {
			// Asked again after it was set aside: one more attempt, as Retry gives one.
			await retryQueueTask(scope, task.id, {});
		}
		if (!task) task = await work.add(scope, await work.issue(record, token));
		await work.run(scope);
		await finish(input, now, record.ref, {
			state: "queued",
			repoPath,
			queueKey: scope.key,
			taskId: task.id,
			runStartedAt: now(),
			tries: 0,
		});
		input.log?.(`GitHub task ${record.ref}: issue #${record.issue} is ${task.id} in the queue of ${scope.key}`);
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
					reason: "Relay finished without changing anything, so there is no pull request.",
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
				await failed(input, now, record, error, "Opening the pull request");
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
			current.runStartedAt = now();
			current.restarts = (current.restarts ?? 0) + 1;
		});
	} catch (error) {
		await failed(input, now, record, error, "Starting a run");
	}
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
}): GitHubWork {
	const { agentDir, home } = input;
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
			const issue = await getIssue(token, record.repo, record.issue);
			const comment =
				record.comment === undefined ? undefined : await getIssueComment(token, record.repo, record.comment);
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
			}).publish(task, await publishContextFor(scope, task));
			if (!ref) throw new Error("GitHub did not say which pull request it opened.");
			return ref;
		},
	};
}
