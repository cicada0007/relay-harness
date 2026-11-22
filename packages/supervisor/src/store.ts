import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TaskProfile, WorkerTier } from "./route.js";
import {
	AUTONOMY_LEVELS,
	type CommandToFix,
	GATE_FIELDS,
	type QueueFile,
	type QueuePause,
	type QueueQuarantine,
	type RepoIdentity,
	type RepoPolicy,
	type Task,
	type TaskBudgets,
	type TaskFollowUp,
	type TaskPriority,
	type TaskSource,
	type TaskWorkflow,
} from "./types.js";
import { statusWord, tryWord } from "./words.js";

/** One attempt, and one retry with the gate output (D-11). */
export const MAX_ATTEMPTS = 2;

/** Assistant turns per attempt when a task names none (D-08). */
export const DEFAULT_TURN_BUDGET = 80;

/** Runs that may die during one attempt. One more parks the task, so a task that keeps stopping runs cannot hold the queue (D-41). */
export const MAX_RECOVERIES = 2;

/** How often a run touches its lock, so a live run can be told from one that stopped responding. */
export const HEARTBEAT_INTERVAL_MS = 30_000;

/** A run whose lock has gone untouched this long is reported as not responding. */
export const HEARTBEAT_STALE_MS = 5 * 60_000;

/** The branch a task is worked on: `relay/<slug>`. Only the queue names task branches, and only this way. */
export function taskBranchName(slug: string): string {
	return `relay/${slug}`;
}

const MAX_SLUG_CHARS = 40;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 15_000;
const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };

export interface NewTask {
	title: string;
	brief: string;
	source?: TaskSource;
	priority?: TaskPriority;
	/** The task it builds on, or the tasks (D-97). */
	dependsOn?: string | readonly string[];
	budgets?: Partial<TaskBudgets>;
	/** From the Decider's plan (D-47). */
	doneCriteria?: string[];
	profile?: TaskProfile;
	suggestedTier?: WorkerTier;
	planId?: string;
	/** The failing setup command the task is to make pass, from a "fix the failing tests" suggestion (REPO-06). */
	fixes?: CommandToFix;
	/** A new project's set-up task (D-84). */
	setsUp?: boolean;
	/** D-97: the saved workflow whose run adds it. */
	workflow?: TaskWorkflow;
	/** D-102: the pull request Relay opened that it follows up on, pushed to rather than opened beside. */
	followsUp?: TaskFollowUp;
}

export interface AddedTask {
	task: Task;
	/** False when the issue was already in the queue, which is then left as it was. */
	created: boolean;
}

export interface Claim {
	task?: Task;
	/** Tasks parked while looking, because a task they depend on was parked or removed. */
	parked: Task[];
	/**
	 * Planned tasks that build on an earlier task instead while looking, because the task of their plan they were to
	 * build on was parked (D-74). Each one's `passedOver` names that task first.
	 */
	rebased: Task[];
	/** The queue is paused, so nothing was claimed. */
	paused?: QueuePause;
}

/** Queue persisted as one JSON file. Every mutation is a locked read-modify-write, so tasks can be added while a run works the queue. */
export class QueueStore {
	readonly file: string;
	private readonly lockFile: string;

	constructor(readonly dir: string) {
		this.file = join(dir, "queue.json");
		this.lockFile = join(dir, "queue.lock");
	}

	static async init(dir: string, init: { repo: RepoIdentity; baseBranch: string }): Promise<QueueStore> {
		const store = new QueueStore(dir);
		await mkdir(dir, { recursive: true });
		await store.withLock(async () => {
			if (await pathExists(store.file)) {
				// The queue belongs to the repository, not to one checkout of it: follow the checkout if it moved.
				const queue = await store.read();
				queue.repo = { ...init.repo };
				await store.write(queue);
				return;
			}
			await store.write({ version: 2, repo: { ...init.repo }, baseBranch: init.baseBranch, nextSeq: 1, tasks: [] });
		});
		return store;
	}

	async exists(): Promise<boolean> {
		return pathExists(this.file);
	}

	async read(): Promise<QueueFile> {
		return parseQueue(await readFile(this.file, "utf8"), this.file);
	}

	async mutate<T>(fn: (queue: QueueFile) => T): Promise<T> {
		return this.withLock(async () => {
			const queue = await this.read();
			const result = fn(queue);
			await this.write(queue);
			return result;
		});
	}

	async addTask(input: NewTask, now = Date.now()): Promise<AddedTask> {
		const title = firstLine(input.title);
		const brief = input.brief.trim();
		if (!title || !brief) {
			throw new Error("A task needs some text.");
		}
		const turns = input.budgets?.turns ?? DEFAULT_TURN_BUDGET;
		if (!Number.isInteger(turns) || turns < 1) {
			throw new Error("The turn budget must be a positive whole number.");
		}
		const usd = input.budgets?.usd;
		if (usd !== undefined && !(Number.isFinite(usd) && usd > 0)) {
			throw new Error("The spend budget must be a positive number of US dollars.");
		}
		const source = input.source ?? { kind: "text" };
		const doneCriteria = (input.doneCriteria ?? []).map((criterion) => criterion.trim()).filter(Boolean);
		const fixes = input.fixes === undefined ? undefined : commandToFix(input.fixes);
		if (input.fixes !== undefined && !fixes) {
			throw new Error("A task can fix only a test, lint or build command.");
		}
		return this.mutate((queue) => {
			if (source.kind === "issue") {
				const existing = queue.tasks.find(
					(task) =>
						task.status !== "removed" &&
						task.source.kind === "issue" &&
						task.source.repo === source.repo &&
						task.source.number === source.number,
				);
				if (existing) {
					return { task: structuredClone(existing), created: false };
				}
			}
			const upstreams = upstreamsOf(input);
			for (const upstreamId of upstreams) {
				if (findTask(queue, upstreamId).status === "removed") {
					throw new Error(`Task ${upstreamId} was removed, so nothing can build on it.`);
				}
			}
			const dependsOn = dependsOnValue(upstreams);
			const seq = queue.nextSeq;
			queue.nextSeq++;
			const id = `t${String(seq).padStart(4, "0")}`;
			const slug = uniqueSlug(queue, slugify(title) || id);
			const task: Task = {
				id,
				slug,
				title,
				brief,
				...(doneCriteria.length > 0 ? { doneCriteria } : {}),
				source,
				priority: input.priority ?? "normal",
				seq,
				...(dependsOn === undefined ? {} : { dependsOn }),
				...(input.profile ? { profile: { ...input.profile } } : {}),
				...(input.suggestedTier ? { suggestedTier: input.suggestedTier } : {}),
				...(input.planId ? { planId: input.planId } : {}),
				...(fixes ? { fixes } : {}),
				...(input.setsUp === true ? { setsUp: true } : {}),
				...(input.workflow ? { workflow: structuredClone(input.workflow) } : {}),
				...(input.followsUp ? { followsUp: structuredClone(input.followsUp) } : {}),
				status: "queued",
				attempts: 0,
				maxAttempts: MAX_ATTEMPTS,
				branch: taskBranchName(slug),
				budgets: { turns, ...(usd === undefined ? {} : { usd }) },
				history: [],
				createdAt: now,
				updatedAt: now,
			};
			queue.tasks.push(task);
			return { task: structuredClone(task), created: true };
		});
	}

	/**
	 * Takes the next task to run: priority first, then arrival. A task waits until every task it depends on is verified.
	 * When that task was parked or removed the queue never waits on work that will not come: a planned task whose plan's
	 * task was parked builds on the one before it (D-74), and any other is parked.
	 *
	 * `claimable` narrows which tasks this run may take; the others are left queued as they are. A run with no gate takes
	 * only tasks that bring their own (REPO-12, D-84). It is given the queue as it stands, to read what a task builds on.
	 */
	claimNext(now = Date.now(), claimable?: (task: Task, queue: QueueFile) => boolean): Promise<Claim> {
		return this.mutate((queue) => {
			if (queue.paused) {
				return { parked: [], rebased: [], paused: { ...queue.paused } };
			}
			const { parked, rebased } = settleOrphanedDependents(queue, now);
			const seen = claimable ? structuredClone(queue) : undefined;
			for (const task of orderedTasks(queue.tasks)) {
				if (task.status !== "queued") {
					continue;
				}
				if (upstreamsOf(task).some((upstreamId) => findTask(queue, upstreamId).status !== "verified")) {
					continue;
				}
				if (claimable && seen && !claimable(structuredClone(task), seen)) {
					continue;
				}
				task.status = "running";
				// E1: a task waiting at a plan limit is no longer waiting once its next attempt starts.
				delete task.waiting;
				task.startedAt = now;
				task.updatedAt = now;
				return { task: structuredClone(task), parked, rebased };
			}
			return { parked, rebased };
		});
	}

	update(id: string, fn: (task: Task) => void, now = Date.now()): Promise<Task> {
		return this.mutate((queue) => {
			const task = findTask(queue, id);
			fn(task);
			task.updatedAt = now;
			return structuredClone(task);
		});
	}

	removeTask(id: string, now = Date.now()): Promise<Task> {
		return this.update(
			id,
			(task) => {
				if (task.status === "running") {
					throw new Error(`Task ${id} is running. Stop the run first; the attempt goes back to the queue.`);
				}
				if (task.status === "removed") {
					throw new Error(`Task ${id} was already removed.`);
				}
				task.status = "removed";
				task.finishedAt = now;
			},
			now,
		);
	}

	/**
	 * Stops the queue claiming tasks (D-54): a drain. A run already working finishes its current attempts, then stops.
	 * `pauseQueueNow` also stops those attempts at the end of their turn (DASH-10).
	 */
	pause(reason?: string, now = Date.now()): Promise<QueuePause> {
		return this.mutate((queue) => {
			if (!queue.paused) {
				const text = reason?.trim();
				queue.paused = { at: now, ...(text ? { reason: text } : {}) };
			}
			return { ...queue.paused };
		});
	}

	/** Lets the queue claim tasks again. Returns whether it was paused. A quarantined queue stays paused. */
	resume(): Promise<boolean> {
		return this.mutate((queue) => {
			if (queue.quarantined) {
				throw new Error("The queue is quarantined. Lift the quarantine to resume it.");
			}
			const was = queue.paused !== undefined;
			delete queue.paused;
			return was;
		});
	}

	/**
	 * Quarantines the queue: it is paused, and stays paused until a person lifts the quarantine, so neither `resume` nor a
	 * new run can start it by mistake. Quarantining again keeps the first reason and time.
	 */
	quarantine(reason?: string, now = Date.now()): Promise<QueueQuarantine> {
		return this.mutate((queue) => {
			if (!queue.quarantined) {
				const text = reason?.trim();
				queue.quarantined = { at: now, ...(text ? { reason: text } : {}) };
				queue.paused = { at: now, reason: text ? `Quarantined: ${text}` : "Quarantined" };
			}
			queue.paused ??= { at: now, reason: "Quarantined" };
			return { ...queue.quarantined };
		});
	}

	/**
	 * Lifts the quarantine, and the pause that came with it, so the queue can run again. Returns whether it was
	 * quarantined; a queue that was only paused stays paused.
	 */
	liftQuarantine(): Promise<boolean> {
		return this.mutate((queue) => {
			if (!queue.quarantined) {
				return false;
			}
			delete queue.quarantined;
			delete queue.paused;
			return true;
		});
	}

	/** Sets the repository's ceilings, or clears them when none are given. Unset fields are dropped. */
	async setPolicy(policy: RepoPolicy | undefined): Promise<RepoPolicy | undefined> {
		const checked = policy === undefined ? undefined : checkPolicy(policy);
		return this.mutate((queue) => {
			if (checked === undefined || Object.keys(checked).length === 0) {
				delete queue.policy;
				return undefined;
			}
			queue.policy = checked;
			return { ...checked };
		});
	}

	/**
	 * Moves a queued task before another queued task, taking that task's priority, or to the top or bottom of its own
	 * priority. Only the moved task's `seq` changes, unless the gap is too fine to split, when the priority's queued tasks
	 * are numbered again in their new order.
	 */
	moveTask(id: string, to: { before: string } | { position: "top" | "bottom" }, now = Date.now()): Promise<Task> {
		return this.mutate((queue) => {
			const task = findTask(queue, id);
			if (task.status !== "queued") {
				throw new Error(`Task ${id} is ${statusWord(task.status)}; only a queued task can move.`);
			}
			if ("before" in to) {
				if (to.before === id) {
					throw new Error(`Task ${id} cannot move before itself.`);
				}
				const target = findTask(queue, to.before);
				if (target.status !== "queued") {
					throw new Error(`Task ${target.id} is ${target.status}; a task can move only before a queued task.`);
				}
				task.priority = target.priority;
				const peers = queuedPeers(queue, task);
				const index = peers.findIndex((candidate) => candidate.id === target.id);
				const previous = peers[index - 1];
				const seq = previous === undefined ? target.seq - 1 : (previous.seq + target.seq) / 2;
				if (previous === undefined || (seq > previous.seq && seq < target.seq)) {
					task.seq = seq;
				} else {
					renumber([...peers.slice(0, index), task, ...peers.slice(index)]);
				}
			} else {
				const peers = queuedPeers(queue, task);
				const seqs = peers.map((candidate) => candidate.seq);
				if (seqs.length > 0) {
					task.seq = to.position === "top" ? Math.min(...seqs) - 1 : Math.max(...seqs) + 1;
				}
			}
			task.updatedAt = now;
			return structuredClone(task);
		});
	}

	/**
	 * Replaces a waiting task's brief: what its agent is asked to do, as the contract screen's Edit changes it before the
	 * task first runs (REPO-12). The title stays, since it is what sync sends (D-57). A task that has started keeps its
	 * brief: a parked one is told what changed with `retryTask`'s note, and a running one through the control channel.
	 */
	async setBrief(id: string, brief: string, now = Date.now()): Promise<Task> {
		const text = brief.trim();
		if (!text) {
			throw new Error("A task needs some text.");
		}
		return this.update(
			id,
			(task) => {
				if (task.status !== "queued") {
					throw new Error(`Task ${id} is ${statusWord(task.status)}; only a queued task's brief can change.`);
				}
				task.brief = text;
			},
			now,
		);
	}

	/**
	 * Changes a task's budgets. A running attempt keeps the budgets it started with unless the run is told through the
	 * control channel; the next attempt uses these.
	 */
	async setBudgets(id: string, budgets: Partial<TaskBudgets>, now = Date.now()): Promise<Task> {
		if (budgets.turns === undefined && budgets.usd === undefined) {
			throw new Error("Give a turn budget, a spend budget, or both.");
		}
		checkBudgets(budgets);
		return this.update(
			id,
			(task) => {
				if (task.status !== "queued" && task.status !== "parked" && task.status !== "running") {
					throw new Error(
						`Task ${id} is ${statusWord(task.status)}; only the budgets of a task that is queued, running or set aside can change.`,
					);
				}
				task.budgets = {
					turns: budgets.turns ?? task.budgets.turns,
					...(budgets.usd !== undefined
						? { usd: budgets.usd }
						: task.budgets.usd !== undefined
							? { usd: task.budgets.usd }
							: {}),
				};
			},
			now,
		);
	}

	/**
	 * Added 23 Nov 2026: gives a task its own spend limit on Relay's models (`Task.relayLimitUsd`), from its stop. It holds
	 * from the task's next attempt.
	 */
	async setRelayLimit(id: string, usd: number, now = Date.now()): Promise<Task> {
		if (!(Number.isFinite(usd) && usd > 0)) {
			throw new Error("The spend limit must be a positive number of US dollars.");
		}
		return this.update(
			id,
			(task) => {
				task.relayLimitUsd = usd;
			},
			now,
		);
	}

	/**
	 * Splits a waiting task into parts that run one after another, each a new task with the original's priority and
	 * budgets. The first part builds on what the original built on, and anything that built on the original builds on the
	 * last part instead, beside whatever else it built on (D-97). The original is removed. Returns the parts in order.
	 */
	async splitTask(id: string, parts: string[], now = Date.now()): Promise<Task[]> {
		const texts = parts.map((part) => part.trim());
		if (texts.length < 2 || texts.some((text) => !text)) {
			throw new Error("A task splits into at least two parts, each with some text.");
		}
		return this.mutate((queue) => {
			const original = findTask(queue, id);
			if (original.status !== "queued" && original.status !== "parked") {
				throw new Error(
					`Task ${id} is ${statusWord(original.status)}; only a task that is queued or set aside can be split.`,
				);
			}
			const quoted = original.brief
				.split("\n")
				.map((line) => (line ? `> ${line}` : ">"))
				.join("\n");
			const created: Task[] = [];
			const fixes = commandToFix(original.fixes);
			for (const [index, text] of texts.entries()) {
				const seq = queue.nextSeq;
				queue.nextSeq++;
				const partId = `t${String(seq).padStart(4, "0")}`;
				const title = firstLine(text);
				const slug = uniqueSlug(queue, slugify(title) || partId);
				const previous = created.at(-1);
				const dependsOn = previous ? previous.id : original.dependsOn;
				// REPO-06: the last part builds on all the others, so its branch is where the whole fix is to be tried.
				const last = index === texts.length - 1;
				const task: Task = {
					id: partId,
					slug,
					title,
					brief: `${text}\n\nThis is part ${index + 1} of ${texts.length} of ${original.id}: ${original.title}, which a person split. Do only this part. The original brief:\n\n${quoted}`,
					source: { kind: "text" },
					priority: original.priority,
					seq,
					...(dependsOn === undefined ? {} : { dependsOn }),
					status: "queued",
					attempts: 0,
					maxAttempts: MAX_ATTEMPTS,
					branch: taskBranchName(slug),
					budgets: { ...original.budgets },
					history: [],
					splitFrom: original.id,
					...(last && fixes ? { fixes } : {}),
					// D-84: the last part's commit holds every part, so it is the one Relay's setup checks.
					...(last && original.setsUp === true ? { setsUp: true } : {}),
					// D-97: every part is the workflow run's, held to its checks and opened as it asks.
					...(original.workflow ? { workflow: structuredClone(original.workflow) } : {}),
					createdAt: now,
					updatedAt: now,
				};
				queue.tasks.push(task);
				created.push(task);
			}
			const last = created.at(-1);
			for (const task of queue.tasks) {
				const upstreams = upstreamsOf(task);
				if (last && upstreams.includes(original.id) && task.splitFrom !== original.id) {
					task.dependsOn = dependsOnValue(
						upstreams.map((upstreamId) => (upstreamId === original.id ? last.id : upstreamId)),
					);
					task.updatedAt = now;
				}
			}
			original.status = "removed";
			original.removedReason = `split into ${created.map((task) => task.id).join(", ")}`;
			original.finishedAt = now;
			original.updatedAt = now;
			return created.map((task) => structuredClone(task));
		});
	}

	/**
	 * Takes a waiting task off the queue, recording that a person cancelled it and why. A running task is cancelled
	 * through the run's control channel instead, so its attempt is stopped and recorded.
	 */
	cancelTask(id: string, note?: string, now = Date.now()): Promise<Task> {
		const text = note?.trim();
		return this.update(
			id,
			(task) => {
				if (task.status === "running") {
					throw new Error(
						`Task ${id} is running. Cancel it through the run's control channel, which stops the attempt at the end of its turn.`,
					);
				}
				if (task.status !== "queued" && task.status !== "parked") {
					throw new Error(
						`Task ${id} is ${statusWord(task.status)}; only a task that is queued or set aside can be cancelled.`,
					);
				}
				task.status = "removed";
				task.removedReason = text ? `cancelled by a person: ${text}` : "cancelled by a person";
				task.finishedAt = now;
			},
			now,
		);
	}

	/**
	 * Sends a parked task back to the queue for one more attempt (D-54). The attempt resumes the task's session and is
	 * told why the last one stopped, with the person's note when there is one. Budgets may be raised on the way.
	 */
	async retryTask(
		id: string,
		input: { note?: string; budgets?: Partial<TaskBudgets> } = {},
		now = Date.now(),
	): Promise<Task> {
		const turns = input.budgets?.turns;
		if (turns !== undefined && !(Number.isInteger(turns) && turns >= 1)) {
			throw new Error("The turn budget must be a positive whole number.");
		}
		const usd = input.budgets?.usd;
		if (usd !== undefined && !(Number.isFinite(usd) && usd > 0)) {
			throw new Error("The spend budget must be a positive number of US dollars.");
		}
		return this.mutate((queue) => {
			const task = findTask(queue, id);
			if (task.status !== "parked") {
				throw new Error(`Task ${id} is ${statusWord(task.status)}; only a task that was set aside can be retried.`);
			}
			for (const upstreamId of upstreamsOf(task)) {
				const upstream = findTask(queue, upstreamId);
				if (upstream.status === "parked" || upstream.status === "removed") {
					throw new Error(`Task ${id} builds on ${upstream.id}, which is ${upstream.status}. Retry that first.`);
				}
			}
			const note = input.note?.trim();
			const blocked = task.history.at(-1)?.outcome === "blocked";
			task.status = "queued";
			if (task.release?.held !== undefined) {
				// D-88: held for a different release of Relay, not for anything it did. Its attempt was not spent, and its
				// next one is told what it would have been told.
				task.maxAttempts = Math.max(task.maxAttempts, task.attempts + 1);
				if (note) {
					task.lastFailure = [task.lastFailure, `A person sent the task back: ${note}`]
						.filter(Boolean)
						.join("\n\n");
				}
			} else {
				const told = [
					task.lastFailure ?? task.parkedReason ?? "The task was parked.",
					note ? `A person sent the task back: ${note}` : "A person sent the task back for another attempt.",
					blocked
						? "Delete BLOCKED.md once what it asked for is resolved; while it is in the change, the task stays blocked."
						: "",
				].filter(Boolean);
				task.maxAttempts = task.attempts + 1;
				task.lastFailure = told.join("\n\n");
			}
			// D-88: a person sent it on, so its next attempt is pinned again, to the Relay and lessons that run it then.
			delete task.release;
			task.budgets = {
				turns: turns ?? task.budgets.turns,
				...(usd !== undefined ? { usd } : task.budgets.usd !== undefined ? { usd: task.budgets.usd } : {}),
			};
			delete task.parkedReason;
			// E6: the structured stop was the parked attempt's; the retry starts afresh.
			delete task.stop;
			delete task.finishedAt;
			delete task.recoveries;
			task.updatedAt = now;
			return structuredClone(task);
		});
	}

	/** Changes a waiting task's priority; the run takes higher priorities first. */
	setPriority(id: string, priority: TaskPriority, now = Date.now()): Promise<Task> {
		return this.update(
			id,
			(task) => {
				if (task.status !== "queued" && task.status !== "parked") {
					throw new Error(`Task ${id} is ${statusWord(task.status)}; only a waiting task's priority can change.`);
				}
				task.priority = priority;
			},
			now,
		);
	}

	/**
	 * Returns tasks left `running` by a run that died to the queue, to resume their attempts. A task whose attempt has
	 * now outlived more than MAX_RECOVERIES runs is parked instead (D-41). Only call while holding the supervisor lock.
	 */
	recoverInterrupted(now = Date.now()): Promise<{ requeued: Task[]; parked: Task[] }> {
		return this.mutate((queue) => {
			const requeued: Task[] = [];
			const parked: Task[] = [];
			for (const task of queue.tasks.filter((candidate) => candidate.status === "running")) {
				const attempt = task.attempts + 1;
				task.recoveries = (task.recoveries ?? 0) + 1;
				task.history.push({
					attempt,
					startedAt: task.startedAt ?? now,
					finishedAt: now,
					outcome: "interrupted",
					detail: "a previous run stopped before the attempt finished",
				});
				task.updatedAt = now;
				if (task.recoveries > MAX_RECOVERIES) {
					task.status = "parked";
					task.parkedReason = `runs stopped during its ${tryWord(attempt)} ${task.recoveries} times`;
					task.lastFailure = task.parkedReason;
					task.finishedAt = now;
					parked.push(structuredClone(task));
				} else {
					task.status = "queued";
					requeued.push(structuredClone(task));
				}
			}
			return { requeued, parked };
		});
	}

	private async withLock<T>(fn: () => Promise<T>): Promise<T> {
		const deadline = Date.now() + LOCK_TIMEOUT_MS;
		while (true) {
			try {
				const handle = await open(this.lockFile, "wx");
				await handle.writeFile(`${process.pid}\n`);
				await handle.close();
				break;
			} catch (error) {
				if (!isErrnoCode(error, "EEXIST")) {
					throw error;
				}
				if (await isStaleLock(this.lockFile)) {
					await rm(this.lockFile, { force: true });
					continue;
				}
				if (Date.now() > deadline) {
					throw new Error(`Timed out waiting for queue lock ${this.lockFile}`);
				}
				await sleep(20);
			}
		}
		try {
			return await fn();
		} finally {
			await rm(this.lockFile, { force: true });
		}
	}

	private async write(queue: QueueFile): Promise<void> {
		const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(tmp, `${JSON.stringify(queue, null, "\t")}\n`);
		await rename(tmp, this.file);
	}
}

/** Tasks in the order a run takes them: priority, then arrival. */
export function orderedTasks(tasks: readonly Task[]): Task[] {
	return [...tasks].sort(
		(left, right) => PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority] || left.seq - right.seq,
	);
}

/** The other queued tasks of the task's priority, in the order a run takes them. */
function queuedPeers(queue: QueueFile, task: Task): Task[] {
	return orderedTasks(queue.tasks).filter(
		(candidate) => candidate.status === "queued" && candidate.priority === task.priority && candidate.id !== task.id,
	);
}

/** Numbers tasks one apart in the given order, from the lowest `seq` among them. */
function renumber(tasks: Task[]): void {
	const start = Math.floor(Math.min(...tasks.map((task) => task.seq)));
	for (const [index, task] of tasks.entries()) {
		task.seq = start + index;
	}
}

/**
 * A task's command to fix (REPO-06), or undefined when `value` is not one. What a queue file holds may be old or edited
 * by hand, so it is read through this before anything runs it.
 */
export function commandToFix(value: unknown): CommandToFix | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { field, command } = value as Record<string, unknown>;
	const gate = GATE_FIELDS.find((candidate) => candidate === field);
	return gate && typeof command === "string" && command.trim() ? { field: gate, command } : undefined;
}

function checkBudgets(budgets: Partial<TaskBudgets>): void {
	const { turns, usd } = budgets;
	if (turns !== undefined && !(Number.isInteger(turns) && turns >= 1)) {
		throw new Error("The turn budget must be a positive whole number.");
	}
	if (usd !== undefined && !(Number.isFinite(usd) && usd > 0)) {
		throw new Error("The spend budget must be a positive number of US dollars.");
	}
}

/** The policy with its unset fields dropped. Throws on a value no ceiling can have. */
function checkPolicy(policy: RepoPolicy): RepoPolicy {
	const { maxTurnsPerTask, maxUsdPerTask, maxUsdPerDay, autonomy } = policy;
	if (maxTurnsPerTask !== undefined && !(Number.isInteger(maxTurnsPerTask) && maxTurnsPerTask >= 1)) {
		throw new Error("The turn ceiling must be a positive whole number.");
	}
	for (const [name, value] of [
		["per-task spend ceiling", maxUsdPerTask],
		["daily spend ceiling", maxUsdPerDay],
	] as const) {
		if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
			throw new Error(`The ${name} must be a positive number of US dollars.`);
		}
	}
	if (autonomy !== undefined && !AUTONOMY_LEVELS.includes(autonomy)) {
		throw new Error(`Autonomy must be one of ${AUTONOMY_LEVELS.join(", ")}.`);
	}
	return {
		...(maxTurnsPerTask === undefined ? {} : { maxTurnsPerTask }),
		...(maxUsdPerTask === undefined ? {} : { maxUsdPerTask }),
		...(maxUsdPerDay === undefined ? {} : { maxUsdPerDay }),
		...(autonomy === undefined ? {} : { autonomy }),
	};
}

/**
 * Settles every queued task whose upstream will not be verified, repeating until a whole chain is settled.
 *
 * A planned task whose upstream is a parked task of the same plan builds on that task's own upstreams instead, or on the
 * queue's base when it had none, and the parked task joins its `passedOver` (D-74). A plan chains tasks mostly so they
 * do not change the same files on separate branches, and the task's own part can often still be done; its agent is told
 * what is missing. Every other dependent is parked: a person chained it, or its upstream was removed or is missing.
 *
 * D-84: a task built on a parked set-up task waits for it instead. Nothing can be checked without the project it sets
 * up, and the person is asked to send it back, so its tasks go on once it is verified.
 *
 * D-97: a task that builds on several is settled upstream by upstream, by the same rules. One upstream that parks it
 * parks it, naming that one; the others are kept, waited for, or replaced by their own upstreams.
 */
function settleOrphanedDependents(queue: QueueFile, now: number): { parked: Task[]; rebased: Task[] } {
	const parked: Task[] = [];
	const rebased = new Map<string, Task>();
	let changed = true;
	while (changed) {
		changed = false;
		for (const task of queue.tasks) {
			if (task.status !== "queued" || task.dependsOn === undefined) {
				continue;
			}
			const kept: string[] = [];
			const passedOver: string[] = [];
			let parkedReason: string | undefined;
			for (const upstreamId of upstreamsOf(task)) {
				const upstream = queue.tasks.find((candidate) => candidate.id === upstreamId);
				if (upstream && upstream.status !== "parked" && upstream.status !== "removed") {
					kept.push(upstreamId);
					continue;
				}
				if (upstream?.status === "parked" && upstream.setsUp === true) {
					kept.push(upstreamId);
					continue;
				}
				// D-88: held for a different release of Relay, not given up on, so what builds on it waits for it.
				if (upstream?.status === "parked" && upstream.release?.held !== undefined) {
					kept.push(upstreamId);
					continue;
				}
				if (upstream?.status === "parked" && task.planId !== undefined && upstream.planId === task.planId) {
					passedOver.push(upstream.id);
					kept.push(...upstreamsOf(upstream));
					continue;
				}
				parkedReason = upstream
					? `upstream ${upstream.id} ${upstream.status}`
					: `upstream ${upstreamId} is missing`;
				break;
			}
			if (parkedReason !== undefined) {
				task.status = "parked";
				task.parkedReason = parkedReason;
				task.finishedAt = now;
				task.updatedAt = now;
				rebased.delete(task.id);
				parked.push(structuredClone(task));
				changed = true;
				continue;
			}
			if (passedOver.length === 0) {
				continue;
			}
			task.passedOver = [...(task.passedOver ?? []), ...passedOver];
			const dependsOn = dependsOnValue(kept.filter((upstreamId) => upstreamId !== task.id));
			if (dependsOn === undefined) {
				delete task.dependsOn;
			} else {
				task.dependsOn = dependsOn;
			}
			task.updatedAt = now;
			rebased.set(task.id, task);
			changed = true;
		}
	}
	return { parked, rebased: [...rebased.values()].map((task) => structuredClone(task)) };
}

/**
 * The tasks a task builds on (D-97), in the order it names them: none, the one a queue file has always held as a
 * string, or a list. What a queue file holds may be old or edited by hand, so anything that is not an id is left out.
 */
export function upstreamsOf(task: { dependsOn?: string | readonly string[] }): string[] {
	const value = task.dependsOn;
	const ids = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	const seen = new Set<string>();
	for (const id of ids) {
		if (typeof id === "string" && id.trim()) {
			seen.add(id.trim());
		}
	}
	return [...seen];
}

/** How a task's upstreams are stored (D-97): one as a string, so a queue file reads as it always has; several as a list. */
export function dependsOnValue(ids: readonly string[]): string | string[] | undefined {
	const unique = upstreamsOf({ dependsOn: ids });
	return unique.length === 0 ? undefined : unique.length === 1 ? unique[0] : unique;
}

/** Prevents two runs from working the same queue. Returns a release function. */
export async function acquireSupervisorLock(dir: string): Promise<() => Promise<void>> {
	await mkdir(dir, { recursive: true });
	const file = join(dir, "supervisor.pid");
	// The pid is written to a private file and hard-linked into place, so the lock never exists without its pid and a
	// second run starting at the same moment cannot mistake it for a dead one.
	const claim = `${file}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(claim, `${process.pid}\n`);
	try {
		for (let tries = 0; tries < 2; tries++) {
			try {
				await link(claim, file);
				return async () => {
					await rm(file, { force: true });
				};
			} catch (error) {
				if (!isErrnoCode(error, "EEXIST")) {
					throw error;
				}
				const pid = Number.parseInt(await readFile(file, "utf8").catch(() => ""), 10);
				if (Number.isInteger(pid) && pid !== process.pid && isProcessAlive(pid)) {
					throw new Error(`Another run (pid ${pid}) is already working this queue.`);
				}
				await rm(file, { force: true });
			}
		}
		throw new Error(`Could not acquire the run lock ${file}`);
	} finally {
		await rm(claim, { force: true });
	}
}

/** The pid of the run working this queue, if one is alive. */
export async function runningSupervisorPid(dir: string): Promise<number | undefined> {
	const pid = Number.parseInt(await readFile(join(dir, "supervisor.pid"), "utf8").catch(() => ""), 10);
	return Number.isInteger(pid) && isProcessAlive(pid) ? pid : undefined;
}

export interface SupervisorRun {
	pid: number;
	/** When the run last touched its lock, in epoch milliseconds. */
	heartbeatAt: number;
}

/** The run working this queue, if its process is alive, and when it last showed it was responding. */
export async function runningSupervisor(dir: string): Promise<SupervisorRun | undefined> {
	const file = join(dir, "supervisor.pid");
	const pid = Number.parseInt(await readFile(file, "utf8").catch(() => ""), 10);
	if (!Number.isInteger(pid) || !isProcessAlive(pid)) {
		return undefined;
	}
	const heartbeatAt = await stat(file).then(
		(info) => info.mtimeMs,
		() => undefined,
	);
	return heartbeatAt === undefined ? undefined : { pid, heartbeatAt };
}

/** Touches the run lock every `intervalMs` until the returned function is called. */
export function startSupervisorHeartbeat(dir: string, intervalMs = HEARTBEAT_INTERVAL_MS): () => void {
	const file = join(dir, "supervisor.pid");
	const timer = setInterval(() => {
		const now = new Date();
		utimes(file, now, now).catch(() => {});
	}, intervalMs);
	timer.unref();
	return () => clearInterval(timer);
}

export function findTask(queue: QueueFile, id: string): Task {
	const task = queue.tasks.find((candidate) => candidate.id === id);
	if (!task) {
		throw new Error(`Unknown task: ${id}`);
	}
	return task;
}

/** Lowercase ASCII words joined by hyphens, cut at a word boundary. Safe as a branch and a file name. */
export function slugify(text: string): string {
	const words = text
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
	if (words.length <= MAX_SLUG_CHARS) {
		return words;
	}
	const cut = words.slice(0, MAX_SLUG_CHARS);
	const boundary = cut.lastIndexOf("-");
	return (boundary >= 10 ? cut.slice(0, boundary) : cut).replace(/-+$/u, "");
}

function uniqueSlug(queue: QueueFile, base: string): string {
	let slug = base;
	for (let suffix = 2; queue.tasks.some((task) => task.slug === slug); suffix++) {
		slug = `${base}-${suffix}`;
	}
	return slug;
}

function firstLine(text: string): string {
	return (text.trim().split("\n", 1)[0] ?? "").trim();
}

function parseQueue(text: string, file: string): QueueFile {
	const value: unknown = JSON.parse(text);
	if (
		!value ||
		typeof value !== "object" ||
		(value as { version?: unknown }).version !== 2 ||
		!Array.isArray((value as { tasks?: unknown }).tasks)
	) {
		throw new Error(`Unrecognized queue file: ${file}`);
	}
	return value as QueueFile;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return isErrnoCode(error, "EPERM");
	}
}

async function isStaleLock(file: string): Promise<boolean> {
	try {
		return Date.now() - (await stat(file)).mtimeMs > LOCK_STALE_MS;
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) {
			return false;
		}
		throw error;
	}
}

async function pathExists(file: string): Promise<boolean> {
	try {
		await stat(file);
		return true;
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) {
			return false;
		}
		throw error;
	}
}

function isErrnoCode(error: unknown, code: string): boolean {
	return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
