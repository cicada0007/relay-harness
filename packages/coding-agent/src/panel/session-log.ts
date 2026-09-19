/**
 * A queue task's session, read for its timeline (DASH-11): the session file an attempt names, a page of lines at a
 * time, followed as the attempt writes it.
 *
 * WHICH FILE. Only a path the run's own log names for the attempt (`attempt.started`, `attempt.session`), or, for a log
 * older than that link, the task's latest session in its queue file. The page never sends a path: it names the run,
 * the task, the attempt and which of its files. And a path is opened only when it resolves inside the queue's own
 * sessions folder, or the configured sessions folder, as a plain file: never through a link, never with `..`, never
 * another queue's session (`containedSessionFile`).
 *
 * HOW IT IS READ. Through DASH-09's reader (`readSessionRecords`), from the byte the last read stopped at, as run logs
 * are (`run-log.ts`): a session that grew is read only for what it gained, and one that is not the file it was
 * (truncated, replaced, rewritten) is read again from the start under a new generation, so a page following it starts
 * over. Each entry becomes its lines (`session-records.ts`), with texts cut to a page's size and records over 1 MB
 * named by their size; the lines are paged by `eventsPage`, the run timeline's own paging, so the page's timeline
 * store and view take them as they are. Show more reads one record again, whole, from the byte it starts at.
 *
 * The panel holds the lines of the few sessions opened last, and no more than about 32 MB of their text, and opens every
 * file for reading only.
 * Nothing here leaves the machine (D-57).
 */

import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import type { PanelEvent, PanelSessionEvents, PanelSessionRecord, PanelSessionText } from "./api-types.js";
import { HttpError } from "./http.js";
import { type EventsQuery, eventsPage } from "./run-events.js";
import { type RecordLimits, type SessionReading, sessionRecords } from "./session-records.js";
import { sessionTurn } from "./session-timeline.js";
import { readAt, readSessionRecords, SESSION_LARGE_RECORD_BYTES } from "./sessions-view.js";

/** Characters of a text a line keeps; Show more reads the rest. */
export const SESSION_TEXT_CHARS = 2_000;
/** What Show more hands back of one text at most. */
export const SESSION_MORE_CHARS = 256 * 1024;
/** A record bigger than this is too big for Show more to parse. */
export const SESSION_MORE_RECORD_BYTES = 16 * 1024 * 1024;
/** How many sessions' lines the panel holds at once, at most. */
const HELD_SESSIONS = 8;
/**
 * And about how much text, in characters: a line keeps at most 2,000 of its text and 160 of its summary, so a session
 * of 10,000 lines holds about 20 MB at worst. The one opened last is always held, whatever its size.
 */
const HELD_CHARS = 16 * 1024 * 1024;
/** What a line costs beside its text: its fields and the objects holding them. */
const LINE_CHARS = 200;
const HEAD_BYTES = 64;
const NEWLINE = 0x0a;
const PAGE_LIMITS: RecordLimits = { text: SESSION_TEXT_CHARS, large: SESSION_LARGE_RECORD_BYTES };
const MORE_LIMITS: RecordLimits = { text: SESSION_MORE_CHARS, large: SESSION_MORE_RECORD_BYTES };

// WHICH FILE

/** Why a session file cannot be opened: refused (403: outside the folders, a link) or not there (404). */
export class SessionRefused extends HttpError {}

/**
 * The real path of a session file the panel may open: absolute, with no `..`, a `.jsonl` plain file that is not a
 * link, whose real path is inside one of `folders`. Anything else is refused.
 */
export async function containedSessionFile(file: string, folders: readonly string[]): Promise<string> {
	if (
		!file ||
		file.length > 4096 ||
		file.includes("\0") ||
		!isAbsolute(file) ||
		file.split(/[\\/]/u).includes("..") ||
		!file.endsWith(".jsonl")
	) {
		throw new SessionRefused(403, "That is not a session file in this queue's sessions folder.");
	}
	const info = await lstat(file).catch(() => undefined);
	if (!info) throw new SessionRefused(404, "The session file is no longer on this machine.");
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new SessionRefused(403, "That session file is a link or not a plain file, so the panel does not open it.");
	}
	const real = await realpath(file).catch(() => undefined);
	if (!real) throw new SessionRefused(404, "The session file is no longer on this machine.");
	for (const folder of folders) {
		const root = await realpath(folder).catch(() => undefined);
		if (root && inside(root, real)) return real;
	}
	throw new SessionRefused(
		403,
		"That session file is outside this queue's sessions folder, so the panel does not open it.",
	);
}

/** Whether `file` is below `root`, both real paths. DASH-12's artifacts and subagents are held to it too. */
export function inside(root: string, file: string): boolean {
	const path = relative(root, file);
	return path !== "" && !path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path);
}

/**
 * Opens a contained file for reading, refusing a link put in its place since it was checked: the handle must be the
 * very file checked. `real` is the real path a containment check gave, so it must still resolve to itself once the file
 * is open: a folder on its way swapped for a link since (which O_NOFOLLOW, on the last name only, would not see) is
 * refused too. `what` names it in a refusal; DASH-12 opens a run's artifacts and subagents' sessions the same way.
 */
export async function openContained(real: string, what = "session file"): Promise<FileHandle> {
	const before = await lstat(real).catch(() => undefined);
	let handle: FileHandle;
	try {
		handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch {
		throw new SessionRefused(404, `The ${what} is no longer on this machine.`);
	}
	const info = await handle.stat();
	const still = await realpath(real).catch(() => undefined);
	if (!before || !info.isFile() || info.dev !== before.dev || info.ino !== before.ino || still !== real) {
		await handle.close();
		throw new SessionRefused(403, `The ${what} changed while it was being opened. Open it again.`);
	}
	return handle;
}

// HOW IT IS READ

/** A session file's lines as the panel last read them. */
export interface SessionLog {
	/** Every line, in file order. A read that finds more makes a new array; one handed out never changes. */
	readonly events: readonly PanelEvent[];
	/** Goes up whenever the file is read again from the start. */
	readonly generation: number;
	/** Where the next read starts: just past the last newline read. */
	readonly bytes: number;
	/** Where each attempt starts in the file. */
	readonly starts: ReadonlyArray<{ attempt: number; index: number }>;
	/** About how many characters its lines hold, for how many sessions the panel keeps. */
	readonly weight: number;
}

interface Cursor {
	identity: string;
	size: number;
	mtimeMs: number;
	head: Buffer;
	reading: SessionReading;
	log: SessionLog;
}

/** The session files the panel has read, the last few opened, and where each read stopped. */
export class SessionLogTail {
	private readonly cursors = new Map<string, Cursor>();
	/** Every read from the start takes a new one, so a page never mistakes a file read again for the one it had. */
	private generations = 0;
	/** The read of each file on its way: a poll and a page asking at once read it once, in turn, never side by side. */
	private readonly reading = new Map<string, Promise<SessionLog>>();

	/** The lines of a contained file (`containedSessionFile`) as it stands now. */
	read(real: string): Promise<SessionLog> {
		const before = this.reading.get(real)?.catch(() => undefined) ?? Promise.resolve(undefined);
		const current = before.then(() => this.readNow(real));
		this.reading.set(real, current);
		const done = () => {
			if (this.reading.get(real) === current) this.reading.delete(real);
		};
		current.then(done, done);
		return current;
	}

	private async readNow(real: string): Promise<SessionLog> {
		const cursor = this.cursors.get(real);
		const info = await stat(real).catch(() => undefined);
		if (!info) {
			this.cursors.delete(real);
			throw new SessionRefused(404, "The session file is no longer on this machine.");
		}
		let next = cursor;
		if (!cursor || !unchanged(cursor, info)) {
			const handle = await openContained(real);
			try {
				next = await this.advance(handle, cursor);
			} finally {
				await handle.close();
			}
		}
		if (!next) throw new SessionRefused(404, "The session file is no longer on this machine.");
		// The one opened last is held longest, and the ones opened longest ago are let go of first.
		this.cursors.delete(real);
		this.cursors.set(real, next);
		let weight = 0;
		for (const held of this.cursors.values()) weight += held.log.weight;
		for (const [file, held] of this.cursors) {
			if (file === real || (this.cursors.size <= HELD_SESSIONS && weight <= HELD_CHARS)) break;
			this.cursors.delete(file);
			weight -= held.log.weight;
		}
		return next.log;
	}

	/** How many sessions it holds; for tests. */
	get size(): number {
		return this.cursors.size;
	}

	private async advance(handle: FileHandle, cursor: Cursor | undefined): Promise<Cursor> {
		const info = await handle.stat();
		const identity = identityOf(info);
		// Grown, and still the file read before: only what it gained is read. The same size with a new time is a file
		// rewritten in place, and is read again, as a run log is.
		if (cursor && cursor.identity === identity && info.size > cursor.size) {
			const head = await readAt(handle, 0, Math.min(HEAD_BYTES, info.size));
			const joined = cursor.log.bytes === 0 || (await readAt(handle, cursor.log.bytes - 1, 1))[0] === NEWLINE;
			if (head.subarray(0, cursor.head.length).equals(cursor.head) && joined) {
				return read(handle, info, identity, cursor.log.bytes, cursor.head, { ...cursor.reading }, cursor.log);
			}
		}
		const head = await readAt(handle, 0, Math.min(HEAD_BYTES, info.size));
		return read(
			handle,
			info,
			identity,
			0,
			head,
			{ turn: 0 },
			{
				events: [],
				generation: ++this.generations,
				bytes: 0,
				starts: [],
				weight: 0,
			},
		);
	}
}

/** Reads the lines from `from` to the end of what the file held when stat'ed, onto `log`. */
async function read(
	handle: FileHandle,
	info: Stats,
	identity: string,
	from: number,
	head: Buffer,
	reading: SessionReading,
	log: SessionLog,
): Promise<Cursor> {
	const added: PanelEvent[] = [];
	const starts = [...log.starts];
	let weight = log.weight;
	const { next } = await readSessionRecords(handle, from, info.size, (line, bytes, start) => {
		for (const record of sessionRecords(line, bytes, start, reading, PAGE_LIMITS)) {
			const attempt = attemptStarted(record);
			if (attempt !== undefined && !starts.some((known) => known.attempt === attempt)) {
				starts.push({ attempt, index: log.events.length + added.length });
			}
			weight += LINE_CHARS + lengthOf(record.text) + lengthOf(record.args);
			added.push(record);
		}
		return true;
	});
	return {
		identity,
		// What was read, which is where a grown file is read on from; the size seen, so a file that did not change is
		// not read again.
		size: info.size,
		mtimeMs: info.mtimeMs,
		head: Buffer.from(head),
		reading,
		log:
			added.length === 0 && next === log.bytes
				? log
				: { events: log.events.concat(added), generation: log.generation, bytes: next, starts, weight },
	};
}

function lengthOf(value: unknown): number {
	return typeof value === "string" ? value.length : 0;
}

/** The attempt a line says started, when it is the queue's `attempt.started`. */
function attemptStarted(record: PanelSessionRecord): number | undefined {
	const queue = record.queue as { type?: unknown; attempt?: unknown } | undefined;
	return queue?.type === "attempt.started" && typeof queue.attempt === "number" ? queue.attempt : undefined;
}

function unchanged(cursor: Cursor, info: Stats): boolean {
	return cursor.identity === identityOf(info) && cursor.size === info.size && cursor.mtimeMs === info.mtimeMs;
}

function identityOf(info: Stats): string {
	return `${info.dev}:${info.ino}:${info.birthtimeMs}`;
}

// PAGES

/**
 * One page of a session's lines, by the run timeline's rules (`eventsPage`), with where each attempt starts. `turn`
 * finds that turn of `attempt`, or of the latest attempt that reached it when the file does not say.
 */
export function sessionEventsPage(
	log: SessionLog,
	query: EventsQuery,
	attempt: number | undefined,
): Omit<PanelSessionEvents, "live"> {
	const { turn, ...rest } = query;
	const page = eventsPage(log, rest);
	const turnIndex = turn === undefined ? undefined : sessionTurn(log.events, turn, attempt);
	return {
		...page,
		...(turnIndex === undefined ? {} : { turnIndex }),
		bytes: log.bytes,
		starts: [...log.starts],
	};
}

/**
 * The whole text of one line of a record, for Show more: the record at byte `at`, read again up to its newline and
 * parsed, with its text cut at 256 KB. `part` is which line of the record (a reply's tool calls are 1 on).
 */
export async function sessionRecordText(real: string, at: number, part: number): Promise<PanelSessionText> {
	const handle = await openContained(real);
	try {
		const { size } = await handle.stat();
		if (!Number.isSafeInteger(at) || at < 0 || at >= size) throw new HttpError(400, "at is where a record starts.");
		if (at > 0 && (await readAt(handle, at - 1, 1))[0] !== NEWLINE) {
			throw new HttpError(409, "The session file changed since this page read it. Open it again.");
		}
		let line: Buffer | undefined;
		let bytes = 0;
		await readSessionRecords(handle, at, Math.min(size, at + SESSION_MORE_RECORD_BYTES + 1), (record, length) => {
			line = record;
			bytes = length;
			return false;
		});
		if (!line) {
			throw new HttpError(413, "That record is over 16 MB, too big to open here. It is in the session file.");
		}
		// The whole record, when DASH-09's reader kept only the start of one over a page's size.
		const whole = bytes > line.length ? await readAt(handle, at, bytes) : line;
		const record = sessionRecords(whole, bytes, at, { turn: 0 }, MORE_LIMITS).find(
			(candidate) => (candidate.part ?? 0) === part,
		);
		if (!record) throw new HttpError(404, "That record has no such line.");
		return textOf(record);
	} finally {
		await handle.close();
	}
}

function textOf(record: PanelSessionRecord): PanelSessionText {
	const text = typeof record.text === "string" ? record.text : "";
	return {
		text,
		bytes: typeof record.bytes === "number" ? record.bytes : Buffer.byteLength(text, "utf8"),
		cut: record.cut === true || record.large === true,
	};
}

/** A session file's name for the page: never its folder. */
export function sessionFileName(file: string): string {
	return basename(file);
}
