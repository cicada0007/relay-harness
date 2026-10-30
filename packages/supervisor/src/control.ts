/**
 * The control channel: commands a person sends to a live run, one JSON line each in `<queueDir>/control.jsonl`.
 *
 * The file is append-only, so a sender never waits on the run and never races another sender. The run reads what was
 * appended since it last looked, at the start of each session and at the end of each turn, and applies the commands
 * meant for its tasks. A command sent while no run is working the queue is read by nobody; the run that starts next
 * reads only what is sent after it starts.
 */

import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type QueueStore, runningSupervisor } from "./store.js";
import type { QueuePause } from "./types.js";

export const CONTROL_FILE = "control.jsonl";

export type ControlAction =
	| { action: "message"; taskId: string; text: string }
	| { action: "budget"; taskId: string; turns?: number; usd?: number }
	| { action: "cancel"; taskId: string; note?: string }
	| { action: "pause"; taskId: string; reason?: string }
	| { action: "resume"; taskId: string }
	/**
	 * Added 30 Oct 2026 (T10): stop one agent of a task, by the name rows show ("claude"): it is interrupted like esc,
	 * its current tool call finishes, its work is kept on its own branch, and the other agents keep running.
	 */
	| { action: "stop-arm"; taskId: string; arm: string };

export type ControlCommand = ControlAction & { id: string; at: number };

const ACTIONS: ReadonlySet<string> = new Set<ControlAction["action"]>([
	"message",
	"budget",
	"cancel",
	"pause",
	"resume",
	"stop-arm",
]);

/** Appends one command for a live run to `<queueDir>/control.jsonl`. */
export async function sendControl(queueDir: string, action: ControlAction, now = Date.now()): Promise<ControlCommand> {
	const command: ControlCommand = { ...checkAction(action), id: newControlId(now), at: now };
	await mkdir(queueDir, { recursive: true });
	await appendFile(join(queueDir, CONTROL_FILE), `${JSON.stringify(command)}\n`);
	return command;
}

/** Every command sent to the queue, oldest first, skipping lines that do not parse. */
export async function readControl(queueDir: string): Promise<ControlCommand[]> {
	const text = await readFile(join(queueDir, CONTROL_FILE), "utf8").catch((error: unknown) => {
		if (isMissing(error)) {
			return "";
		}
		throw error;
	});
	return text.split("\n").flatMap(parseCommand);
}

/**
 * Reads new commands as a run goes: each command sent at or after `since` is returned once.
 *
 * A read is synchronous, so the run can read at the very moment a turn ends and act on what it finds before another turn
 * starts (DASH-10): a pause sent during a turn stops the session at the end of that turn, not the one after. The file is
 * one short line per command a person sent, so a read costs next to nothing.
 */
export class ControlFollower {
	private readonly file: string;
	/** Where the next read starts: just past the last whole line read, so a line still being written is read again. */
	private offset = 0;

	constructor(
		queueDir: string,
		private readonly since: number,
	) {
		this.file = join(queueDir, CONTROL_FILE);
	}

	/** Commands appended since the last read. */
	take(): ControlCommand[] {
		let handle: number;
		try {
			handle = openSync(this.file, "r");
		} catch (error) {
			if (isMissing(error)) {
				return [];
			}
			throw error;
		}
		try {
			const { size } = fstatSync(handle);
			if (size < this.offset) {
				// The file was replaced: read it from the start, and let `since` keep old commands out.
				this.offset = 0;
			}
			if (size === this.offset) {
				return [];
			}
			const buffer = Buffer.alloc(size - this.offset);
			const bytesRead = readSync(handle, buffer, 0, buffer.length, this.offset);
			const chunk = buffer.subarray(0, bytesRead);
			// Only whole lines are taken, so a line cut mid-character is decoded once it is complete.
			const end = chunk.lastIndexOf(0x0a);
			if (end < 0) {
				return [];
			}
			this.offset += end + 1;
			return chunk
				.subarray(0, end)
				.toString("utf8")
				.split("\n")
				.flatMap(parseCommand)
				.filter((command) => command.at >= this.since);
		} finally {
			closeSync(handle);
		}
	}

	/** The same as `take`, for a caller that awaits. */
	async next(): Promise<ControlCommand[]> {
		return this.take();
	}
}

/**
 * ── TWO WAYS TO PAUSE A QUEUE: DRAIN, AND PAUSE NOW (DASH-10, D-64) ──
 *
 * - Drain is the queue's own pause, `QueueStore.pause`: its run claims no new task, and the attempts it is working
 *   go on to their end and are verified. `relay queue pause`, the panel's queue Drain, Fleet's Drain, Pause all, the
 *   provider sign-out brake and a remote `queue.pause` or `fleet.pause-all` drain. relayevals.com's copy says the
 *   running attempt finishes, and it does.
 * - Pause now is `pauseQueueNow`: a drain, and a `pause` on the control channel to each attempt a live run is
 *   working. The attempt stops at the end of its turn, never inside one; its session and checkpoint are kept, and the
 *   task goes back to the queue without spending the attempt. The run then finds the queue paused and stops, and the
 *   next run resumes the session where it stopped (D-40). The run page's Pause and `relay queue pause --now` pause now.
 *
 * Pause now pauses the queue as well because the requeued task would otherwise be claimed again at once by the run it
 * just stopped in. Returns the commands sent: one per attempt, none when no run is working the queue.
 */
export async function pauseQueueNow(
	store: QueueStore,
	reason?: string,
	now = Date.now(),
): Promise<{ paused: QueuePause; commands: ControlCommand[] }> {
	const paused = await store.pause(reason, now);
	const commands: ControlCommand[] = [];
	for (const taskId of await liveAttempts(store)) {
		commands.push(
			await sendControl(
				store.dir,
				{ action: "pause", taskId, ...(paused.reason ? { reason: paused.reason } : {}) },
				now,
			),
		);
	}
	return { paused, commands };
}

/**
 * Lifts the queue's pause, whichever way it was paused, and sends `resume` only to an attempt that was sent a pause and
 * has not reached the end of its turn yet (`pausingAttempts`), so it goes on instead of stopping. After a drain nothing
 * is sent: its attempts were never asked to stop. An attempt that has already stopped is back in the queue, and a run
 * takes it again. Refuses a quarantined queue, as `QueueStore.resume` does.
 */
export async function resumeQueueWork(
	store: QueueStore,
	now = Date.now(),
): Promise<{ resumed: boolean; commands: ControlCommand[] }> {
	const resumed = await store.resume();
	const commands: ControlCommand[] = [];
	for (const taskId of (await pausingAttempts(store)).keys()) {
		commands.push(await sendControl(store.dir, { action: "resume", taskId }, now));
	}
	return { resumed, commands };
}

/**
 * The tasks whose latest pause or resume is a pause, with that command: asked to pause and not told to go on since.
 * Whether a run applied it is in that run's log (`control.applied`), not here.
 */
export function pausesAsked(commands: readonly ControlCommand[]): Map<string, ControlCommand> {
	const asked = new Map<string, ControlCommand>();
	for (const command of commands) {
		if (command.action === "pause") {
			asked.set(command.taskId, command);
		} else if (command.action === "resume") {
			asked.delete(command.taskId);
		}
	}
	return asked;
}

/**
 * The attempts a live run is working that were sent a pause since they started, and no resume after it, each with its
 * pause: each stops at the end of its current turn. None when no run is working the queue, and none after a drain, which
 * sends nothing. A pause sent before the attempt was claimed stopped an earlier session, which this one resumes, so it
 * is not counted.
 */
export async function pausingAttempts(store: QueueStore): Promise<Map<string, ControlCommand>> {
	const pausing = new Map<string, ControlCommand>();
	if (!(await runningSupervisor(store.dir))) {
		return pausing;
	}
	const running = (await store.read()).tasks.filter((task) => task.status === "running");
	if (running.length === 0) {
		return pausing;
	}
	const asked = pausesAsked(await readControl(store.dir));
	for (const task of running) {
		const pause = asked.get(task.id);
		if (pause && pause.at >= (task.startedAt ?? 0)) {
			pausing.set(task.id, pause);
		}
	}
	return pausing;
}

/** The tasks a live run is working in this queue; none when no run is. */
async function liveAttempts(store: QueueStore): Promise<string[]> {
	if (!(await runningSupervisor(store.dir))) {
		return [];
	}
	return (await store.read()).tasks.filter((task) => task.status === "running").map((task) => task.id);
}

function checkAction(action: ControlAction): ControlAction {
	const taskId = action.taskId?.trim();
	if (!taskId) {
		throw new Error("A control command names the task it is for.");
	}
	switch (action.action) {
		case "message": {
			const text = action.text?.trim();
			if (!text) {
				throw new Error("A message to a running task needs some text.");
			}
			return { action: "message", taskId, text };
		}
		case "budget": {
			const { turns, usd } = action;
			if (turns !== undefined && !(Number.isInteger(turns) && turns >= 1)) {
				throw new Error("The turn budget must be a positive whole number.");
			}
			if (usd !== undefined && !(Number.isFinite(usd) && usd > 0)) {
				throw new Error("The spend budget must be a positive number of US dollars.");
			}
			if (turns === undefined && usd === undefined) {
				throw new Error("Give a turn budget, a spend budget, or both.");
			}
			return {
				action: "budget",
				taskId,
				...(turns === undefined ? {} : { turns }),
				...(usd === undefined ? {} : { usd }),
			};
		}
		case "cancel": {
			const note = action.note?.trim();
			return { action: "cancel", taskId, ...(note ? { note } : {}) };
		}
		case "pause": {
			const reason = action.reason?.trim();
			return { action: "pause", taskId, ...(reason ? { reason } : {}) };
		}
		case "resume":
			return { action: "resume", taskId };
		case "stop-arm": {
			const arm = action.arm?.trim();
			if (!arm) throw new Error("Stopping one agent names the agent.");
			return { action: "stop-arm", taskId, arm };
		}
		default:
			throw new Error(`Unknown control action: ${String((action as { action?: unknown }).action)}`);
	}
}

/** `c-<base36 time>-<random>`: sortable by when it was sent, and unique enough for one queue. */
function newControlId(now: number): string {
	return `c-${now.toString(36)}-${randomBytes(3).toString("hex")}`;
}

function parseCommand(line: string): ControlCommand[] {
	if (!line.trim()) {
		return [];
	}
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return [];
	}
	if (!value || typeof value !== "object") {
		return [];
	}
	const command = value as Record<string, unknown>;
	if (
		typeof command.id !== "string" ||
		typeof command.at !== "number" ||
		typeof command.taskId !== "string" ||
		typeof command.action !== "string" ||
		!ACTIONS.has(command.action)
	) {
		return [];
	}
	if (command.action === "message" && typeof command.text !== "string") {
		return [];
	}
	return [value as ControlCommand];
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
