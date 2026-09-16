/**
 * The control channel: commands a person sends to a live run, one JSON line each in `<queueDir>/control.jsonl`.
 *
 * The file is append-only, so a sender never waits on the run and never races another sender. The run reads what was
 * appended since it last looked, at the end of each turn, and applies the commands meant for its tasks. A command sent
 * while no run is working the queue is read by nobody; the run that starts next reads only what is sent after it starts.
 */

import { randomBytes } from "node:crypto";
import { appendFile, type FileHandle, mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";

export const CONTROL_FILE = "control.jsonl";

export type ControlAction =
	| { action: "message"; taskId: string; text: string }
	| { action: "budget"; taskId: string; turns?: number; usd?: number }
	| { action: "cancel"; taskId: string; note?: string };

export type ControlCommand = ControlAction & { id: string; at: number };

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

/** Reads new commands as a run goes: each command sent at or after `since` is returned once. */
export class ControlFollower {
	private readonly file: string;
	/** Where the next read starts: just past the last whole line read, so a line still being written is read again. */
	private offset = 0;
	private reading: Promise<ControlCommand[]> = Promise.resolve([]);

	constructor(
		queueDir: string,
		private readonly since: number,
	) {
		this.file = join(queueDir, CONTROL_FILE);
	}

	/** Commands appended since the last call. Calls made at the same time are read one after another. */
	next(): Promise<ControlCommand[]> {
		this.reading = this.reading.then(
			() => this.read(),
			() => this.read(),
		);
		return this.reading;
	}

	private async read(): Promise<ControlCommand[]> {
		let handle: FileHandle;
		try {
			handle = await open(this.file, "r");
		} catch (error) {
			if (isMissing(error)) {
				return [];
			}
			throw error;
		}
		try {
			const { size } = await handle.stat();
			if (size < this.offset) {
				// The file was replaced: read it from the start, and let `since` keep old commands out.
				this.offset = 0;
			}
			if (size === this.offset) {
				return [];
			}
			const buffer = Buffer.alloc(size - this.offset);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset);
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
			await handle.close();
		}
	}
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
		(command.action !== "message" && command.action !== "budget" && command.action !== "cancel")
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
