/**
 * The run timeline, windowed (DASH-05, DASHBOARD §9 "virtualised list"): of the lines a run's records make, only those
 * in view and a margin either side are elements in the page. A spacer above and one below stand for the rest, at the
 * height those lines had when drawn, or an estimate for a line never drawn. So a day-long run costs the page the same
 * few dozen elements wherever the reader is, and a new record redraws nothing but the lines in view.
 *
 * - The pane scrolls, newest last, and follows new records while it is at the bottom.
 * - Reaching the top loads the next older page (`TimelineStore.older`), keeping the line the reader was on in place.
 *   **Show earlier events** does the same from the keyboard.
 * - A line kept in view is the same element from one draw to the next, so focus in it (an open details, the target
 *   of a jump) survives scrolling and new records.
 * - DASH-11: a page can give its lines a link (an attempt's Open session), and read the rest of a text a line cut to
 *   fit (a session's Show more). What Show more read is kept, so a line drawn again shows it still.
 * - DASH-12: a line that names a file a check kept gets a button that opens it under the line (`artifact-viewer.ts`);
 *   an open one stays open when the line is drawn again.
 */

import type { PanelArtifactView, PanelEvent } from "../../src/panel/api-types.js";
import type { TimelineDetail, TimelineEntry } from "../../src/panel/timeline.js";
import { describeEntry, EVENTS_PAGE, eventDetails, MAJOR_EVENTS } from "../../src/panel/timeline.js";
import { artifactToggle, type LineArtifact, type RowArtifact } from "./artifact-viewer.js";
import { h } from "./dom.js";
import { bytes, clock, plural } from "./format.js";
import type { TimelineStore } from "./timeline-store.js";

/** The whole of a text a line cut to fit, as Show more reads it. */
export interface LineText {
	text: string;
	cut: boolean;
	bytes: number;
}

/** What a page adds to its timeline (DASH-11). */
export interface TimelineHooks {
	/** The words above the first line once every record is loaded. */
	start?: string;
	/** A link a line offers, such as an attempt's Open session. */
	link?(event: PanelEvent): { href: string; label: string } | undefined;
	/** Reads the whole of a text a line cut to fit. */
	more?(event: PanelEvent): Promise<LineText>;
	/** The file a check kept that a line names, which its button opens under it (DASH-12). */
	artifact?(event: PanelEvent): LineArtifact | undefined;
}

/** What one line is drawn with besides its record. */
export interface RowExtras {
	link?: { href: string; label: string };
	/** What Show more read for it, once it has. */
	expanded?: LineText;
	/** Reads the rest of its text; absent where the page cannot. */
	more?: () => Promise<LineText>;
	/** Called once what it read is in place, and the line's height has changed. */
	changed?: () => void;
	/** The file it names, and whether it was open (DASH-12). */
	artifact?: RowArtifact;
}

/** A line's height before it is drawn and measured: one line of text and its padding (`.event`). */
const ROW_ESTIMATE = 32;
/** The head line's, likewise. */
const HEAD_ESTIMATE = 44;
/** Lines drawn above and below the ones in view. */
export const WINDOW_MARGIN = 25;
/** The pane's height before the page has laid it out. */
const VIEW_ESTIMATE = 640;
/** Within this of the bottom, the pane counts as at the bottom and follows new records. */
const BOTTOM_SLACK = 8;

interface Anchor {
	/** The last record of the line at the top of the view. */
	record: number;
	/** How far into that line the view starts. */
	into: number;
}

export class TimelineView {
	/** The scrolling pane; the view keeps it, and the page moves it between tabs. */
	readonly element: HTMLDivElement;
	private readonly list: HTMLOListElement;
	private readonly head: HTMLLIElement;
	private readonly more: HTMLButtonElement;
	private readonly headNote: HTMLSpanElement;
	private readonly above: HTMLLIElement;
	private readonly below: HTMLLIElement;
	/** Drawn lines by `rowKey`, kept while they are in the window. */
	private rows = new Map<string, HTMLLIElement>();
	/** Each drawn line's height, by its last record: a run of turns that gains older ones keeps its height. */
	private readonly heights = new Map<number, number>();
	/** The last layout, kept while neither the lines nor a height changed: scrolling asks for it every frame. */
	private laidOut: { entries: readonly TimelineEntry[]; measured: number; offsets: Float64Array } | undefined;
	private measured = 0;
	private readonly resizes: ResizeObserver | undefined;
	/** Lines whose details the reader opened, so they stay open when drawn again. */
	private readonly opened = new Set<string>();
	private drawn: { entries: TimelineEntry[]; from: number; to: number } | undefined;
	private followLatest = true;
	/** The record a jump went to: its line is marked, and keeps the focus when older records fold into it. */
	private target: number | undefined;
	private targetRow: HTMLLIElement | undefined;
	/** The log generation the drawn lines, heights and open details belong to. */
	private generation: number | undefined;
	/** What Show more read, by line. */
	private readonly expanded = new Map<string, LineText>();
	/** The files lines opened, by line (DASH-12). */
	private readonly artifacts = new Map<string, PanelArtifactView>();

	constructor(
		private readonly store: TimelineStore,
		private readonly failed: (error: Error) => void,
		private readonly hooks: TimelineHooks = {},
	) {
		this.more = h("button", { type: "button", class: "quiet", onclick: () => void this.loadOlder() });
		this.headNote = h("span", { class: "faint" });
		this.head = h("li", { class: "timeline-head", "aria-live": "polite" }, this.more, this.headNote);
		this.above = h("li", { class: "spacer", "aria-hidden": "true" });
		this.below = h("li", { class: "spacer", "aria-hidden": "true" });
		this.list = h("ol", { class: "timeline" }, this.head, this.above, this.below);
		this.element = h(
			"div",
			{ class: "timeline-pane", tabindex: "0", role: "region", "aria-label": "Timeline, newest last" },
			this.list,
		);
		this.element.addEventListener("scroll", () => {
			this.followLatest = this.bottomGap() <= BOTTOM_SLACK;
			this.update();
		});
		// A details opened or closed changes its line's height: measure it again, and keep it open when drawn again.
		this.list.addEventListener(
			"toggle",
			(event) => {
				const details = event.target as HTMLDetailsElement;
				// A details inside a file a line opened is the file's own, not the line's.
				if (details.closest(".artifact")) {
					this.update();
					return;
				}
				const key = details.closest<HTMLLIElement>("li.event")?.dataset.key;
				if (!key) return;
				if (details.open) this.opened.add(key);
				else this.opened.delete(key);
				this.update();
			},
			true,
		);
		// The pane gets its size once the page puts it in place, and again when the window or tab changes it.
		if (typeof ResizeObserver !== "undefined") {
			this.resizes = new ResizeObserver(() => this.update());
			this.resizes.observe(this.element);
		}
	}

	/** Stops following the pane's size, when the page goes. */
	dispose(): void {
		this.resizes?.disconnect();
	}

	/** Draws the store's lines as they now stand: after records arrived, or a page came. */
	render(): void {
		this.update();
	}

	/** Starts again at the newest line: after a filter changed what the store holds. */
	reset(): void {
		for (const row of this.rows.values()) row.remove();
		this.rows = new Map();
		this.drawn = undefined;
		this.target = undefined;
		this.targetRow = undefined;
		this.followLatest = true;
		this.update();
	}

	/**
	 * Lets go of everything drawn for a log that started over, however the store learned of it (a page, or the stream):
	 * its indexes name other records now, so a line kept by its indexes would show the old record's words.
	 */
	private forget(): void {
		this.generation = this.store.generation;
		for (const row of this.rows.values()) row.remove();
		this.rows = new Map();
		this.opened.clear();
		this.expanded.clear();
		this.artifacts.clear();
		this.heights.clear();
		this.measured++;
		this.drawn = undefined;
		this.target = undefined;
		this.targetRow = undefined;
		this.followLatest = true;
	}

	/** Scrolls to the newest line and follows new ones. */
	latest(): void {
		this.followLatest = true;
		this.update();
	}

	/**
	 * Loads the next older page, keeping the line the reader is on where it is. With `turn`, also asks where that turn
	 * is, and resolves with the page, which says.
	 */
	async loadOlder(turn?: number): Promise<{ turnIndex?: number } | undefined> {
		const anchor = this.anchor();
		const loading = this.store.older(turn === undefined ? {} : { turn });
		this.drawHead();
		try {
			const page = await loading;
			this.restore(anchor);
			return page;
		} catch (error) {
			this.failed(error instanceof Error ? error : new Error(String(error)));
			return undefined;
		} finally {
			this.update();
		}
	}

	/** Scrolls to the line that holds record `index`, or the first line after it the filters show, and marks it. */
	jump(index: number): void {
		const entries = this.store.entries;
		const at = targetLine(entries, index);
		if (at < 0) return;
		this.target = index;
		this.followLatest = false;
		const offsets = this.layout(entries);
		this.element.scrollTop = Math.max(0, this.headHeight() + (offsets[at] ?? 0) - this.viewHeight() / 3);
		this.update();
		this.targetRow?.focus({ preventScroll: true });
	}

	private update(): void {
		if (this.generation !== this.store.generation) this.forget();
		const entries = this.store.entries;
		const offsets = this.layout(entries);
		const viewHeight = this.viewHeight();
		const headHeight = this.headHeight();
		// Following the newest line, the view is the pane's end, whatever the pane's scroll says before this draw.
		const top = this.followLatest
			? Math.max(0, (offsets[entries.length] ?? 0) - viewHeight)
			: Math.max(0, (this.element.scrollTop || 0) - headHeight);
		const first = lineAt(offsets, entries.length, top);
		const last = lineAt(offsets, entries.length, top + viewHeight);
		const from = Math.max(0, first - WINDOW_MARGIN);
		const to = Math.min(entries.length, last + 1 + WINDOW_MARGIN);
		this.drawHead();
		const drawn = this.drawn;
		if (!drawn || drawn.entries !== entries || drawn.from !== from || drawn.to !== to) {
			this.draw(entries, from, to);
		}
		this.above.style.height = `${offsets[from] ?? 0}px`;
		// Lines drawn for the first time now have their real heights: the spacer below takes up the difference, and a
		// reader scrolled up keeps the line they were on where it was.
		const settled = this.measure(entries, from, to) ? this.layout(entries) : offsets;
		this.below.style.height = `${(settled[entries.length] ?? 0) - (settled[to] ?? 0)}px`;
		if (this.followLatest) {
			// Scrolled once the lines are in place, so the pane is at its end and stays following.
			const end = headHeight + (settled[entries.length] ?? 0);
			this.element.scrollTop =
				this.element.scrollHeight > 0 ? this.element.scrollHeight : Math.max(0, end - viewHeight);
		} else {
			const shift = (settled[first] ?? 0) - (offsets[first] ?? 0);
			if (shift !== 0) this.element.scrollTop = (this.element.scrollTop || 0) + shift;
		}
		// Near the top, the next older page loads; on a page the browser has not placed yet, nothing does.
		if (!this.store.complete && !this.store.busy && top < viewHeight && this.element.isConnected !== false) {
			void this.loadOlder();
		}
	}

	private draw(entries: TimelineEntry[], from: number, to: number): void {
		// A line jumped to that is redrawn as a new element, with older turns folded in, keeps the keyboard on it.
		const focused = this.targetRow !== undefined && document.activeElement === this.targetRow;
		const target = this.target === undefined ? -1 : targetLine(entries, this.target);
		let targetRow: HTMLLIElement | undefined;
		const keep = new Map<string, HTMLLIElement>();
		for (let at = from; at < to; at++) {
			const entry = entries[at];
			if (!entry) continue;
			const key = rowKey(entry);
			const row = this.rows.get(key) ?? timelineRow(entry, this.opened.has(key), this.extrasFor(entry, key));
			row.classList.toggle("target", at === target);
			if (at === target) targetRow = row;
			keep.set(key, row);
		}
		// Lines that left the window go; lines that stayed are not moved, so focus in them stays.
		for (const [key, row] of this.rows) {
			if (!keep.has(key)) row.remove();
		}
		let cursor = this.above.nextSibling;
		for (const row of keep.values()) {
			if (row === cursor) {
				cursor = cursor.nextSibling;
			} else {
				this.list.insertBefore(row, cursor);
			}
		}
		this.rows = keep;
		this.drawn = { entries, from, to };
		if (focused && targetRow && targetRow !== this.targetRow) targetRow.focus({ preventScroll: true });
		this.targetRow = targetRow;
	}

	/** A line's link, its Show more and its file: what they read is kept, and the line measured again. */
	private extrasFor(entry: TimelineEntry, key: string): RowExtras {
		const { hooks } = this;
		const link = hooks.link?.(entry.event);
		const expanded = this.expanded.get(key);
		const more = hooks.more;
		const generation = this.store.generation;
		const artifact = entry.turns ? undefined : hooks.artifact?.(entry.event);
		const opened = this.artifacts.get(key);
		return {
			...(link ? { link } : {}),
			...(expanded ? { expanded } : {}),
			...(artifact
				? {
						artifact: {
							...artifact,
							...(opened ? { view: opened } : {}),
							load: async () => {
								try {
									return await artifact.load();
								} catch (error) {
									this.failed(error instanceof Error ? error : new Error(String(error)));
									throw error;
								}
							},
							shown: (view) => {
								if (view && generation === this.store.generation) this.artifacts.set(key, view);
								else this.artifacts.delete(key);
								this.update();
							},
						},
					}
				: {}),
			...(more
				? {
						more: async () => {
							try {
								const read = await more(entry.event);
								if (generation === this.store.generation) this.expanded.set(key, read);
								return read;
							} catch (error) {
								this.failed(error instanceof Error ? error : new Error(String(error)));
								throw error;
							}
						},
						changed: () => this.update(),
					}
				: {}),
		};
	}

	/** Reads the heights of the lines drawn; whether any changed. */
	private measure(entries: TimelineEntry[], from: number, to: number): boolean {
		let changed = false;
		for (let at = from; at < to; at++) {
			const entry = entries[at];
			const height = entry ? this.rows.get(rowKey(entry))?.offsetHeight : undefined;
			if (!entry || !height || height <= 0 || this.heights.get(entry.last) === height) continue;
			this.heights.set(entry.last, height);
			changed = true;
		}
		if (changed) this.measured++;
		return changed;
	}

	/** The top of each line, from the top of the first; the last value is the height of them all. */
	private layout(entries: readonly TimelineEntry[]): Float64Array {
		const kept = this.laidOut;
		if (kept && kept.entries === entries && kept.measured === this.measured) return kept.offsets;
		const offsets = new Float64Array(entries.length + 1);
		for (let at = 0; at < entries.length; at++) {
			const entry = entries[at];
			const height = (entry && this.heights.get(entry.last)) || ROW_ESTIMATE;
			offsets[at + 1] = (offsets[at] ?? 0) + height;
		}
		this.laidOut = { entries, measured: this.measured, offsets };
		return offsets;
	}

	/** The line above the first: the button for the next older page, or the start of the run. Changed only when its words do. */
	private drawHead(): void {
		const { store } = this;
		const button = store.complete
			? ""
			: store.busy
				? "Loading earlier events…"
				: `Show ${plural(Math.min(store.earlier, EVENTS_PAGE), "earlier event")}`;
		const note = store.complete
			? store.records.length === 0
				? "No event matches."
				: (this.hooks.start ?? "Start of the run.")
			: `· ${store.earlier.toLocaleString()} not loaded yet`;
		this.more.hidden = store.complete;
		// Said, not disabled: a button disabled while it has focus loses it in some browsers, and a press while a page
		// is on its way waits for that page.
		this.more.setAttribute("aria-disabled", String(store.busy));
		if (this.more.textContent !== button) this.more.textContent = button;
		if (this.headNote.textContent !== note) this.headNote.textContent = note;
	}

	private anchor(): Anchor | undefined {
		if (this.followLatest) return undefined;
		const entries = this.store.entries;
		const offsets = this.layout(entries);
		const top = Math.max(0, (this.element.scrollTop || 0) - this.headHeight());
		const at = lineAt(offsets, entries.length, top);
		const entry = entries[at];
		return entry ? { record: entry.last, into: top - (offsets[at] ?? 0) } : undefined;
	}

	/** Puts the line an anchor names back where it was, after lines were added above it. */
	private restore(anchor: Anchor | undefined): void {
		if (!anchor) return;
		const entries = this.store.entries;
		const at = entries.findIndex((entry) => entry.first <= anchor.record && anchor.record <= entry.last);
		if (at < 0) return;
		const offsets = this.layout(entries);
		this.element.scrollTop = this.headHeight() + (offsets[at] ?? 0) + anchor.into;
	}

	/** How far the view is from the pane's end: the browser's heights once it has laid the pane out, else the view's. */
	private bottomGap(): number {
		const entries = this.store.entries;
		const height =
			this.element.scrollHeight > 0
				? this.element.scrollHeight
				: this.headHeight() + (this.layout(entries)[entries.length] ?? 0);
		return height - (this.element.scrollTop || 0) - this.viewHeight();
	}

	private viewHeight(): number {
		return this.element.clientHeight || VIEW_ESTIMATE;
	}

	private headHeight(): number {
		return this.head.offsetHeight || HEAD_ESTIMATE;
	}
}

/** The line that covers height `y`: the last whose top is at or above it. */
function lineAt(offsets: Float64Array, count: number, y: number): number {
	let low = 0;
	let high = Math.max(0, count - 1);
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if ((offsets[middle] ?? 0) <= y) low = middle;
		else high = middle - 1;
	}
	return low;
}

/** The line that holds record `index`, or the first after it: where a jump to it lands. -1 when there are none. */
function targetLine(entries: readonly TimelineEntry[], index: number): number {
	const at = entries.findIndex((entry) => entry.last >= index);
	return at < 0 ? entries.length - 1 : at;
}

/** A line is the same line while it covers the same records. */
function rowKey(entry: TimelineEntry): string {
	return `${entry.first}:${entry.last}`;
}

/** One line of the timeline: its time, its words, and what opens under it. */
export function timelineRow(entry: TimelineEntry, open: boolean, extras: RowExtras = {}): HTMLLIElement {
	const { event } = entry;
	const details = entry.turns ? [] : eventDetails(event);
	const file = extras.artifact ? artifactToggle(extras.artifact) : undefined;
	return h(
		"li",
		{
			class: `event${MAJOR_EVENTS.has(event.type) ? " major" : ""}`,
			"data-key": rowKey(entry),
			"data-first": entry.first,
			tabindex: "-1",
		},
		h("time", { datetime: event.ts }, clock(event.ts)),
		h("span", { class: "dot", "aria-hidden": "true" }),
		h(
			"div",
			{ class: "what" },
			event.taskId ? h("span", { class: "task" }, event.taskId) : null,
			describeEntry(entry),
			extras.link ? [" ", h("a", { class: "line-link", href: extras.link.href }, extras.link.label)] : null,
			file ? [" ", file.button] : null,
			details.length > 0
				? h(
						"details",
						{ open },
						h("summary", {}, "details"),
						h(
							"div",
							{ class: "detail stack" },
							details.map((block) => detailBlock(block, extras)),
						),
					)
				: null,
			file?.box,
		),
	);
}

function detailBlock(block: TimelineDetail, extras: RowExtras): HTMLElement | HTMLElement[] {
	switch (block.kind) {
		case "output":
			return outputBlock(block, extras);
		case "gates":
			return h(
				"div",
				{ class: "term" },
				block.gates.map((gate) =>
					h(
						"div",
						{},
						h("span", { class: gate.passed ? "pass" : "block" }, gate.passed ? "✓ " : "✗ "),
						`${gate.command}  `,
						h("span", { class: "dim" }, gate.took),
					),
				),
			);
		case "log":
			return h("div", { class: "term log" }, block.text);
		case "text":
			return h("p", { class: "pre" }, block.text);
		case "list":
			return [
				h("span", { class: "eyebrow" }, block.title),
				h(
					"ul",
					{},
					block.items.map((item) => h("li", {}, item)),
				),
			];
		case "changes":
			return [
				h("span", { class: "eyebrow" }, block.title),
				h(
					"ul",
					{},
					block.items.map((item) => h("li", {}, h("code", {}, item.path), ` ${item.note}`)),
				),
			];
	}
}

/**
 * A session's text under its line (DASH-11): as much as the page holds, and, when that was cut, what it is cut from and
 * Show more, which reads the rest of the record and puts it in place. The keyboard goes to the text it read.
 */
function outputBlock(block: Extract<TimelineDetail, { kind: "output" }>, extras: RowExtras): HTMLElement[] {
	const shown: LineText = extras.expanded ?? { text: block.text, cut: block.cut, bytes: block.bytes ?? 0 };
	const box = h("div", { class: "term log", tabindex: "-1" }, shown.text);
	box.hidden = !shown.text;
	const note = h("p", { class: "faint small" }, outputNote(shown, extras.expanded !== undefined));
	note.hidden = !shown.cut;
	const parts: HTMLElement[] = [box, note];
	if (shown.cut && !extras.expanded && extras.more) {
		const read = extras.more;
		const label = `Show more${shown.bytes ? ` (${bytes(shown.bytes)} in all)` : ""}`;
		const button: HTMLButtonElement = h(
			"button",
			{
				type: "button",
				class: "quiet small-button",
				onclick: () => {
					if (button.getAttribute("aria-disabled") === "true") return;
					button.setAttribute("aria-disabled", "true");
					button.textContent = "Reading…";
					read()
						.then((whole) => {
							box.textContent = whole.text;
							box.hidden = !whole.text;
							note.textContent = outputNote(whole, true);
							note.hidden = !whole.cut;
							button.remove();
							box.focus({ preventScroll: true });
							extras.changed?.();
						})
						.catch(() => {
							button.setAttribute("aria-disabled", "false");
							button.textContent = label;
						});
				},
			},
			label,
		);
		parts.push(button);
	}
	return parts;
}

function outputNote(shown: LineText, whole: boolean): string {
	const size = shown.bytes ? bytes(shown.bytes) : "";
	if (whole) return `The first 256 KB${size ? ` of ${size}` : ""}; the rest is in the session file.`;
	return shown.text
		? `Cut to fit${size ? `; ${size} in all` : ""}.`
		: `Too big to read with the page${size ? `: ${size}` : ""}.`;
}
