/**
 * PROOF LEVELS (D-99's amendment of 30 Oct 2026, E5). How far a proven change is proven, as every result says it:
 *   L1  Relay's own checks passed on a clean copy (the verifier, then the queue's gates before it publishes);
 *   L2  L1, and the pull request's CI passed on its head commit;
 *   L3  L2, and a person approved it (an approving review, or merged).
 * The levels are a ladder: L3 needs L2. A repository with no CI on the pull request stays at L1, and its proof says so.
 *
 * The CI and the approval are read from GitHub with the token the queue's publisher already holds (`GitHubSource`):
 * the head commit's check runs and commit statuses, the pull request's reviews (each reviewer's latest), and whether it
 * was merged. Nothing is written to GitHub. What was read is kept beside the queue (`<queue>/meta/proof-levels/<task>.json`)
 * for the task's view, the board and the PR line (C01, C08, C12, P4).
 *
 * `withProofLevels` wraps the queue's publisher: once a pull request is opened, its CI is polled in the background
 * until it ends or `timeoutMs` passes; `refreshProofLevels` reads it again later (for an approval, which can come any
 * time). Tests give a fake `fetch`.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PublishContext, PullRequestRef, Task, TaskPublisher } from "@relay/supervisor";
import { proofLevelValue } from "../../counts/codes.js";
import { countTaskLevel } from "../../counts/sender.js";

/** The proof level: see the file's comment. Matches `ProofLevel` in `core/tasks/view.ts`. */
export type Level = "L1" | "L2" | "L3";

/** Where the pull request is, and the publisher's token to read it with. */
export interface GitHubSource {
	/** `owner/name`. */
	fullName: string;
	token: () => Promise<string>;
	/** GitHub's API root; github.com's by default. */
	api?: string;
	/** Tests give a fake. */
	fetch?: typeof fetch;
}

/** The CI on a commit, from its check runs and commit statuses together. */
export type CiState = "passed" | "failed" | "pending" | "none";

export interface CiStatus {
	state: CiState;
	/** How many checks and statuses there were. */
	total: number;
	/** The names of the ones that failed. */
	failing: string[];
	/** The names of the ones still running or queued. */
	pending: string[];
}

export interface Approval {
	approved: boolean;
	/** The people whose latest review approves it. */
	by: string[];
	/** The people whose latest review asks for changes; an approval does not count while one does. */
	changesRequested: string[];
	merged: boolean;
}

/** What was read of one task's pull request, as kept beside the queue. */
export interface ProofLevelRecord {
	taskId: string;
	pullRequest: { number: number; url: string };
	/** The head commit the CI was read on. */
	head?: string;
	ci: CiStatus;
	approval: Approval;
	/** Unset when the change was not proven (L1) to begin with. */
	level?: Level;
	/** The CI has ended (passed, failed, or there is none after the grace time): polling it stops. */
	ciSettled: boolean;
	/** When it was read, ISO. */
	checkedAt: string;
	/** When polling began, ISO, for the grace time a new pull request's CI gets to show up. */
	since: string;
}

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "relay-proof-levels";

/** The level a change reached, from whether Relay proved it, its CI and the approval. */
export function levelOf(
	proven: boolean,
	ci: CiState,
	approval: Pick<Approval, "approved" | "merged">,
): Level | undefined {
	if (!proven) return undefined;
	if (ci !== "passed") return "L1";
	return approval.approved || approval.merged ? "L3" : "L2";
}

/** What a proof does not cover yet at its level, one phrase each: C08's "L2 when your CI passes", T13's not verified. */
export function levelGaps(record: Pick<ProofLevelRecord, "ci" | "approval" | "level">): string[] {
	if (!record.level) return [];
	const gaps: string[] = [];
	switch (record.ci.state) {
		case "pending":
			gaps.push("your CI hasn't finished yet (L2)");
			break;
		case "failed":
			gaps.push(`your CI failed: ${record.ci.failing.join(", ") || "a check"} (L2)`);
			break;
		case "none":
			gaps.push("no CI ran on the pull request (L2)");
			break;
		default:
			break;
	}
	if (record.level !== "L3") gaps.push("your approval (L3)");
	return gaps;
}

async function getJson<T>(source: GitHubSource, path: string, signal?: AbortSignal): Promise<T> {
	const doFetch = source.fetch ?? fetch;
	const response = await doFetch(`${source.api ?? GITHUB_API}${path}`, {
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${await source.token()}`,
			"User-Agent": USER_AGENT,
			"X-GitHub-Api-Version": "2022-11-28",
		},
		...(signal ? { signal } : {}),
	});
	if (!response.ok) {
		throw new Error(`GitHub GET ${path} failed with ${response.status}: ${(await response.text()).slice(0, 200)}`);
	}
	return (await response.json()) as T;
}

interface CheckRunsResponse {
	check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }>;
}
interface StatusResponse {
	statuses?: Array<{ context?: string; state?: string }>;
}

const FAILED_CONCLUSIONS = new Set([
	"failure",
	"timed_out",
	"cancelled",
	"action_required",
	"startup_failure",
	"stale",
]);

/** The CI on a commit: every check run and commit status. One that failed fails it; one still running keeps it pending. */
export async function readCiStatus(source: GitHubSource, ref: string, signal?: AbortSignal): Promise<CiStatus> {
	const [runs, statuses] = await Promise.all([
		getJson<CheckRunsResponse>(source, `/repos/${source.fullName}/commits/${ref}/check-runs?per_page=100`, signal),
		getJson<StatusResponse>(source, `/repos/${source.fullName}/commits/${ref}/status?per_page=100`, signal),
	]);
	const failing: string[] = [];
	const pending: string[] = [];
	let total = 0;
	for (const run of runs.check_runs ?? []) {
		total++;
		const name = run.name ?? "a check";
		if (run.status !== "completed") pending.push(name);
		else if (run.conclusion && FAILED_CONCLUSIONS.has(run.conclusion)) failing.push(name);
	}
	for (const status of statuses.statuses ?? []) {
		total++;
		const name = status.context ?? "a status";
		if (status.state === "pending") pending.push(name);
		else if (status.state === "failure" || status.state === "error") failing.push(name);
	}
	const state: CiState =
		failing.length > 0 ? "failed" : pending.length > 0 ? "pending" : total > 0 ? "passed" : "none";
	return { state, total, failing, pending };
}

interface PullResponse {
	merged?: boolean;
	head?: { sha?: string };
}
interface ReviewResponse {
	user?: { login?: string } | null;
	state?: string;
}

/** The pull request's head commit and whether it was merged, and each reviewer's latest review. */
export async function readApproval(
	source: GitHubSource,
	number: number,
	signal?: AbortSignal,
): Promise<{ approval: Approval; head?: string }> {
	const [pull, reviews] = await Promise.all([
		getJson<PullResponse>(source, `/repos/${source.fullName}/pulls/${number}`, signal),
		getJson<ReviewResponse[]>(source, `/repos/${source.fullName}/pulls/${number}/reviews?per_page=100`, signal),
	]);
	const latest = new Map<string, string>();
	for (const review of Array.isArray(reviews) ? reviews : []) {
		const login = review.user?.login;
		// A comment does not change where a reviewer stands; an approval or a request for changes does, and a dismissal.
		if (!login || !review.state || review.state === "COMMENTED" || review.state === "PENDING") continue;
		latest.set(login, review.state);
	}
	const by = [...latest].filter(([, state]) => state === "APPROVED").map(([login]) => login);
	const changesRequested = [...latest].filter(([, state]) => state === "CHANGES_REQUESTED").map(([login]) => login);
	const merged = pull.merged === true;
	return {
		approval: { approved: by.length > 0 && changesRequested.length === 0, by, changesRequested, merged },
		...(pull.head?.sha ? { head: pull.head.sha } : {}),
	};
}

/** How long a new pull request's CI has to show up before "no CI" is taken as the answer. */
export const CI_GRACE_MS = 3 * 60_000;

/** How long after a task finished its pull request is still read again for a level that can rise. */
export const REFRESH_MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/** One read of a task's pull request: its CI on its head commit and its approval, with the level they make. */
export async function checkProofLevel(
	source: GitHubSource,
	input: {
		taskId: string;
		pullRequest: { number: number; url: string };
		/** Relay proved it (L1): every published task is, as the queue publishes only verified ones. */
		proven: boolean;
		/** The commit to read CI on when the pull request does not say (the task's verified commit). */
		commit?: string;
		/** When polling began, ISO; now by default. */
		since?: string;
		now?: () => number;
	},
	signal?: AbortSignal,
): Promise<ProofLevelRecord> {
	const now = input.now ?? Date.now;
	const { approval, head } = await readApproval(source, input.pullRequest.number, signal);
	const ref = head ?? input.commit;
	const ci: CiStatus = ref
		? await readCiStatus(source, ref, signal)
		: { state: "none", total: 0, failing: [], pending: [] };
	const since = input.since ?? new Date(now()).toISOString();
	const waited = now() - Date.parse(since);
	const ciSettled = ci.state === "passed" || ci.state === "failed" || (ci.state === "none" && waited >= CI_GRACE_MS);
	return {
		taskId: input.taskId,
		pullRequest: input.pullRequest,
		...(ref ? { head: ref } : {}),
		ci,
		approval,
		...(levelOf(input.proven, ci.state, approval) ? { level: levelOf(input.proven, ci.state, approval) } : {}),
		ciSettled,
		checkedAt: new Date(now()).toISOString(),
		since,
	};
}

/** Where a task's proof level is kept: `<queue>/meta/proof-levels/<task>.json`. */
export function proofLevelFile(queueDir: string, taskId: string): string {
	return join(queueDir, "meta", "proof-levels", `${taskId.replace(/[^A-Za-z0-9._-]/gu, "_")}.json`);
}

/**
 * Keeps what was read of a task's pull request. When its level rose past what was kept (a proven task starts at L1),
 * the rise is counted as `relay.task.level` (the proof events, 30 Oct 2026): the new level only, once.
 */
export async function saveProofLevel(queueDir: string, record: ProofLevelRecord): Promise<void> {
	const file = proofLevelFile(queueDir, record.taskId);
	const before = await readProofLevel(queueDir, record.taskId);
	const was =
		before && before.pullRequest.number === record.pullRequest.number ? (proofLevelValue(before.level) ?? 1) : 1;
	const now = proofLevelValue(record.level);
	await mkdir(join(file, ".."), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(record, null, "\t")}\n`);
	await rename(temp, file);
	if (now !== undefined && now >= 2 && now > was) countTaskLevel(now as 2 | 3);
}

/** The proof level kept for a task, or undefined when none is or it cannot be read. */
export async function readProofLevel(queueDir: string, taskId: string): Promise<ProofLevelRecord | undefined> {
	try {
		const value = JSON.parse(await readFile(proofLevelFile(queueDir, taskId), "utf8")) as ProofLevelRecord;
		return value && value.taskId === taskId && value.ci && value.approval ? value : undefined;
	} catch {
		return undefined;
	}
}

export interface WatchOptions {
	source: GitHubSource;
	queueDir: string;
	taskId: string;
	pullRequest: { number: number; url: string };
	proven: boolean;
	commit?: string;
	/** Between reads. 30 seconds by default. */
	intervalMs?: number;
	/** The most it polls for. Two hours by default; a later `refreshProofLevels` picks it up again. */
	timeoutMs?: number;
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	signal?: AbortSignal;
	log?: (line: string) => void;
}

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 2 * 60 * 60_000;

/**
 * Polls a pull request's CI until it ends (or `timeoutMs` passes, or the signal stops it), keeping what it read after
 * each read. Resolves to the last record. A read GitHub refuses is logged and tried again at the next interval.
 */
export async function watchProofLevel(options: WatchOptions): Promise<ProofLevelRecord | undefined> {
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? defaultSleep;
	const started = now();
	const kept = await readProofLevel(options.queueDir, options.taskId);
	const since = kept && kept.pullRequest.number === options.pullRequest.number ? kept.since : undefined;
	let last: ProofLevelRecord | undefined;
	while (!options.signal?.aborted) {
		try {
			last = await checkProofLevel(
				options.source,
				{
					taskId: options.taskId,
					pullRequest: options.pullRequest,
					proven: options.proven,
					...(options.commit ? { commit: options.commit } : {}),
					since: since ?? last?.since ?? new Date(started).toISOString(),
					now,
				},
				options.signal,
			);
			await saveProofLevel(options.queueDir, last);
			if (last.ciSettled) {
				options.log?.(
					`${options.taskId} pull request #${options.pullRequest.number}: CI ${last.ci.state}${last.level ? `, proven ${last.level}` : ""}`,
				);
				return last;
			}
		} catch (error) {
			if (options.signal?.aborted) break;
			options.log?.(
				`${options.taskId} could not read pull request #${options.pullRequest.number}'s CI: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (now() - started >= (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)) break;
		await sleep(options.intervalMs ?? DEFAULT_INTERVAL_MS, options.signal).catch(() => undefined);
	}
	return last;
}

/** The queue's publisher, watching each pull request it opens for its CI, and a way to wait for those watches. */
export interface LevelledPublisher extends TaskPublisher {
	/** Resolves once every watch started so far has ended. */
	settled(): Promise<void>;
	/** Stops every watch. */
	stop(): void;
}

/**
 * Wraps the queue's publisher (D-99's amendment of 30 Oct 2026): what it publishes is unchanged; each pull request it
 * opens or reuses is then watched for its CI in the background, with the same token, and the level kept beside the
 * queue. A published task was verified by the queue's own checks, so it starts at L1.
 */
export function withProofLevels(
	publisher: TaskPublisher,
	options: Omit<WatchOptions, "taskId" | "pullRequest" | "proven" | "commit" | "signal">,
): LevelledPublisher {
	const watches = new Set<Promise<unknown>>();
	const stop = new AbortController();
	return {
		async publish(task: Task, context: PublishContext): Promise<PullRequestRef | undefined> {
			const ref = await publisher.publish(task, context);
			if (ref) {
				const watch = watchProofLevel({
					...options,
					taskId: task.id,
					pullRequest: { number: ref.number, url: ref.url },
					proven: true,
					...(task.commit ? { commit: task.commit } : {}),
					signal: stop.signal,
				}).catch(() => undefined);
				watches.add(watch);
				void watch.finally(() => watches.delete(watch));
			}
			return ref;
		},
		async settled() {
			while (watches.size > 0) await Promise.allSettled([...watches]);
		},
		stop() {
			stop.abort();
		},
	};
}

/**
 * Reads each published task's pull request once more where its level can still rise (no approval yet, or its CI not
 * settled), and keeps what it read. For a later run, a status view or the daemon's tick: an approval can come days
 * after the CI. Tasks without a pull request are passed over. Never throws; a read that fails is logged.
 */
export async function refreshProofLevels(input: {
	source: GitHubSource;
	queueDir: string;
	tasks: readonly Pick<Task, "id" | "status" | "pullRequest" | "commit" | "finishedAt">[];
	/** Tasks finished longer ago than this are passed over. 14 days by default. */
	maxAgeMs?: number;
	now?: () => number;
	signal?: AbortSignal;
	log?: (line: string) => void;
}): Promise<ProofLevelRecord[]> {
	const records: ProofLevelRecord[] = [];
	const now = input.now ?? Date.now;
	for (const task of input.tasks) {
		if (!task.pullRequest || task.status !== "verified") continue;
		if (task.finishedAt !== undefined && now() - task.finishedAt > (input.maxAgeMs ?? REFRESH_MAX_AGE_MS)) continue;
		const kept = await readProofLevel(input.queueDir, task.id);
		const same = kept && kept.pullRequest.number === task.pullRequest.number ? kept : undefined;
		// Nothing more can come: approved at L3, or merged with its CI ended.
		if (same && (same.level === "L3" || (same.approval.merged && same.ciSettled))) {
			records.push(same);
			continue;
		}
		try {
			const record = await checkProofLevel(
				input.source,
				{
					taskId: task.id,
					pullRequest: { number: task.pullRequest.number, url: task.pullRequest.url },
					proven: true,
					...(task.commit ? { commit: task.commit } : {}),
					...(kept && kept.pullRequest.number === task.pullRequest.number ? { since: kept.since } : {}),
					...(input.now ? { now: input.now } : {}),
				},
				input.signal,
			);
			await saveProofLevel(input.queueDir, record);
			records.push(record);
		} catch (error) {
			input.log?.(
				`${task.id} could not read pull request #${task.pullRequest.number}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return records;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}
