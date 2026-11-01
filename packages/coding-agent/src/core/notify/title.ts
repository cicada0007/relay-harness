/**
 * The window title: static counts, never animated (M03, T00 rule 6).
 *
 * Forms:
 * - nothing running: "scriptonia — relay"
 * - one working: "1 working — scriptonia — relay"
 * - two asking: "2 need you · 1 working — scriptonia — relay"
 *
 * - one asking: "1 needs you · 2 working — scriptonia — relay" (M01, M02)
 *
 * Zero counts are dropped. The title is written only when its text changes,
 * and the person's own title comes back on exit (ProcessTerminal saves it
 * before the first write).
 *
 * **Amendment, 1 Nov 2026 (design spec K15, decision 14).** The title is
 * written with motion off too: counts are information, not motion (M01,
 * Foundations §6). M03's "not written when motion is off" is the side K15
 * dropped. And one task asking reads "1 needs you", as M01 and M02 title it.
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
	const needYou = counts.needYou ?? 0;
	if (needYou > 0) parts.push(`${needYou} ${needYou === 1 ? "needs" : "need"} you`);
	if ((counts.working ?? 0) > 0) parts.push(`${counts.working} working`);
	const head = parts.join(" · ");
	return [head, place, "relay"].filter((part) => part !== "").join(" — ");
}

export interface TitleWriterOptions {
	/** Writes the title to the terminal (ProcessTerminal.setTitle). */
	setTitle: (title: string) => void;
}

/** Writes the window title only when it changes. */
export class TitleWriter {
	private last: string | undefined;

	constructor(private readonly options: TitleWriterOptions) {}

	/** Show this place and these counts. Returns true when a title was written. */
	update(place: string, counts: TitleCounts = {}): boolean {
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
