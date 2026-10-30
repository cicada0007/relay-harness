/**
 * T05's @ FILE COMPLETION (the canvas, 30 Oct 2026). Typing `@src/api/up` in the prompt lists the files it could mean,
 * with what each is, above the prompt:
 *
 *     @ files matching "src/api/up"
 *     › src/api/upload.ts                 142 lines   changed 3 days ago
 *       src/api/upload.test.ts             88 lines   changed 3 days ago
 *       src/api/uploads/                   folder · 4 files
 *     ↑↓ choose   ⇥ insert   esc close
 *
 * The selected row is on the selection tint. Navigation and choosing are SelectList's; only the drawing is this.
 */

import { truncateToWidth, visibleWidth } from "../utils.js";
import { type SelectItem, SelectList, type SelectListTheme } from "./select-list.js";

/** SelectList's theme, plus the selection tint for a whole row. */
export interface FileListTheme extends SelectListTheme {
	/** The selected row, on the selection tint. Falls back to `selectedText`. */
	selectedRow?: (text: string) => string;
}

/** The path column: paths are padded to this many cells, then the facts. */
const PATH_COLUMN = 34;

export class FileCompletionList extends SelectList {
	private readonly all: SelectItem[];
	private shown: SelectItem[];

	constructor(
		items: SelectItem[],
		private readonly visible: number,
		private readonly look: FileListTheme,
		/** What was typed after `@`. */
		private readonly query: string,
	) {
		super(items, visible, look);
		this.all = items;
		this.shown = items;
	}

	override setFilter(filter: string): void {
		super.setFilter(filter);
		this.shown = this.all.filter((item) => item.value.toLowerCase().startsWith(filter.toLowerCase()));
	}

	override render(width: number): string[] {
		const cut = (line: string) => truncateToWidth(line, width, "…");
		const lines = [cut(this.look.description(`@ files matching "${this.query}"`))];
		if (this.shown.length === 0) {
			lines.push(cut(this.look.noMatch("  no file matches")));
		} else {
			const selected = this.getSelectedItem();
			const at = Math.max(0, this.shown.indexOf(selected as SelectItem));
			const start = Math.max(0, Math.min(at - Math.floor(this.visible / 2), this.shown.length - this.visible));
			for (const item of this.shown.slice(start, start + this.visible)) {
				const path = item.label + " ".repeat(Math.max(1, PATH_COLUMN - visibleWidth(item.label)));
				const facts = item.description ?? "";
				if (item === selected) {
					const row = cut(`› ${path}${facts}`);
					lines.push((this.look.selectedRow ?? this.look.selectedText)(row));
				} else {
					lines.push(cut(`  ${path}${facts}`));
				}
			}
		}
		lines.push(cut(this.look.description("↑↓ choose   ⇥ insert   esc close")));
		return lines;
	}
}

/** "142 lines   changed 3 days ago", or for a folder " folder · 4 files" (aligned with the word after a count). */
export function fileFacts(
	entry: { lines?: number; changedMs?: number; files?: number; folder: boolean },
	now: number,
): string {
	if (entry.folder) return ` folder · ${entry.files ?? 0} ${entry.files === 1 ? "file" : "files"}`;
	const parts: string[] = [];
	if (entry.lines !== undefined)
		parts.push(`${String(entry.lines).padStart(3)} ${entry.lines === 1 ? "line" : "lines"}`);
	if (entry.changedMs !== undefined) parts.push(`changed ${agoWords(now - entry.changedMs)}`);
	return parts.join("   ");
}

/** "just now", "5 minutes ago", "3 days ago", "5 weeks ago", "4 months ago", "2 years ago". */
export function agoWords(ms: number): string {
	const minute = 60_000;
	const day = 24 * 60 * minute;
	const unit = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"} ago`;
	if (ms < minute) return "just now";
	if (ms < 60 * minute) return unit(Math.floor(ms / minute), "minute");
	if (ms < day) return unit(Math.floor(ms / (60 * minute)), "hour");
	if (ms < 14 * day) return unit(Math.floor(ms / day), "day");
	if (ms < 60 * day) return unit(Math.floor(ms / (7 * day)), "week");
	if (ms < 365 * day) return unit(Math.floor(ms / (30 * day)), "month");
	return unit(Math.floor(ms / (365 * day)), "year");
}
