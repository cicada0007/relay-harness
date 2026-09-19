/**
 * `GET queues/<key>/runs/<id>/events` (DASHBOARD §10 `events?after=&type=`, DASH-05): a run's records a page at a time,
 * by their index in the log, for the run page's timeline.
 *
 * It pages the records the panel already holds for the run (`run-log.ts`), so asking costs a stat of the log and a
 * pass over records in memory, never a read of the file unless the run wrote more since. Nothing here keeps state:
 * each answer is built from the log as it stands, like every other route (D-53, no database).
 *
 * - `before=<index>`, or neither cursor: the newest records below that index (below the end), oldest first.
 * - `after=<index>` alone: the oldest records above it.
 * - `type` (repeated, or comma-separated), `task` and `q` keep only the records the timeline's filters keep, by the
 *   same rule the page applies to the records its stream brings (`timeline.ts`).
 * - `limit` is at most 200 (DASHBOARD §11); a larger one is cut to 200.
 * - `turn=<n>` also answers where turn n is, so the page can jump there and load the pages between.
 */

import type { PanelEvent, PanelIndexedEvent, PanelRunEvents } from "./api-types.js";
import { HttpError } from "./http.js";
import type { RunLog } from "./run-log.js";
import { EVENTS_PAGE, keepsAll, type TimelineFilter, timelineMatcher } from "./timeline.js";

/** More types than the engine writes, so a real filter never meets it. */
const MAX_TYPES = 64;
const MAX_TEXT = 200;
const TYPE = /^[a-z][a-z0-9_.-]{0,63}$/u;

export interface EventsQuery extends TimelineFilter {
	/** Records with a larger index than this. */
	after?: number;
	/** Records with a smaller index than this. */
	before?: number;
	limit: number;
	turn?: number;
}

/** The query a request names, checked; what cannot be read is the caller's to fix (400). */
export function eventsQueryOf(params: URLSearchParams): EventsQuery {
	const after = integerParam(params, "after", -1);
	const before = integerParam(params, "before", 0);
	const limit = integerParam(params, "limit", 0);
	const turn = integerParam(params, "turn", 1);
	const types = params
		.getAll("type")
		.flatMap((value) => value.split(","))
		.map((value) => value.trim())
		.filter(Boolean);
	if (types.length > MAX_TYPES || types.some((type) => !TYPE.test(type))) {
		throw new HttpError(400, "type is an event type, such as attempt.finished, or several separated by commas.");
	}
	const task = params.get("task")?.trim();
	const q = params.get("q")?.trim();
	if ((task?.length ?? 0) > MAX_TEXT || (q?.length ?? 0) > MAX_TEXT) {
		throw new HttpError(400, `task and q are at most ${MAX_TEXT} characters.`);
	}
	return {
		...(after === undefined ? {} : { after }),
		...(before === undefined ? {} : { before }),
		limit: Math.min(limit ?? EVENTS_PAGE, EVENTS_PAGE),
		...(turn === undefined ? {} : { turn }),
		...(types.length > 0 ? { types: [...new Set(types)] } : {}),
		...(task ? { task } : {}),
		...(q ? { q } : {}),
	};
}

/** One page of a log's records, with how many the filters keep on either side of it. */
export function eventsPage(log: Pick<RunLog, "events" | "generation">, query: EventsQuery): PanelRunEvents {
	const { events } = log;
	const keep = keepsAll(query) ? undefined : timelineMatcher(query);
	const end = events.length;
	const upper = Math.min(query.before ?? end, end);
	const lower = Math.max(query.after ?? -1, -1);
	const backwards = query.before !== undefined || query.after === undefined;
	const records: PanelIndexedEvent[] = [];
	if (backwards) {
		for (let index = upper - 1; index > lower && records.length < query.limit; index--) {
			const event = events[index];
			if (event && (!keep || keep(event))) records.push({ index, event });
		}
		records.reverse();
	} else {
		for (let index = lower + 1; index < upper && records.length < query.limit; index++) {
			const event = events[index];
			if (event && (!keep || keep(event))) records.push({ index, event });
		}
	}
	// Where the page stands in the log, even when it is empty: the counts either side are taken from there.
	const from = records[0]?.index ?? (backwards ? upper : lower + 1);
	const to = records.at(-1)?.index ?? from - 1;
	const turnIndex = query.turn === undefined ? undefined : latestTurn(events, query.turn, query.task);
	return {
		records,
		next: end,
		generation: log.generation,
		earlier: keep ? count(events, 0, from, keep) : from,
		later: keep ? count(events, to + 1, end, keep) : Math.max(0, end - to - 1),
		types: typeCounts(events),
		...(turnIndex === undefined ? {} : { turnIndex }),
	};
}

/**
 * Where turn `turn` is: its `attempt.progress` record in the latest attempt that reached it, of `task` when one is
 * named. The latest, because on a long run the attempt a person is looking at is the one still going.
 */
export function latestTurn(events: readonly PanelEvent[], turn: number, task?: string): number | undefined {
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (event?.type === "attempt.progress" && event.turn === turn && (!task || event.taskId === task)) return index;
	}
	return undefined;
}

/** A log's records never change once read, and a read that finds more makes a new list, so each list is counted once. */
const TYPE_COUNTS = new WeakMap<readonly PanelEvent[], Record<string, number>>();

/** How many records of each type a log holds. */
export function typeCounts(events: readonly PanelEvent[]): Record<string, number> {
	let counts = TYPE_COUNTS.get(events);
	if (!counts) {
		counts = {};
		for (const event of events) counts[event.type] = (counts[event.type] ?? 0) + 1;
		TYPE_COUNTS.set(events, counts);
	}
	return counts;
}

function count(events: readonly PanelEvent[], from: number, to: number, keep: (event: PanelEvent) => boolean): number {
	let total = 0;
	for (let index = Math.max(0, from); index < to; index++) {
		const event = events[index];
		if (event && keep(event)) total++;
	}
	return total;
}

function integerParam(params: URLSearchParams, name: string, min: number): number | undefined {
	const value = params.get(name);
	if (value === null || value === "") return undefined;
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < min) {
		throw new HttpError(400, `${name} must be a whole number of at least ${min}.`);
	}
	return number;
}
