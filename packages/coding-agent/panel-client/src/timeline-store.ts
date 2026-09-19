/**
 * The records a run page's timeline holds (DASH-05): the newest page on opening, older pages as the reader scrolls up,
 * and the records the run's stream pushes as it writes them. No DOM here, so a test can drive it with pages from a
 * log it made.
 *
 * What it holds is always whole at the new end: every record the filter keeps from `start` to the end of the log as
 * the page last heard of it (`next`). Older records come a page at a time, below `start`; `earlier` says how many are
 * left. A change of filter starts again from the newest page, as the server pages by the same rule.
 */

import type { PanelEvent, PanelIndexedEvent, PanelRunEvents, PanelRunTail } from "../../src/panel/api-types.js";
import {
	type EventsCursor,
	eventsQuery,
	groupProgress,
	type TimelineEntry,
	type TimelineFilter,
	timelineMatcher,
} from "../../src/panel/timeline.js";

/** Asks the events endpoint; the argument is its query string. */
export type FetchEvents = (query: string) => Promise<PanelRunEvents>;

/** Whether a record is where turn `turn` is, for the filter shown. */
export type TurnTest = (event: PanelEvent, turn: number, filter: TimelineFilter) => boolean;

/** A run's turns are its `attempt.progress` records, of the task shown when the page shows one. */
export const runTurn: TurnTest = (event, turn, filter) =>
	event.type === "attempt.progress" && event.turn === turn && (!filter.task || event.taskId === filter.task);

/** What a pushed message meant: new records taken, a gap before them, or a log that started over. */
export type Applied = "taken" | "gap" | "restart";

export class TimelineStore {
	/** The records the filter keeps, oldest first. */
	records: PanelIndexedEvent[] = [];
	/** Every record the filter keeps from this index to `next` is in `records`. */
	start = 0;
	/** How many records the filter keeps below `start`, not loaded yet. */
	earlier = 0;
	/** How many records the log held when this page last heard from it. */
	next = 0;
	generation = -1;
	/** How many records of each type the log holds, whatever the filter: the type chips. */
	types: Record<string, number> = {};
	filter: TimelineFilter = {};
	private matches = timelineMatcher({});
	/** Records below this index are counted in `types`. */
	private counted = 0;
	/** Goes up with every new start, so an answer for an older one is dropped. */
	private epoch = 0;
	private loading: Promise<PanelRunEvents | undefined> | undefined;
	private opened: Promise<void> = Promise.resolve();
	private grouped: TimelineEntry[] | undefined;

	/** `isTurn` finds a turn among the records held: a run's by default; a session's model calls (DASH-11). */
	constructor(
		private readonly fetchEvents: FetchEvents,
		private readonly isTurn: TurnTest = runTurn,
	) {}

	/**
	 * Starts again from the newest page, with this filter. Resolves true when the run's stream brought records past the
	 * end of that page while it was on its way: they are not in it, and the stream will not send them again, so the
	 * caller asks for what follows `next`.
	 */
	async open(filter: TimelineFilter): Promise<boolean> {
		const epoch = ++this.epoch;
		this.loading = undefined;
		let behind = false;
		const opening = this.fetchEvents(eventsQuery(filter)).then((page) => {
			if (epoch !== this.epoch) return;
			behind = page.generation === this.generation && this.next > page.next;
			this.take(filter, page);
		});
		// An older page asked for while this is on its way waits for it, so it pages below what this brought.
		this.opened = opening.catch(() => undefined);
		await opening;
		return behind;
	}

	private take(filter: TimelineFilter, page: PanelRunEvents): void {
		this.filter = filter;
		this.matches = timelineMatcher(filter);
		this.records = page.records;
		this.start = page.records[0]?.index ?? 0;
		this.earlier = page.earlier;
		this.next = page.next;
		this.generation = page.generation;
		// A start may follow a log that started over, whose counts are not this one's.
		this.counted = 0;
		this.countTypes(page);
		this.grouped = undefined;
	}

	/** Whether every record the filter keeps is loaded. */
	get complete(): boolean {
		return this.earlier === 0;
	}

	get busy(): boolean {
		return this.loading !== undefined;
	}

	/**
	 * Loads the page below the oldest record held, and finds where `turn` is on the way when given. One page at a time:
	 * asking again while one is on its way gets that one, and a turn's page waits for it.
	 */
	older(cursor: Pick<EventsCursor, "turn"> = {}): Promise<PanelRunEvents | undefined> {
		if (this.loading && cursor.turn === undefined) return this.loading;
		const before = this.loading?.catch(() => undefined) ?? Promise.resolve(undefined);
		const loading = before.then(() => this.loadOlder(cursor));
		this.loading = loading;
		return loading.finally(() => {
			if (this.loading === loading) this.loading = undefined;
		});
	}

	private async loadOlder(cursor: Pick<EventsCursor, "turn">): Promise<PanelRunEvents | undefined> {
		await this.opened;
		if (this.complete && cursor.turn === undefined) return undefined;
		const epoch = this.epoch;
		const page = await this.fetchEvents(eventsQuery(this.filter, { before: this.start, ...cursor }));
		if (epoch !== this.epoch) return undefined;
		if (page.generation !== this.generation) {
			// The log started over, so the indexes held name other records now.
			await this.open(this.filter);
			return undefined;
		}
		if (page.records.length > 0) {
			this.records = [...page.records, ...this.records];
			this.start = page.records[0]?.index ?? this.start;
			this.grouped = undefined;
		}
		this.earlier = page.earlier;
		this.countTypes(page);
		return page;
	}

	/** Takes what the run's stream pushed: the records from `from` on. */
	apply(tail: Pick<PanelRunTail, "events" | "from" | "next" | "generation">): Applied {
		if (tail.generation !== this.generation) return "restart";
		if (tail.from > this.next) return "gap";
		let taken = false;
		tail.events.forEach((event, offset) => {
			const index = tail.from + offset;
			if (index < this.next) return;
			this.count(event, index);
			if (this.matches(event)) {
				this.records.push({ index, event });
				taken = true;
			}
		});
		this.next = Math.max(this.next, tail.from + tail.events.length);
		if (taken) this.grouped = undefined;
		return "taken";
	}

	/** The timeline's lines, from the records held. */
	get entries(): TimelineEntry[] {
		this.grouped ??= groupProgress(this.records);
		return this.grouped;
	}

	/** Where turn `turn` is among the records held, in the latest attempt that reached it, when the filter kept it. */
	findTurn(turn: number): number | undefined {
		for (let at = this.records.length - 1; at >= 0; at--) {
			const record = this.records[at];
			if (record && this.isTurn(record.event, turn, this.filter)) return record.index;
		}
		return undefined;
	}

	/** An answer's counts are the log's as it stood then, which is never older than what this page counted. */
	private countTypes(page: PanelRunEvents): void {
		if (page.next < this.counted) return;
		this.types = { ...page.types };
		this.counted = page.next;
	}

	private count(event: PanelEvent, index: number): void {
		if (index < this.counted) return;
		this.types = { ...this.types, [event.type]: (this.types[event.type] ?? 0) + 1 };
		this.counted = index + 1;
	}
}
