/**
 * EACH ARM'S OWN PORTS (D-98, amended 30 Oct 2026, the redesign's E8). Two arms that start a dev server must not take
 * the same port, in one task, in two tasks at once, or in two repositories' queue runs on this machine. So each arm
 * working here takes a block of ten ports for as long as it works (the repair try's copy takes one too): `PORT` in its
 * environment is the first, and `RELAY_ARM_PORTS` says the block (`4101-4110`). The design's first sandbox listens on
 * 4101; blocks follow every ten ports up to 4991-5000.
 *
 * A block is held by a file, `block-<n>.json`, made with an exclusive create in a folder every Relay process here
 * shares (`<agentDir>/meta/ports`), holding the pid that took it; giving it back removes it, and a block whose process
 * is gone is taken back by the next one that looks, as the slot pools do (`utils/slot-pool.ts`). Without a folder the
 * blocks are this process's own. A block whose first port something else already listens on is passed over. When
 * every block is taken, the arm works without a port of its own, and the run's log says so.
 */

import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** The blocks' folder under Relay's agent folder. */
export const ARM_PORTS_DIR = join("meta", "ports");

/** The design's first port: "sandbox a · port 4101". */
export const ARM_PORT_BASE = 4101;
/** The ports in one arm's block. */
export const ARM_PORT_BLOCK = 10;
/** How many blocks there are: 4101 to 5000. */
export const ARM_PORT_BLOCKS = 90;

/** One arm's block of ports, held until it is given back. */
export interface ArmPorts {
	/** Its own port, in `PORT`. */
	port: number;
	/** The last port of its block. */
	last: number;
	/** Gives the block back. Safe to call twice. */
	release(): void;
}

/** Hands each arm a block of ports of its own. */
export interface ArmPortPool {
	/** A free block for `what` ("t0001's arm a2"), or undefined when none is free. */
	take(what: string): Promise<ArmPorts | undefined>;
}

export interface ArmPortBlocksOptions {
	/** The folder every Relay process here shares. Without it, the blocks are this process's own. */
	dir?: string;
	base?: number;
	block?: number;
	blocks?: number;
	/** Whether nothing listens on a port now. Tests replace it. */
	isFree?: (port: number) => Promise<boolean>;
	/** Whether a process still runs. Tests replace it. */
	alive?: (pid: number) => boolean;
}

interface BlockFile {
	pid: number;
	what: string;
	at: number;
}

/** The blocks this process holds, by folder (or "" for none), so two pools of one folder never hand out the same. */
const held = new Map<string, Set<number>>();

export class ArmPortBlocks implements ArmPortPool {
	private readonly base: number;
	private readonly block: number;
	private readonly blocks: number;

	constructor(private readonly options: ArmPortBlocksOptions = {}) {
		this.base = options.base ?? ARM_PORT_BASE;
		this.block = Math.max(1, options.block ?? ARM_PORT_BLOCK);
		this.blocks = Math.max(1, options.blocks ?? ARM_PORT_BLOCKS);
	}

	async take(what: string): Promise<ArmPorts | undefined> {
		const mine = this.held();
		for (let index = 0; index < this.blocks; index++) {
			if (mine.has(index)) continue;
			mine.add(index);
			if (!this.claim(index, what)) {
				mine.delete(index);
				continue;
			}
			const port = this.base + index * this.block;
			if (!(await (this.options.isFree ?? portIsFree)(port))) {
				this.giveBack(index);
				continue;
			}
			let released = false;
			return {
				port,
				last: port + this.block - 1,
				release: () => {
					if (released) return;
					released = true;
					this.giveBack(index);
				},
			};
		}
		return undefined;
	}

	private held(): Set<number> {
		const key = this.options.dir ?? "";
		let set = held.get(key);
		if (!set) {
			set = new Set();
			held.set(key, set);
		}
		return set;
	}

	/** Takes the block's file, or takes it back from a process that is gone. False when another holds it. */
	private claim(index: number, what: string): boolean {
		const dir = this.options.dir;
		if (!dir) return true;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = this.file(index);
		const body: BlockFile = { pid: process.pid, what, at: Date.now() };
		for (let tries = 0; tries < 2; tries++) {
			// Written beside it first, then linked in place: the link fails when the block is taken, and a reader never
			// sees a half-written file.
			const draft = `${file}.${process.pid}.${index}.tmp`;
			try {
				writeFileSync(draft, JSON.stringify(body), { mode: 0o600 });
				linkSync(draft, file);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
			} finally {
				try {
					unlinkSync(draft);
				} catch {
					// Already gone.
				}
			}
			const holder = readBlock(file);
			if (holder && (this.options.alive ?? processAlive)(holder.pid)) return false;
			try {
				unlinkSync(file);
			} catch {
				// Another took it back first.
			}
		}
		return false;
	}

	private giveBack(index: number): void {
		this.held().delete(index);
		if (!this.options.dir) return;
		const file = this.file(index);
		const holder = readBlock(file);
		if (holder?.pid !== process.pid) return;
		try {
			unlinkSync(file);
		} catch {
			// Already gone.
		}
	}

	private file(index: number): string {
		return join(this.options.dir ?? "", `block-${index}.json`);
	}
}

function readBlock(file: string): BlockFile | undefined {
	try {
		const value = JSON.parse(readFileSync(file, "utf8")) as Partial<BlockFile>;
		return typeof value.pid === "number"
			? { pid: value.pid, what: String(value.what ?? ""), at: value.at ?? 0 }
			: undefined;
	} catch {
		return undefined;
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Whether nothing listens on the port on this machine's loopback. */
export function portIsFree(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.unref();
		server.once("error", () => resolve(false));
		server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
			server.close(() => resolve(true));
		});
	});
}

/** The blocks of this process alone, for an arm runner given no pool: arms of one run never share a port. */
export const processPortBlocks: ArmPortPool = new ArmPortBlocks();
