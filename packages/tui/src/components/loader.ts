import {
	MOTION_TICK_MS,
	type MotionMode,
	motionClock,
	STALLED_GLYPH,
	STATIC_RUNNING_GLYPH,
	stalledWords,
} from "../motion.js";
import type { TUI } from "../tui.js";
import { Text } from "./text.js";

export interface LoaderIndicatorOptions {
	frames?: string[];
	/** How often the frame turns, rounded to whole ticks of the shared 100 ms clock. */
	intervalMs?: number;
	/** Where in the turn this row starts, so rows side by side do not move in lockstep. */
	frameOffset?: number;
}

export interface LoaderStallOptions {
	/** After this long without markActivity(), the row reads as stalled (◌, "no output for 1m30s"). */
	stallAfterMs: number;
	/** Colour for the stalled glyph: attention, not the running colour. */
	stalledColorFn?: (str: string) => string;
}

const DEFAULT_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const DEFAULT_INTERVAL_MS = MOTION_TICK_MS;

/**
 * Loader component with a spinner driven by the one shared motion clock
 * (M01). Under full motion the spinner turns at up to 10 fps; under reduced
 * or off motion it is a static ●, and only setMessage() redraws it. With a
 * stall option, a row that hears nothing for that long swaps its glyph to ◌
 * and says how long it has been silent, counting at 1 Hz.
 */
export class Loader extends Text {
	private frames = [...DEFAULT_FRAMES];
	private ticksPerFrame = 1;
	private frameOffset = 0;
	private currentFrame = 0;
	private unsubscribe: (() => void) | null = null;
	private ui: TUI | null = null;
	private renderIndicatorVerbatim = false;
	private stall: LoaderStallOptions | undefined;
	private lastActivityAt = Date.now();
	private stalled = false;

	constructor(
		ui: TUI,
		private spinnerColorFn: (str: string) => string,
		private messageColorFn: (str: string) => string,
		private message: string = "Loading...",
		indicator?: LoaderIndicatorOptions,
	) {
		super("", 1, 0);
		this.ui = ui;
		this.setIndicator(indicator);
	}

	render(width: number): string[] {
		return ["", ...super.render(width)];
	}

	start(): void {
		this.updateDisplay();
		this.restartAnimation();
	}

	stop(): void {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
	}

	setMessage(message: string): void {
		this.message = message;
		this.updateDisplay();
	}

	setIndicator(indicator?: LoaderIndicatorOptions): void {
		this.renderIndicatorVerbatim = indicator !== undefined;
		this.frames = indicator?.frames !== undefined ? [...indicator.frames] : [...DEFAULT_FRAMES];
		const intervalMs = indicator?.intervalMs && indicator.intervalMs > 0 ? indicator.intervalMs : DEFAULT_INTERVAL_MS;
		this.ticksPerFrame = Math.max(1, Math.round(intervalMs / MOTION_TICK_MS));
		this.frameOffset = indicator?.frameOffset ?? 0;
		this.currentFrame = this.frameOffset;
		this.start();
	}

	/** Turn on stall detection: silence for `stallAfterMs` reads as stalled. */
	setStall(options: LoaderStallOptions | undefined): void {
		this.stall = options;
		this.lastActivityAt = Date.now();
		this.stalled = false;
		this.restartAnimation();
		this.updateDisplay();
	}

	/** Output arrived: the row is alive again. */
	markActivity(now = Date.now()): void {
		this.lastActivityAt = now;
		if (this.stalled) {
			this.stalled = false;
			this.updateDisplay();
		}
	}

	isStalled(): boolean {
		return this.stalled;
	}

	private restartAnimation(): void {
		this.stop();
		if (this.frames.length <= 1 && !this.stall) {
			return;
		}
		this.unsubscribe = motionClock.subscribe(({ tick, timers, mode }) => this.onTick(tick, timers, mode));
	}

	private onTick(tick: number, timers: boolean, mode: MotionMode): void {
		let changed = false;
		if (this.stall && timers) {
			const silent = Date.now() - this.lastActivityAt >= this.stall.stallAfterMs;
			// While stalled the silence keeps counting, so the row redraws each second.
			if (silent || this.stalled) changed = true;
			this.stalled = silent;
		}
		if (!this.stalled && mode === "full" && this.frames.length > 1 && tick % this.ticksPerFrame === 0) {
			this.currentFrame = (Math.floor(tick / this.ticksPerFrame) + this.frameOffset) % this.frames.length;
			changed = true;
		}
		if (changed) this.updateDisplay();
	}

	private updateDisplay(): void {
		let indicator: string;
		let message = this.message;
		if (this.stalled && this.stall) {
			indicator = (this.stall.stalledColorFn ?? this.spinnerColorFn)(STALLED_GLYPH);
			const words = stalledWords(this.lastActivityAt, Date.now());
			message = message ? `${words} · ${message}` : words;
		} else {
			const moving = this.frames.length > 1;
			const frame =
				moving && motionClock.getMode() !== "full"
					? STATIC_RUNNING_GLYPH
					: (this.frames[this.currentFrame % Math.max(1, this.frames.length)] ?? "");
			indicator = frame.length > 0 ? (this.renderIndicatorVerbatim ? frame : this.spinnerColorFn(frame)) : "";
		}
		const prefix = indicator.length > 0 ? `${indicator} ` : "";
		this.setText(`${prefix}${this.messageColorFn(message)}`);
		if (this.ui) {
			this.ui.requestRender();
		}
	}
}
