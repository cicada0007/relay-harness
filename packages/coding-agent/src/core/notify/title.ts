/**
 * The window title: static counts, never animated (M03, T00 rule 6).
 *
 * Forms:
 * - nothing running: "scriptonia — relay"
 * - one working: "1 working — scriptonia — relay"
 * - two asking: "2 need you · 1 working — scriptonia — relay"
 *
 * Zero counts are dropped. The title is written only when its text changes,
 * never while motion is off, and the person's own title comes back on exit
 * (ProcessTerminal saves it before the first write).
 */

export interface TitleCounts {
	/** Tasks or agents waiting on the person: needs your answer, needs you to look. */
	needYou?: number;
	/** Agents working now. */
	working?: number;
}

/** "2 need you · 1 working — scriptonia — relay". */
export function formatWindowTitle(place: string, counts: TitleCounts = {}): string {
	const parts: string[] = [];
	if ((counts.needYou ?? 0) > 0) parts.push(`${counts.needYou} need you`);
	if ((counts.working ?? 0) > 0) parts.push(`${counts.working} working`);
	const head = parts.join(" · ");
	return [head, place, "relay"].filter((part) => part !== "").join(" — ");
}

export interface TitleWriterOptions {
	/** Writes the title to the terminal (ProcessTerminal.setTitle). */
	setTitle: (title: string) => void;
	/** True while motion is off: the title is then left alone. */
	motionOff?: () => boolean;
}

/** Writes the window title only when it changes. */
export class TitleWriter {
	private last: string | undefined;

	constructor(private readonly options: TitleWriterOptions) {}

	/** Show this place and these counts. Returns true when a title was written. */
	update(place: string, counts: TitleCounts = {}): boolean {
		if (this.options.motionOff?.()) return false;
		const title = formatWindowTitle(place, counts);
		if (title === this.last) return false;
		this.last = title;
		this.options.setTitle(title);
		return true;
	}

	/** Forget the last title, so the next update writes even if unchanged (after another program took the title). */
	reset(): void {
		this.last = undefined;
	}
}
