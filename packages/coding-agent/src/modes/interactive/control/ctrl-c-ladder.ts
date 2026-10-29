/**
 * The ctrl+c ladder (M04): one rung per press, and nothing typed is lost.
 *
 * 1. Work running: cancel it. The draft stays.
 * 2. Text in the prompt: clear it into history; ↑ brings it back.
 * 3. Empty prompt: arm exit for 1000 ms. Typing disarms.
 * 4. Armed: Relay exits. Background agents keep running.
 *
 * esc acts as rung 1. Any ctrl+c or esc within 1000 ms of an interrupt is
 * absorbed, so a burst of taps cannot skip a rung or exit. ctrl+c never stops
 * a background agent: rung 1 cancels only this chat's own work.
 */

export const LADDER_ABSORB_MS = 1000;
export const LADDER_ARM_MS = 1000;

export type LadderKey = "ctrl+c" | "escape";

export type LadderStep = "absorb" | "interrupt" | "clear" | "arm" | "exit" | "pass";

export interface LadderContext {
	/** This chat has work running: a turn, a bash command, a compaction, a retry. */
	working: boolean;
	/** The prompt holds text (whitespace counts as text: it is still a draft). */
	hasText: boolean;
}

export interface CtrlCLadderOptions {
	now?: () => number;
}

export class CtrlCLadder {
	private readonly now: () => number;
	private lastInterruptAt = Number.NEGATIVE_INFINITY;
	private armedUntil = 0;

	constructor(options: CtrlCLadderOptions = {}) {
		this.now = options.now ?? Date.now;
	}

	/**
	 * Decide what one press does. The caller performs the step.
	 * esc returns "pass" when it is not interrupting, so its own double-press
	 * behaviour (rewind, clear) still applies.
	 */
	press(key: LadderKey, context: LadderContext): LadderStep {
		const now = this.now();
		if (now - this.lastInterruptAt < LADDER_ABSORB_MS) return "absorb";
		if (key === "escape") {
			if (!context.working) return "pass";
			this.disarm();
			this.lastInterruptAt = now;
			return "interrupt";
		}
		if (this.isArmed()) {
			this.disarm();
			return "exit";
		}
		if (context.working) {
			this.lastInterruptAt = now;
			return "interrupt";
		}
		if (context.hasText) return "clear";
		this.armedUntil = now + LADDER_ARM_MS;
		return "arm";
	}

	isArmed(): boolean {
		return this.armedUntil > this.now();
	}

	/** When the exit arm runs out, in epoch ms (0 when not armed). */
	get armedUntilMs(): number {
		return this.isArmed() ? this.armedUntil : 0;
	}

	/** Any other key disarms. */
	disarm(): void {
		this.armedUntil = 0;
	}
}
