import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TaskProfile, WorkerTier } from "./route.js";
import type { QueueFile, QueuePause, RepoIdentity, Task, TaskBudgets, TaskPriority, TaskSource } from "./types.js";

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

const MAX_SLUG_CHARS = 40;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 15_000;
const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };

export interface NewTask {
	title: string;
	brief: string;
	source?: TaskSource;
	priority?: TaskPriority;
	dependsOn?: string;
	budgets?: Partial<TaskBudgets>;
	/** From the Decider's plan (D-47). */
	doneCriteria?: string[];
	profile?: TaskProfile;
	suggestedTier?: WorkerTier;
	planId?: string;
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
			if (input.dependsOn !== undefined && findTask(queue, input.dependsOn).status === "removed") {
				throw new Error(`Task ${input.dependsOn} was removed, so nothing can build on it.`);
			}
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
				...(input.dependsOn === undefined ? {} : { dependsOn: input.dependsOn }),
				...(input.profile ? { profile: { ...input.profile } } : {}),
				...(input.suggestedTier ? { suggestedTier: input.suggestedTier } : {}),
				...(input.planId ? { planId: input.planId } : {}),
				status: "queued",
				attempts: 0,
				maxAttempts: MAX_ATTEMPTS,
				branch: `relay/${slug}`,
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
	 * Takes the next task to run: priority first, then arrival. A task waits until the task it depends on is verified,
	 * and is parked when that task was parked or removed, so the queue never waits on work that will not come.
	 */
	claimNext(now = Date.now()): Promise<Claim> {
		return this.mutate((queue) => {
			if (queue.paused) {
				return { parked: [], paused: { ...queue.paused } };
			}
			const parked = parkOrphanedDependents(queue, now);
			for (const task of orderedTasks(queue.tasks)) {
				if (task.status !== "queued") {
					continue;
				}
				if (task.dependsOn !== undefined && findTask(queue, task.dependsOn).status !== "verified") {
					continue;
				}
				task.status = "running";
				task.startedAt = now;
				task.updatedAt = now;
				return { task: structuredClone(task), parked };
			}
			return { parked };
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

	/** Stops the queue claiming tasks (D-54). A run already working finishes its current attempts, then stops. */
	pause(reason?: string, now = Date.now()): Promise<QueuePause> {
		return this.mutate((queue) => {
			if (!queue.paused) {
				const text = reason?.trim();
				queue.paused = { at: now, ...(text ? { reason: text } : {}) };
			}
			return { ...queue.paused };
		});
	}

	/** Lets the queue claim tasks again. Returns whether it was paused. */
	resume(): Promise<boolean> {
		return this.mutate((queue) => {
			const was = queue.paused !== undefined;
			delete queue.paused;
			return was;
		});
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
				throw new Error(`Task ${id} is ${task.status}; only a parked task can be retried.`);
			}
			if (task.dependsOn !== undefined) {
				const upstream = findTask(queue, task.dependsOn);
				if (upstream.status === "parked" || upstream.status === "removed") {
					throw new Error(`Task ${id} builds on ${upstream.id}, which is ${upstream.status}. Retry that first.`);
				}
			}
			const note = input.note?.trim();
			const blocked = task.history.at(-1)?.outcome === "blocked";
			const told = [
				task.lastFailure ?? task.parkedReason ?? "The task was parked.",
				note ? `A person sent the task back: ${note}` : "A person sent the task back for another attempt.",
				blocked
					? "Delete BLOCKED.md once what it asked for is resolved; while it is in the change, the task stays blocked."
					: "",
			].filter(Boolean);
			task.status = "queued";
			task.maxAttempts = task.attempts + 1;
			task.lastFailure = told.join("\n\n");
			task.budgets = {
				turns: turns ?? task.budgets.turns,
				...(usd !== undefined ? { usd } : task.budgets.usd !== undefined ? { usd: task.budgets.usd } : {}),
			};
			delete task.parkedReason;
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
					throw new Error(`Task ${id} is ${task.status}; only a waiting task's priority can change.`);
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
					task.parkedReason = `runs stopped during attempt ${attempt} ${task.recoveries} times`;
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

/** Parks every queued task whose upstream was parked or removed, repeating until a chain of dependents is all parked. */
function parkOrphanedDependents(queue: QueueFile, now: number): Task[] {
	const parked: Task[] = [];
	let changed = true;
	while (changed) {
		changed = false;
		for (const task of queue.tasks) {
			if (task.status !== "queued" || task.dependsOn === undefined) {
				continue;
			}
			const upstream = queue.tasks.find((candidate) => candidate.id === task.dependsOn);
			if (upstream && upstream.status !== "parked" && upstream.status !== "removed") {
				continue;
			}
			task.status = "parked";
			task.parkedReason = upstream
				? `upstream ${upstream.id} ${upstream.status}`
				: `upstream ${task.dependsOn} is missing`;
			task.finishedAt = now;
			task.updatedAt = now;
			parked.push(structuredClone(task));
			changed = true;
		}
	}
	return parked;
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
