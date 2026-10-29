/**
 * Title and notifications for one interactive session (M03).
 *
 * The chat installs one hub when it starts, bound to its terminal; the task
 * lanes report transitions to it with `getNotifyHub()?.notify(...)`, and the
 * chat draws the "While you were away" line from `onReturn`.
 */

import { getTerminalFocus, onTerminalFocusChange } from "@relay/tui";
import { type AwaySummary, AwayTracker } from "./away.js";
import { Notifier, type NotifyResult, type TaskTransition } from "./notifier.js";
import { type TitleCounts, TitleWriter } from "./title.js";
import { pickNotifyTransport } from "./transport.js";

export { AWAY_THRESHOLD_MS, type AwaySummary, AwayTracker, formatAwayDuration } from "./away.js";
export { formatNotification, Notifier, type NotifyKind, type NotifyResult, type TaskTransition } from "./notifier.js";
export { BEL, osc2Title, osc9, osc777, sanitizeOscText, tmuxPassthrough } from "./sequences.js";
export { formatWindowTitle, type TitleCounts, TitleWriter } from "./title.js";
export { type DesktopTransport, type NotifyTransport, pickNotifyTransport } from "./transport.js";

export interface NotifyHubOptions {
	/** Raw terminal write, for BEL and the OSC sequences. */
	write: (data: string) => void;
	/** The terminal's own title setter (OSC 2; saves and restores the person's title). */
	setTitle: (title: string) => void;
	/** True while motion is off: the title is left alone (M01, M03). */
	motionOff?: () => boolean;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
}

export class NotifyHub {
	readonly away: AwayTracker;
	private readonly notifier: Notifier;
	private readonly title: TitleWriter;
	private readonly stopFocus: () => void;

	constructor(options: NotifyHubOptions) {
		this.away = new AwayTracker({ now: options.now });
		this.away.setFocus(getTerminalFocus());
		this.stopFocus = onTerminalFocusChange((focus) => this.away.setFocus(focus));
		this.notifier = new Notifier({
			write: options.write,
			transport: pickNotifyTransport(options.env),
			focus: getTerminalFocus,
			away: this.away,
		});
		this.title = new TitleWriter({ setTitle: options.setTitle, motionOff: options.motionOff });
	}

	/** Report a task transition; it notifies at most once. */
	notify(transition: TaskTransition): NotifyResult {
		return this.notifier.notify(transition);
	}

	/** Report a non-notifying state (running, waiting, …) so the next question notifies again. */
	observe(task: string, state: string): void {
		this.notifier.observe(task, state);
	}

	/** Set the window title's place and counts; written only when it changes. */
	setTitle(place: string, counts: TitleCounts = {}): boolean {
		return this.title.update(place, counts);
	}

	/** Feed every key press, for the idle fallback when the terminal sends no focus reports. */
	noteKey(): void {
		this.away.noteKey();
	}

	/** The "While you were away" trigger (3+ minutes). Returns an unsubscribe. */
	onReturn(listener: (summary: AwaySummary) => void): () => void {
		return this.away.onReturn(listener);
	}

	dispose(): void {
		this.stopFocus();
	}
}

let hub: NotifyHub | undefined;

export function installNotifyHub(options: NotifyHubOptions): NotifyHub {
	hub?.dispose();
	hub = new NotifyHub(options);
	return hub;
}

export function getNotifyHub(): NotifyHub | undefined {
	return hub;
}

export function disposeNotifyHub(): void {
	hub?.dispose();
	hub = undefined;
}
