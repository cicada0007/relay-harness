import { randomUUID } from "node:crypto";
import { appendFile, link, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { QueueFile, Task } from "./types.js";

export const DEFAULT_MAX_ATTEMPTS = 4;

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 15_000;

export interface NewTask {
	prompt: string;
	gates?: string[];
	maxAttempts?: number;
}

export interface SupervisorEvent {
	type: string;
	taskId?: string;
	[key: string]: unknown;
}

/** Queue persisted as one JSON file. Every mutation is a locked read-modify-write, so separate processes can add tasks while a supervisor runs. */
export class QueueStore {
	readonly file: string;
	private readonly lockFile: string;
	private readonly eventsFile: string;

	constructor(readonly dir: string) {
		this.file = join(dir, "queue.json");
		this.lockFile = join(dir, "queue.lock");
		this.eventsFile = join(dir, "events.jsonl");
	}

	static async init(dir: string, init: { baseBranch: string; defaultGates?: string[] }): Promise<QueueStore> {
		const store = new QueueStore(dir);
		await mkdir(dir, { recursive: true });
		await store.withLock(async () => {
			if (await pathExists(store.file)) {
				return;
			}
			await store.write({
				version: 1,
				baseBranch: init.baseBranch,
				defaultGates: [...(init.defaultGates ?? [])],
				nextId: 1,
				tasks: [],
			});
		});
		return store;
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

	async addTask(input: NewTask, now = Date.now()): Promise<Task> {
		const prompt = input.prompt.trim();
		if (!prompt) {
			throw new Error("Task prompt must not be empty.");
		}
		const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
		if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
			throw new Error("maxAttempts must be a positive integer.");
		}
		return this.mutate((queue) => {
			const id = `t${String(queue.nextId).padStart(4, "0")}`;
			queue.nextId++;
			const task: Task = {
				id,
				prompt,
				gates: [...(input.gates ?? [])],
				status: "pending",
				attempts: 0,
				maxAttempts,
				branch: `supervisor/${id}`,
				createdAt: now,
				updatedAt: now,
				history: [],
			};
			queue.tasks.push(task);
			return structuredClone(task);
		});
	}

	claimNext(now = Date.now()): Promise<Task | undefined> {
		return this.mutate((queue) => {
			const task = queue.tasks.find((candidate) => candidate.status === "pending");
			if (!task) {
				return undefined;
			}
			task.status = "running";
			task.startedAt = now;
			task.updatedAt = now;
			return structuredClone(task);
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

	/** Returns tasks left `running` by a supervisor that died to the queue. Only call while holding the supervisor lock. */
	recoverInterrupted(now = Date.now()): Promise<Task[]> {
		return this.mutate((queue) => {
			const recovered = queue.tasks.filter((task) => task.status === "running");
			for (const task of recovered) {
				task.status = "pending";
				task.history.push({
					attempt: task.attempts + 1,
					startedAt: task.startedAt ?? now,
					finishedAt: now,
					outcome: "interrupted",
					detail: "supervisor stopped before the attempt finished",
				});
				task.updatedAt = now;
			}
			return recovered.map((task) => structuredClone(task));
		});
	}

	/** Puts a blocked or done task back in the queue with a fresh attempt budget. */
	requeue(id: string, now = Date.now()): Promise<Task> {
		return this.update(
			id,
			(task) => {
				if (task.status === "running") {
					throw new Error(`Task ${id} is running.`);
				}
				task.status = "pending";
				task.attempts = 0;
				task.lastFingerprint = undefined;
				task.finishedAt = undefined;
			},
			now,
		);
	}

	async appendEvent(event: SupervisorEvent, now = Date.now()): Promise<void> {
		await appendFile(this.eventsFile, `${JSON.stringify({ ts: now, ...event })}\n`);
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

/** Prevents two supervisors from running the same queue. Returns a release function. */
export async function acquireSupervisorLock(dir: string): Promise<() => Promise<void>> {
	await mkdir(dir, { recursive: true });
	const file = join(dir, "supervisor.pid");
	// The pid is written to a private file and hard-linked into place, so the lock never exists without its pid and a
	// second supervisor starting at the same moment cannot mistake it for a dead one.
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
					throw new Error(`Another supervisor (pid ${pid}) is already running this queue.`);
				}
				await rm(file, { force: true });
			}
		}
		throw new Error(`Could not acquire supervisor lock ${file}`);
	} finally {
		await rm(claim, { force: true });
	}
}

export function findTask(queue: QueueFile, id: string): Task {
	const task = queue.tasks.find((candidate) => candidate.id === id);
	if (!task) {
		throw new Error(`Unknown task: ${id}`);
	}
	return task;
}

function parseQueue(text: string, file: string): QueueFile {
	const value: unknown = JSON.parse(text);
	if (
		!value ||
		typeof value !== "object" ||
		(value as { version?: unknown }).version !== 1 ||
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
