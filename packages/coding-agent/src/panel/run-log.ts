/**
 * A run log, read from where the last read stopped (DASH-03, D-64).
 *
 * The engine only ever appends to `runs/<id>/events.jsonl`, one JSON line per event. So a read starts at the byte after
 * the last newline it saw and parses only the lines that arrived since. A last line still being written, with no
 * newline yet, stays in the file until its newline arrives; nothing is shown half-parsed.
 *
 * A log that is not the file it was is read again from the start, and its generation goes up so a page following it
 * starts over:
 * - it shrank (truncated);
 * - it has another inode or birth time (rotated, or deleted and written again);
 * - its size is the same but its modification time is not (rewritten in place);
 * - its first bytes, or the newline just before where the last read stopped, are not what they were (rewritten in
 *   place and grown).
 *
 * A run's summary is folded from the same new records, so a list of runs never re-reads or re-sums a log that did not
 * change. The fold adds in file order, as a whole-log sum does, so the two agree to the last bit. Its turns and the
 * budgets that bound come from the same records (DASH-04): each attempt's `attempt.progress` while it works, then
 * its `attempt.finished`. Its tokens by bucket come from each `attempt.finished`, as its spend does (DASH-07).
 */

import type { Stats } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { addTokens, NO_TOKENS, parseEventLog, tokenBucketsOf } from "@relay/supervisor";
import type { PanelBudget, PanelEvent, PanelRunSummary, PanelTokenBuckets } from "./api-types.js";

/** Enough of a log's first line to notice that the file was rewritten under the same name. */
const HEAD_BYTES = 64;
const NEWLINE = 0x0a;

/** What a run's summary is made from, kept up to date one record at a time. */
export interface RunTotals {
	readonly first?: PanelEvent;
	/** The latest record, for when a run that stopped without a last word was last heard from. */
	readonly last?: PanelEvent;
	/** The first `run.started`. */
	readonly started?: PanelEvent;
	/** The last `run.finished`. */
	readonly finished?: PanelEvent;
	/** Every task the log names, in the order it first appears. */
	readonly taskIds: readonly string[];
	/** What the records spent, summed in file order. */
	readonly costUsd: number;
	/** The worker models its attempts and routes named, in the order they first appear. */
	readonly models: readonly string[];
	/**
	 * Turns each attempt has used, by task and attempt: its latest `attempt.progress` while it works, then the turns its
	 * `attempt.finished` records, which for a resumed attempt count the turns before the resume too (D-42).
	 */
	readonly attemptTurns: Readonly<Record<string, number>>;
	/** How many attempts each budget stopped, as their `attempt.finished` says. */
	readonly bound: Readonly<Partial<Record<PanelBudget, number>>>;
	/** Tokens by bucket, summed in file order from the `attempt.finished` records that name them (DASH-07). */
	readonly tokens?: PanelTokenBuckets;
	/** `attempt.finished` records whose tokens are unknown (`finishedTokens`). */
	readonly tokensUnknown: number;
}

export const EMPTY_TOTALS: RunTotals = {
	taskIds: [],
	costUsd: 0,
	models: [],
	attemptTurns: {},
	bound: {},
	tokensUnknown: 0,
};

/** The budget an `attempt.finished` record says stopped the attempt, if it names one. */
export function boundBudget(event: PanelEvent): PanelBudget | undefined {
	return event.type === "attempt.finished" ? budgetOf(event.budget) : undefined;
}

/**
 * The tokens an `attempt.finished` record says its attempt used (DASH-07), by bucket. A record that names none is
 * "unknown" when the attempt used a model (it spent something or took a turn), as every record logged before attempts
 * carried tokens does; one that never reached a model used none. Undefined for any other record.
 */
export function finishedTokens(event: PanelEvent): PanelTokenBuckets | "unknown" | undefined {
	if (event.type !== "attempt.finished") return undefined;
	const tokens = tokenBucketsOf(event.tokens);
	if (tokens) return tokens;
	return (numberOf(event.costUsd) ?? 0) > 0 || (numberOf(event.turns) ?? 0) > 0 ? "unknown" : { ...NO_TOKENS };
}

/**
 * Summed buckets as a page may show them. When every counted attempt used none (it never reached a model) and some
 * attempt's tokens are unknown, the sum is unknown: an older log must not read as "0 tokens" because one of its
 * attempts failed before its first turn.
 */
export function knownTokens(buckets: PanelTokenBuckets | undefined, unknown: number): PanelTokenBuckets | undefined {
	if (!buckets) return undefined;
	const used = buckets.input + buckets.output + buckets.cacheRead + buckets.cacheWrite;
	return used === 0 && unknown > 0 ? undefined : buckets;
}

export interface RunLog {
	/** Every complete record, in file order. A read that finds more makes a new array; one handed out never changes. */
	readonly events: readonly PanelEvent[];
	readonly totals: RunTotals;
	/** Goes up each time the file is read again from the start, so a follower knows its indexes no longer hold. */
	readonly generation: number;
}

interface Cursor {
	/** Device, inode and birth time: which file this is. */
	identity: string;
	/** The file's size when it was read, and how much of it was read. */
	size: number;
	mtimeMs: number;
	/** Where the next line starts: just past the last newline read. */
	offset: number;
	head: Buffer;
	log: RunLog;
}

/** Each run log this process has read, and where it stopped. */
export class RunLogTail {
	private readonly cursors = new Map<string, Cursor>();
	/** The last generation of a log that went missing, so one written again under its name counts as new. */
	private readonly gone = new Map<string, number>();

	/** The log as the file stands now, or undefined when there is no file (or it cannot be read). */
	async read(file: string): Promise<RunLog | undefined> {
		const info = await stat(file).catch(() => undefined);
		const cursor = this.cursors.get(file);
		if (cursor && info && unchanged(cursor, info)) {
			return cursor.log;
		}
		const next = info
			? await advance(file, cursor, cursor ? cursor.log.generation + 1 : (this.gone.get(file) ?? -1) + 1).catch(
					() => undefined,
				)
			: undefined;
		if (!next) {
			if (cursor) this.gone.set(file, cursor.log.generation);
			this.cursors.delete(file);
			return undefined;
		}
		// Two reads of one log can overlap; the one that read further wins, so the log never goes back.
		const latest = this.cursors.get(file);
		if (latest && latest !== cursor && further(latest, next)) {
			return latest.log;
		}
		this.cursors.set(file, next);
		this.gone.delete(file);
		return next.log;
	}

	/**
	 * The log as the last read left it, without looking at the file again. Only for a caller that has just read it: a
	 * listing that already read every log a moment ago must not pay a second look at each (DASH-09 over 5,000 runs).
	 */
	held(file: string): RunLog | undefined {
		return this.cursors.get(file)?.log;
	}

	/** How many logs it holds. */
	get size(): number {
		return this.cursors.size;
	}

	/** Lets go of the logs under a folder that are no longer there: runs pruned while the panel was open. */
	forgetMissing(folder: string, present: ReadonlySet<string>): void {
		for (const file of this.cursors.keys()) {
			if (!file.startsWith(folder) || present.has(file)) continue;
			// Remembered as gone, as a read that finds no file does, so a log written again under its name counts as new.
			const cursor = this.cursors.get(file);
			if (cursor) this.gone.set(file, cursor.log.generation);
			this.cursors.delete(file);
		}
	}
}

function further(left: Cursor, right: Cursor): boolean {
	return (
		left.log.generation > right.log.generation ||
		(left.log.generation === right.log.generation && left.size > right.size)
	);
}

/** Adds records to a run's totals; the totals handed in are not changed. */
export function foldRun(totals: RunTotals, events: readonly PanelEvent[]): RunTotals {
	if (events.length === 0) return totals;
	let { first, last, started, finished, costUsd, taskIds, models, tokens, tokensUnknown } = totals;
	// Copied once per fold, on the first change, so totals already handed out never change.
	let attemptTurns: Record<string, number> | undefined;
	let bound: Partial<Record<PanelBudget, number>> | undefined;
	for (const event of events) {
		first ??= event;
		last = event;
		if (!started && event.type === "run.started") started = event;
		if (event.type === "run.finished") finished = event;
		if (event.taskId && !taskIds.includes(event.taskId)) taskIds = [...taskIds, event.taskId];
		costUsd += eventCost(event);
		if (
			(event.type === "attempt.started" || event.type === "route.assigned") &&
			typeof event.model === "string" &&
			!models.includes(event.model)
		) {
			models = [...models, event.model];
		}
		if (event.taskId && (event.type === "attempt.progress" || event.type === "attempt.finished")) {
			const turns = numberOf(event.type === "attempt.progress" ? event.turn : event.turns);
			if (turns !== undefined) {
				attemptTurns ??= { ...totals.attemptTurns };
				attemptTurns[`${event.taskId} ${numberOf(event.attempt) ?? ""}`] = turns;
			}
		}
		const budget = boundBudget(event);
		if (budget) {
			bound ??= { ...totals.bound };
			bound[budget] = (bound[budget] ?? 0) + 1;
		}
		const used = finishedTokens(event);
		if (used === "unknown") tokensUnknown++;
		else if (used) tokens = addTokens(tokens ?? NO_TOKENS, used);
	}
	return {
		...(first ? { first } : {}),
		...(last ? { last } : {}),
		...(started ? { started } : {}),
		...(finished ? { finished } : {}),
		taskIds,
		costUsd,
		models,
		attemptTurns: attemptTurns ?? totals.attemptTurns,
		bound: bound ?? totals.bound,
		...(tokens ? { tokens } : {}),
		tokensUnknown,
	};
}

/** A run's summary from its totals. */
export function summaryOf(queueKey: string, id: string, totals: RunTotals, report: boolean): PanelRunSummary {
	const { started, finished } = totals;
	const tiers =
		started && typeof started.tiers === "object" && started.tiers
			? (started.tiers as Record<string, unknown>)
			: undefined;
	const finishedCost = finished ? numberOf(finished.costUsd) : undefined;
	const tokens = knownTokens(totals.tokens, totals.tokensUnknown);
	return {
		queueKey,
		id,
		startedAt: Date.parse((started ?? totals.first)?.ts ?? "") || 0,
		...(finished ? { finishedAt: Date.parse(finished.ts) || 0 } : {}),
		...(totals.last && Number.isFinite(Date.parse(totals.last.ts))
			? { lastEventAt: Date.parse(totals.last.ts) }
			: {}),
		...(typeof started?.model === "string" ? { model: started.model } : {}),
		...(tiers
			? {
					tiers: {
						...(typeof tiers.decider === "string" ? { decider: tiers.decider } : {}),
						...(typeof tiers.strong === "string" ? { strong: tiers.strong } : {}),
						...(typeof tiers.fast === "string" ? { fast: tiers.fast } : {}),
					},
				}
			: {}),
		...(typeof finished?.stopReason === "string" ? { stopReason: finished.stopReason } : {}),
		...(finished && numberOf(finished.verified) !== undefined ? { verified: numberOf(finished.verified) } : {}),
		...(finished && numberOf(finished.parked) !== undefined ? { parked: numberOf(finished.parked) } : {}),
		...(finished && numberOf(finished.cancelled) !== undefined ? { cancelled: numberOf(finished.cancelled) } : {}),
		costUsd: finishedCost ?? totals.costUsd,
		turns: Object.values(totals.attemptTurns).reduce((sum, turns) => sum + turns, 0),
		...(Object.keys(totals.bound).length > 0 ? { bound: { ...totals.bound } } : {}),
		...(tokens ? { tokens: { ...tokens } } : {}),
		...(totals.tokensUnknown > 0 ? { tokensUnknown: totals.tokensUnknown } : {}),
		taskIds: [...totals.taskIds],
		...(typeof started?.sandboxChecks === "boolean" ? { sandboxChecks: started.sandboxChecks } : {}),
		report,
		...(Object.keys(totals.bound).length > 0 ? { bound: { ...totals.bound } } : {}),
	};
}

/** A run's summary from its whole log: what the memoised summary must always equal. */
export function summarizeRun(
	queueKey: string,
	id: string,
	events: readonly PanelEvent[],
	report: string | undefined,
): PanelRunSummary {
	return summaryOf(queueKey, id, foldRun(EMPTY_TOTALS, events), report !== undefined);
}

/** What one event spent on models, in US dollars. Worker spend is on `attempt.finished`; the Decider's on its own events. */
export function eventCost(event: PanelEvent): number {
	switch (event.type) {
		case "run.cost":
		case "attempt.finished":
		case "route.assigned":
		case "consult.direction":
		case "review.final":
		case "plan.created":
			return numberOf(event.costUsd) ?? 0;
		default:
			return 0;
	}
}

function budgetOf(value: unknown): PanelBudget | undefined {
	return value === "turns" || value === "spend" || value === "time" ? value : undefined;
}

function unchanged(cursor: Cursor, info: Stats): boolean {
	return cursor.identity === identityOf(info) && cursor.size === info.size && cursor.mtimeMs === info.mtimeMs;
}

function identityOf(info: Stats): string {
	return `${info.dev}:${info.ino}:${info.birthtimeMs}`;
}

/** The cursor after reading what changed; `generation` is the one a read from the start takes. */
async function advance(file: string, cursor: Cursor | undefined, generation: number): Promise<Cursor> {
	const handle = await open(file, "r");
	try {
		// The handle's own stat, so the size read and the file read are one file even if the name moved since.
		const info = await handle.stat();
		const identity = identityOf(info);
		if (cursor && cursor.identity === identity) {
			if (cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) return cursor;
			if (info.size > cursor.size) {
				const appended = await readAppended(handle, cursor, info);
				if (appended) return appended;
			}
		}
		return await readWhole(handle, info, identity, generation);
	} finally {
		await handle.close();
	}
}

/** Reads what was appended since the cursor, or undefined when the file is not the one the cursor read. */
async function readAppended(handle: FileHandle, cursor: Cursor, info: Stats): Promise<Cursor | undefined> {
	const head = await readAt(handle, 0, Math.min(HEAD_BYTES, info.size));
	if (!head.subarray(0, cursor.head.length).equals(cursor.head)) return undefined;
	// From the newline the last read stopped after, which must still be one.
	const start = cursor.offset > 0 ? cursor.offset - 1 : 0;
	const bytes = await readAt(handle, start, info.size - start);
	if (cursor.offset > 0 && bytes[0] !== NEWLINE) return undefined;
	const body = cursor.offset > 0 ? bytes.subarray(1) : bytes;
	const end = body.lastIndexOf(NEWLINE);
	const events = end < 0 ? [] : parseLines(body.subarray(0, end + 1));
	return {
		identity: cursor.identity,
		size: start + bytes.length,
		mtimeMs: info.mtimeMs,
		offset: end < 0 ? cursor.offset : cursor.offset + end + 1,
		head,
		log:
			events.length === 0
				? cursor.log
				: {
						events: cursor.log.events.concat(events),
						totals: foldRun(cursor.log.totals, events),
						generation: cursor.log.generation,
					},
	};
}

async function readWhole(handle: FileHandle, info: Stats, identity: string, generation: number): Promise<Cursor> {
	// Exactly the size just stat'ed, so the size and modification time kept describe the bytes read.
	const bytes = await readAt(handle, 0, info.size);
	const end = bytes.lastIndexOf(NEWLINE);
	const events = end < 0 ? [] : parseLines(bytes.subarray(0, end + 1));
	return {
		identity,
		size: bytes.length,
		mtimeMs: info.mtimeMs,
		offset: end + 1,
		head: Buffer.from(bytes.subarray(0, HEAD_BYTES)),
		log: { events, totals: foldRun(EMPTY_TOTALS, events), generation },
	};
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(Math.max(0, length));
	let read = 0;
	while (read < buffer.length) {
		const { bytesRead } = await handle.read(buffer, read, buffer.length - read, position + read);
		if (bytesRead === 0) break;
		read += bytesRead;
	}
	return buffer.subarray(0, read);
}

/** Whole lines only: a newline never falls inside a UTF-8 character, so they decode alone. */
function parseLines(bytes: Buffer): PanelEvent[] {
	return parseEventLog(bytes.toString("utf8")) as PanelEvent[];
}

function numberOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
