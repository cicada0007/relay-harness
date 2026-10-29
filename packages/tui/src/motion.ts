/**
 * Motion: one clock for everything that moves, and the three motion modes
 * (M01 · Motion, M02 · States, M07 §01).
 *
 * One 100 ms tick drives every spinner at 10 fps. Elapsed timers update on
 * every 10th tick (1 Hz) and counters on every 5th (2 Hz), so N running rows
 * cost one redraw per tick, not N. Rows offset their frame index so two
 * spinners side by side do not turn in lockstep.
 *
 * - full: the spinner turns.
 * - reduced: the spinner is a static ●; timers and counters keep counting.
 * - off: as reduced, plus no terminal progress bar (OSC 9;4) and no title
 *   animation. Screen-reader mode implies off.
 *
 * Precedence: the flag, then RELAY_MOTION, then `motion` in settings, then
 * macOS Reduce motion, read once at start.
 */

import { execFileSync } from "node:child_process";

export type MotionMode = "full" | "reduced" | "off";
export type MotionSource = "flag" | "env" | "config" | "os" | "default";

export const MOTION_MODES: readonly MotionMode[] = ["full", "reduced", "off"];
export const MOTION_TICK_MS = 100;
/** Timers move on every 10th tick: 1 Hz. */
export const TIMER_EVERY_TICKS = 10;
/** Counters move on every 5th tick: 2 Hz. */
export const COUNTER_EVERY_TICKS = 5;
/** `stall_after`: this long without output and a running row reads as stalled. */
export const STALL_AFTER_MS = 90_000;

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
/** A running row under reduced or off motion. */
export const STATIC_RUNNING_GLYPH = "●";
/** A running row that has been silent for STALL_AFTER_MS. */
export const STALLED_GLYPH = "◌";

export function isMotionMode(value: unknown): value is MotionMode {
	return typeof value === "string" && (MOTION_MODES as readonly string[]).includes(value);
}

export interface MotionInputs {
	/** `--motion <mode>`, `--reduced-motion` (reduced) or `--screen-reader` (off). */
	flag?: MotionMode;
	/** The environment, for RELAY_MOTION. */
	env?: NodeJS.ProcessEnv;
	/** `motion` from settings. */
	config?: string;
	/** Whether the OS asks for reduced motion; read lazily when nothing above decides. */
	osReduceMotion?: () => boolean | undefined;
}

/** Picks the motion mode: flag, then env, then config, then the OS. */
export function resolveMotionMode(inputs: MotionInputs = {}): { mode: MotionMode; source: MotionSource } {
	if (inputs.flag) return { mode: inputs.flag, source: "flag" };
	const env = (inputs.env ?? process.env).RELAY_MOTION?.trim().toLowerCase();
	if (isMotionMode(env)) return { mode: env, source: "env" };
	const config = inputs.config?.trim().toLowerCase();
	if (isMotionMode(config)) return { mode: config, source: "config" };
	if (inputs.osReduceMotion?.() === true) return { mode: "reduced", source: "os" };
	return { mode: "full", source: "default" };
}

/** macOS System Settings › Accessibility › Display › Reduce motion. Undefined anywhere else or when unreadable. */
export function readMacReduceMotion(platform: NodeJS.Platform = process.platform): boolean | undefined {
	if (platform !== "darwin") return undefined;
	try {
		const out = execFileSync("defaults", ["read", "com.apple.universalaccess", "reduceMotion"], {
			encoding: "utf8",
			timeout: 300,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return out.trim() === "1";
	} catch {
		return undefined;
	}
}

/**
 * Whether output should be plain log lines instead of a live screen: stdout
 * is not a terminal, TERM=dumb, CI is set, or `--headless`.
 */
export function isPlainOutput(options: { isTTY?: boolean; env?: NodeJS.ProcessEnv; headless?: boolean } = {}): boolean {
	const env = options.env ?? process.env;
	if (options.headless) return true;
	if ((options.isTTY ?? process.stdout.isTTY) !== true) return true;
	if (env.TERM === "dumb") return true;
	const ci = env.CI?.trim().toLowerCase();
	return ci !== undefined && ci !== "" && ci !== "0" && ci !== "false";
}

export interface ClockTick {
	/** Counts up from 1 by one every MOTION_TICK_MS. */
	tick: number;
	/** True on the ticks a 1 Hz timer should move. */
	timers: boolean;
	/** True on the ticks a 2 Hz counter should move. */
	counters: boolean;
	mode: MotionMode;
}

export type ClockListener = (tick: ClockTick) => void;

interface ClockTimers {
	setInterval: (fn: () => void, ms: number) => unknown;
	clearInterval: (handle: unknown) => void;
}

/**
 * The one clock. It runs only while something listens, and never keeps the
 * process alive on its own.
 */
export class MotionClock {
	private listeners = new Set<ClockListener>();
	private handle: unknown;
	private tickCount = 0;
	private mode: MotionMode = "full";
	private modeListeners = new Set<(mode: MotionMode) => void>();

	constructor(
		private readonly timers: ClockTimers = {
			setInterval: (fn, ms) => {
				const handle = setInterval(fn, ms);
				handle.unref?.();
				return handle;
			},
			clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
		},
	) {}

	getMode(): MotionMode {
		return this.mode;
	}

	setMode(mode: MotionMode): void {
		if (this.mode === mode) return;
		this.mode = mode;
		for (const listener of this.modeListeners) listener(mode);
	}

	onModeChange(listener: (mode: MotionMode) => void): () => void {
		this.modeListeners.add(listener);
		return () => this.modeListeners.delete(listener);
	}

	/** The current tick, for rows that draw a frame outside a tick. */
	get tick(): number {
		return this.tickCount;
	}

	get running(): boolean {
		return this.handle !== undefined;
	}

	subscribe(listener: ClockListener): () => void {
		this.listeners.add(listener);
		if (this.handle === undefined) {
			this.handle = this.timers.setInterval(() => this.advance(), MOTION_TICK_MS);
		}
		return () => {
			this.listeners.delete(listener);
			if (this.listeners.size === 0 && this.handle !== undefined) {
				this.timers.clearInterval(this.handle);
				this.handle = undefined;
			}
		};
	}

	/** One tick. The interval calls it; tests call it directly. */
	advance(): void {
		this.tickCount += 1;
		const tick: ClockTick = {
			tick: this.tickCount,
			timers: this.tickCount % TIMER_EVERY_TICKS === 0,
			counters: this.tickCount % COUNTER_EVERY_TICKS === 0,
			mode: this.mode,
		};
		for (const listener of [...this.listeners]) listener(tick);
	}
}

/** The process-wide clock every live row shares. */
export const motionClock = new MotionClock();

export function getMotionMode(): MotionMode {
	return motionClock.getMode();
}

export function setMotionMode(mode: MotionMode): void {
	motionClock.setMode(mode);
}

/** The glyph a running row shows on this tick: a turning frame under full motion, ● otherwise. */
export function runningGlyph(
	tick: number,
	options: { offset?: number; mode?: MotionMode; frames?: readonly string[] } = {},
): string {
	const mode = options.mode ?? getMotionMode();
	if (mode !== "full") return STATIC_RUNNING_GLYPH;
	const frames = options.frames ?? SPINNER_FRAMES;
	const index = (((tick + (options.offset ?? 0)) % frames.length) + frames.length) % frames.length;
	return frames[index] ?? frames[0] ?? STATIC_RUNNING_GLYPH;
}

/** "4m 12s", "52s", "1h 03m": the elapsed-time words. */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
	if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
	return `${s}s`;
}

/** An elapsed time right-aligned in its fixed 7-cell slot, so nothing to its right shifts. */
export function elapsedSlot(ms: number): string {
	return formatElapsed(ms).padStart(7, " ");
}

/** "31.2k", "980", "1.4M": a counter. */
export function formatCount(n: number): string {
	const v = Math.max(0, Math.floor(n));
	if (v < 1000) return String(v);
	if (v < 1_000_000) return `${(v / 1000).toFixed(1)}k`;
	return `${(v / 1_000_000).toFixed(1)}M`;
}

/** A counter right-aligned in its fixed 6-cell slot. */
export function counterSlot(n: number): string {
	return formatCount(n).padStart(6, " ");
}

/** "1m30s": the silence on a stalled row. */
export function formatSilence(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const m = Math.floor(total / 60);
	const s = total % 60;
	return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

/** Whether a running row has been silent long enough to read as stalled. */
export function isStalled(lastOutputAt: number, now: number, stallAfterMs = STALL_AFTER_MS): boolean {
	return now - lastOutputAt >= stallAfterMs;
}

/** The words on a stalled row: "no output for 1m30s". */
export function stalledWords(lastOutputAt: number, now: number): string {
	return `no output for ${formatSilence(now - lastOutputAt)}`;
}
