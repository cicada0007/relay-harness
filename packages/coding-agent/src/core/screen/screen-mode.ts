/**
 * Which screen the chat draws on (T00 rule 1, M07 §06 and §07).
 *
 * - inline: the default. Relay draws on the normal screen; output goes into
 *   scrollback and stays there.
 * - fullscreen: opt-in only, behind one switch with three spellings:
 *   `/screen fullscreen`, `--fullscreen`, `RELAY_SCREEN=fullscreen`. The
 *   older `/fullscreen`, `RELAY_FULLSCREEN=1` and `terminal.fullscreen` in
 *   settings are the same switch. After two starts in a row that fail,
 *   Relay goes back to inline by itself and says so in one line.
 * - linear: `--screen-reader`. Append-only output, no cursor moves, no
 *   motion.
 *
 * Precedence: --screen-reader, then --fullscreen, then RELAY_SCREEN, then
 * RELAY_FULLSCREEN, then settings.
 */

import type { MotionMode } from "@relay/tui";
import { readTerminalState, type TerminalState, terminalStatePath, updateTerminalState } from "./terminal-state.js";

export type ScreenMode = "inline" | "fullscreen" | "linear";

/** Fullscreen starts that may fail in a row before Relay reverts to inline. */
export const FULLSCREEN_MAX_FAILED_STARTS = 2;

/** How long fullscreen must run before its start counts as good. */
export const FULLSCREEN_CONFIRM_MS = 1500;

export const FULLSCREEN_REVERTED_NOTICE =
	"Fullscreen failed to start twice, so Relay is back to inline. /screen fullscreen tries it again.";

export interface ScreenFlags {
	/** `--fullscreen` */
	fullscreen?: boolean;
	/** `--screen-reader` */
	screenReader?: boolean;
}

export interface ScreenChoice {
	mode: ScreenMode;
	/** Where the choice came from, for /screen with no argument. */
	source: "flag" | "env" | "settings" | "default" | "reverted";
	/** One line to show in the chat, when Relay overrode what was asked for. */
	notice?: string;
}

/** RELAY_SCREEN as a mode, when it names one. */
export function screenFromEnv(env: NodeJS.ProcessEnv = process.env): "inline" | "fullscreen" | undefined {
	const value = env.RELAY_SCREEN?.trim().toLowerCase();
	if (value === "fullscreen" || value === "inline") return value;
	return undefined;
}

/** Whether `--screen-reader` or RELAY_SCREEN_READER=1 asked for linear output. */
export function screenReaderRequested(flags: ScreenFlags, env: NodeJS.ProcessEnv = process.env): boolean {
	return flags.screenReader === true || env.RELAY_SCREEN_READER === "1";
}

/**
 * Decides the screen for this start. `fullscreenSetting` is settings'
 * getFullscreen(), which already folds in RELAY_FULLSCREEN and defaults to
 * false. Reading the start-failure count needs the state file; the decision
 * itself writes nothing.
 */
export function chooseScreenMode(options: {
	flags?: ScreenFlags;
	env?: NodeJS.ProcessEnv;
	fullscreenSetting: boolean;
	isTTY: boolean;
	state?: TerminalState;
}): ScreenChoice {
	const env = options.env ?? process.env;
	const flags = options.flags ?? {};
	if (screenReaderRequested(flags, env)) return { mode: "linear", source: flags.screenReader ? "flag" : "env" };

	let wanted: ScreenChoice;
	if (flags.fullscreen) wanted = { mode: "fullscreen", source: "flag" };
	else {
		const fromEnv = screenFromEnv(env);
		if (fromEnv) wanted = { mode: fromEnv, source: "env" };
		else if (options.fullscreenSetting) wanted = { mode: "fullscreen", source: "settings" };
		else wanted = { mode: "inline", source: "default" };
	}
	if (wanted.mode !== "fullscreen") return wanted;
	if (!options.isTTY) return { mode: "inline", source: wanted.source };

	const state = options.state ?? {};
	const failed = (state.fullscreenFailedStarts ?? 0) + (state.fullscreenStartPending ? 1 : 0);
	if (failed >= FULLSCREEN_MAX_FAILED_STARTS) {
		return { mode: "inline", source: "reverted", notice: FULLSCREEN_REVERTED_NOTICE };
	}
	return wanted;
}

/**
 * Bookkeeping for one fullscreen start. begin() marks it pending (a pending
 * mark left by the last run means that run died before confirming, so it
 * counts as a failure); confirm() clears it once fullscreen has run for a
 * moment; fail() counts a start that threw. reset() forgets everything, for
 * an explicit `/screen fullscreen`.
 */
export class FullscreenStartTracker {
	constructor(private readonly statePath = terminalStatePath()) {}

	begin(): void {
		const state = readTerminalState(this.statePath);
		const carried = state.fullscreenStartPending ? 1 : 0;
		updateTerminalState(
			{ fullscreenFailedStarts: (state.fullscreenFailedStarts ?? 0) + carried, fullscreenStartPending: true },
			this.statePath,
		);
	}

	confirm(): void {
		updateTerminalState({ fullscreenFailedStarts: 0, fullscreenStartPending: false }, this.statePath);
	}

	/** Counts a failed start; true when that was the one that reverts to inline. */
	fail(): boolean {
		const state = readTerminalState(this.statePath);
		const failed = (state.fullscreenFailedStarts ?? 0) + 1;
		updateTerminalState({ fullscreenFailedStarts: failed, fullscreenStartPending: false }, this.statePath);
		return failed >= FULLSCREEN_MAX_FAILED_STARTS;
	}

	reset(): void {
		updateTerminalState({ fullscreenFailedStarts: 0, fullscreenStartPending: false }, this.statePath);
	}

	state(): TerminalState {
		return readTerminalState(this.statePath);
	}
}

/** Parses `/screen [inline|fullscreen]`. */
export function parseScreenArgument(arg: string | undefined): "inline" | "fullscreen" | "show" | undefined {
	const value = arg?.trim().toLowerCase() ?? "";
	if (value === "") return "show";
	if (value === "inline" || value === "off") return "inline";
	if (value === "fullscreen" || value === "on" || value === "full") return "fullscreen";
	return undefined;
}

/** Parses `/motion [full|reduced|off]`. */
export function parseMotionArgument(arg: string | undefined): MotionMode | "show" | undefined {
	const value = arg?.trim().toLowerCase() ?? "";
	if (value === "") return "show";
	if (value === "full" || value === "reduced" || value === "off") return value;
	return undefined;
}
