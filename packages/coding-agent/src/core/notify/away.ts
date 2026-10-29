/**
 * "While you were away": when the person comes back after 3 minutes or more.
 *
 * Away starts when the terminal loses focus (a focus report, CSI O). Without
 * focus reports (tmux without `focus-events on`, or a terminal that never
 * sends them) away is idle time instead: no key for 3 minutes. Coming back is
 * the focus-in, or the first key after the idle stretch.
 *
 * This only fires the trigger and counts what happened meanwhile; the chat
 * draws the line ("While you were away 42m · ✓ 1 proven · ? 1 needs you …")
 * and clears it on the next key.
 */

import type { TerminalFocus } from "@relay/tui";
import type { NotifyKind } from "./notifier.js";

export const AWAY_THRESHOLD_MS = 3 * 60 * 1000;

export interface AwaySummary {
	/** How long the person was away. */
	awayMs: number;
	/** When they left (epoch ms), so the chat can work out plan usage "+9%" since then. */
	since: number;
	/** Transitions that happened meanwhile. */
	proven: number;
	needsYou: number;
	stopped: number;
	limitReached: number;
}

export interface AwayTrackerOptions {
	now?: () => number;
	thresholdMs?: number;
}

export class AwayTracker {
	private readonly now: () => number;
	private readonly thresholdMs: number;
	private focus: TerminalFocus = "unknown";
	private unfocusedSince: number | undefined;
	private lastKeyAt: number;
	private counts = { proven: 0, needsYou: 0, stopped: 0, limitReached: 0 };
	private readonly listeners = new Set<(summary: AwaySummary) => void>();

	constructor(options: AwayTrackerOptions = {}) {
		this.now = options.now ?? Date.now;
		this.thresholdMs = options.thresholdMs ?? AWAY_THRESHOLD_MS;
		this.lastKeyAt = this.now();
	}

	/** How long the person has been away right now; 0 while they are here. */
	awayMs(): number {
		if (this.focus === "unfocused" && this.unfocusedSince !== undefined) return this.now() - this.unfocusedSince;
		if (this.focus === "focused") return 0;
		return this.now() - this.lastKeyAt;
	}

	/** Away long enough for the recap, the phone push and an unfocused-style desktop notice. */
	isAway(): boolean {
		return this.awayMs() >= this.thresholdMs;
	}

	/** Feed a focus report. */
	setFocus(next: TerminalFocus): void {
		if (next === this.focus) return;
		const previous = this.focus;
		this.focus = next;
		if (next === "unfocused") {
			this.unfocusedSince = this.now();
			this.resetCounts();
			return;
		}
		if (next === "focused" && previous === "unfocused" && this.unfocusedSince !== undefined) {
			const awayMs = this.now() - this.unfocusedSince;
			this.unfocusedSince = undefined;
			this.finishAway(awayMs);
		}
	}

	/** Feed a key press. Without focus reports, a key after 3 idle minutes is the return. */
	noteKey(): void {
		const now = this.now();
		const idleMs = now - this.lastKeyAt;
		this.lastKeyAt = now;
		if (this.focus === "unknown") this.finishAway(idleMs);
	}

	/** Count a transition since the person left (focus out, or their last key). */
	record(kind: NotifyKind): void {
		if (this.focus === "focused") return;
		if (kind === "proven") this.counts.proven++;
		else if (kind === "needs-answer") this.counts.needsYou++;
		else if (kind === "stopped" || kind === "proof-failed") this.counts.stopped++;
		else if (kind === "limit-reached") this.counts.limitReached++;
	}

	/** The "While you were away" trigger. Returns an unsubscribe. */
	onReturn(listener: (summary: AwaySummary) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private resetCounts(): void {
		this.counts = { proven: 0, needsYou: 0, stopped: 0, limitReached: 0 };
	}

	private finishAway(awayMs: number): void {
		const counts = this.counts;
		this.resetCounts();
		if (awayMs < this.thresholdMs) return;
		const summary: AwaySummary = { awayMs, since: this.now() - awayMs, ...counts };
		for (const listener of this.listeners) listener(summary);
	}
}

/** "42m", "1h 5m": the recap's away time. */
export function formatAwayDuration(ms: number): string {
	const minutes = Math.max(0, Math.floor(ms / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
