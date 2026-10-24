/**
 * A FEW AT ONCE, FOR EVERY RELAY PROCESS ON THIS MACHINE: a counting semaphore whose permits are files in one folder,
 * so queue runs of different repositories (each its own process) share the same limit.
 *
 * A slot is a file `slot-<n>.json` made with an exclusive create, holding the pid that took it; giving it back removes
 * it. A slot whose process is gone (it died without giving it back) is taken back by the next one that looks. Within a
 * process, those who wait are served in the order they came; across processes, whoever looks first after a slot is
 * free takes it. One who waits waits, never fails: until a slot is free or its signal stops it. The wait is said in the
 * log once when it starts and once when it ends.
 *
 * Used by the meta-harness (D-98, amended in round 3 on 25 Oct 2026) for the E2B machines this machine runs at once and
 * for the model calls its arms make through the model proxy (`core/meta/limits.ts`).
 */

import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** How often one who waits looks again, when no slot this process gave back woke it first. */
const DEFAULT_POLL_MS = 1_000;
/** How long a slot file that cannot be read is taken to be one another process is writing. */
const UNREADABLE_GRACE_MS = 10_000;

/** One who asks for a slot. */
export interface SlotRequest {
	/** What the slot is for, in the log's words: "t0001's arm a2". */
	what: string;
	/** Stops the wait: the slot is then not taken, and `acquire` rejects with the signal's reason. */
	signal?: AbortSignal;
}

/** What a slot is asked of: one call, and the slot is given back by calling what it resolves to. */
export interface Slots {
	acquire(request: SlotRequest): Promise<() => void>;
}

export interface SlotPoolOptions {
	/** The pool's folder: every pool made with it, in any process, shares its slots. */
	dir: string;
	/** The most slots taken at once. */
	max: number;
	/** What one slot is, for the log: "E2B machine", "model call to Anthropic". */
	noun: string;
	/** Where the most comes from, for the log: "relay.arch's limits.e2bMachines; meta.machines in settings changes it". */
	from: string;
	pollMs?: number;
	log?: (line: string) => void;
	now?: () => number;
	/** Whether a process still runs. Tests replace it. */
	alive?: (pid: number) => boolean;
}

interface SlotFile {
	pid: number;
	token: string;
	what: string;
	at: number;
}

/** Those waiting in this process for a slot of each folder, woken when one is given back here. */
const wakers = new Map<string, Set<() => void>>();

export class SlotPool implements Slots {
	readonly max: number;
	/** The last one in line in this process: the next waits for it to have its slot, or to give up. */
	private line: Promise<void> = Promise.resolve();

	constructor(private readonly options: SlotPoolOptions) {
		this.max = Math.max(1, Math.trunc(options.max));
	}

	/** How many slots are taken now, by any process. */
	inUse(): number {
		let taken = 0;
		for (let index = 0; index < this.max; index++) {
			const held = this.read(this.file(index));
			if (held && this.alive(held.pid)) taken++;
		}
		return taken;
	}

	async acquire(request: SlotRequest): Promise<() => void> {
		const before = this.line;
		let done!: () => void;
		this.line = new Promise<void>((resolve) => {
			done = resolve;
		});
		try {
			await untilOrAborted(before, request.signal);
			return await this.take(request);
		} finally {
			done();
		}
	}

	private async take(request: SlotRequest): Promise<() => void> {
		const { signal } = request;
		const now = this.options.now ?? Date.now;
		let waitedFrom: number | undefined;
		for (;;) {
			signal?.throwIfAborted();
			const release = this.tryTake(request.what);
			if (release) {
				if (waitedFrom !== undefined) {
					this.options.log?.(
						`${request.what} has its ${this.options.noun} after waiting ${secondsText(now() - waitedFrom)}`,
					);
				}
				return release;
			}
			if (waitedFrom === undefined) {
				waitedFrom = now();
				this.options.log?.(
					`${request.what} waits for a free ${this.options.noun}: all ${this.max} that this machine runs at once are in use (${this.options.from})`,
				);
			}
			await this.pause(signal);
		}
	}

	/** A slot now, or undefined when every one is taken. */
	private tryTake(what: string): (() => void) | undefined {
		mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
		for (let index = 0; index < this.max; index++) {
			const file = this.file(index);
			for (let tries = 0; tries < 2; tries++) {
				const token = randomBytes(8).toString("hex");
				const held: SlotFile = { pid: process.pid, token, what, at: Date.now() };
				try {
					writeFileSync(file, JSON.stringify(held), { flag: "wx", mode: 0o600 });
					return this.releaser(file, token);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
				// Taken: by a process that still runs, or by one that is gone and never gave it back. A slot file that
				// cannot be read yet is one being written now, unless it has been so for a while.
				const holder = this.read(file);
				if (holder ? this.alive(holder.pid) : this.young(file)) break;
				if (!this.takeBack(file, holder?.token)) break;
			}
		}
		return undefined;
	}

	/**
	 * Takes back a slot whose process is gone. It is moved aside first and checked to be the one that was read, so a
	 * slot another process took meanwhile is put back, never removed.
	 */
	private takeBack(file: string, token: string | undefined): boolean {
		const aside = `${file}.${randomBytes(4).toString("hex")}.gone`;
		try {
			renameSync(file, aside);
		} catch {
			return false;
		}
		const moved = this.read(aside);
		if (token !== undefined && moved?.token !== token) {
			try {
				linkSync(aside, file);
			} catch {
				// Someone took the slot meanwhile: theirs stands.
			}
			unlinkQuietly(aside);
			return false;
		}
		unlinkQuietly(aside);
		return true;
	}

	private releaser(file: string, token: string): () => void {
		let given = false;
		return () => {
			if (given) return;
			given = true;
			if (this.read(file)?.token === token) unlinkQuietly(file);
			for (const wake of [...(wakers.get(this.options.dir) ?? [])]) wake();
		};
	}

	/** Until a slot is given back in this process, the poll comes round, or the signal stops the wait. */
	private pause(signal: AbortSignal | undefined): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const set = wakers.get(this.options.dir) ?? new Set<() => void>();
			wakers.set(this.options.dir, set);
			const finish = () => {
				clearTimeout(timer);
				set.delete(finish);
				signal?.removeEventListener("abort", onAbort);
				resolve();
			};
			const onAbort = () => {
				clearTimeout(timer);
				set.delete(finish);
				reject(signal?.reason ?? new Error("aborted"));
			};
			const timer = setTimeout(finish, this.options.pollMs ?? DEFAULT_POLL_MS);
			timer.unref?.();
			set.add(finish);
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Whether a file was written within the last few seconds; a file that is gone counts as young (look again). */
	private young(file: string): boolean {
		try {
			return statSync(file).mtimeMs > Date.now() - UNREADABLE_GRACE_MS;
		} catch {
			return true;
		}
	}

	private file(index: number): string {
		return join(this.options.dir, `slot-${index}.json`);
	}

	private read(file: string): SlotFile | undefined {
		try {
			const value = JSON.parse(readFileSync(file, "utf8")) as Partial<SlotFile>;
			return typeof value.pid === "number" && typeof value.token === "string"
				? { pid: value.pid, token: value.token, what: String(value.what ?? ""), at: Number(value.at ?? 0) }
				: undefined;
		} catch {
			return undefined;
		}
	}

	private alive(pid: number): boolean {
		return (this.options.alive ?? processAlive)(pid);
	}
}

function processAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function unlinkQuietly(file: string): void {
	try {
		unlinkSync(file);
	} catch {
		// Already gone.
	}
}

/** Waits for `promise`, or rejects when `signal` stops the wait first. */
function untilOrAborted(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (!signal) return promise;
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal.reason ?? new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** `12 s`, `3 min`. */
function secondsText(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}
