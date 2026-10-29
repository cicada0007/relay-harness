/**
 * The chat's screen and motion, in one place the interactive mode calls
 * into: which screen to draw on at start (inline unless asked), the
 * fullscreen start bookkeeping that reverts to inline after two failed
 * starts, append-only output for `--screen-reader`, the startup capability
 * probe, and the `/screen` and `/motion` commands.
 */

import { getMotionMode, type MotionMode, type ProbedCapabilities, setMotionMode } from "@relay/tui";
import { applyStartupMotion, type MotionFlags } from "./motion-setup.js";
import {
	chooseScreenMode,
	FULLSCREEN_CONFIRM_MS,
	FULLSCREEN_REVERTED_NOTICE,
	FullscreenStartTracker,
	parseMotionArgument,
	parseScreenArgument,
	type ScreenChoice,
	type ScreenFlags,
	type ScreenMode,
	screenReaderRequested,
} from "./screen-mode.js";
import { terminalCapabilitiesPath, terminalStatePath } from "./terminal-state.js";

export type ChatScreenFlags = ScreenFlags & MotionFlags;

export interface ChatScreenHost {
	isTTY: boolean;
	settings: {
		getFullscreen(): boolean;
		setFullscreen(enabled: boolean): void;
		getMotion(): MotionMode | undefined;
		setMotion(mode: MotionMode): void;
	};
	/** Enter the alternate screen. May throw; a throw counts as a failed start. */
	enterFullscreen(): void;
	exitFullscreen(): void;
	/** Switch the renderer to append-only output. */
	enterLinear(): void;
	/** Ask the terminal what it can do; resolves within 200 ms. */
	probe?(cachePath: string): Promise<ProbedCapabilities>;
}

export class ChatScreen {
	private screen: ScreenMode = "inline";
	private choice: ScreenChoice | undefined;
	private readonly tracker: FullscreenStartTracker;
	private confirmTimer: NodeJS.Timeout | undefined;
	private probePromise: Promise<ProbedCapabilities> | undefined;

	constructor(
		private readonly host: ChatScreenHost,
		private readonly flags: ChatScreenFlags = {},
		private readonly options: {
			env?: NodeJS.ProcessEnv;
			statePath?: string;
			capabilitiesPath?: string;
			confirmMs?: number;
			osReduceMotion?: () => boolean | undefined;
		} = {},
	) {
		this.tracker = new FullscreenStartTracker(options.statePath ?? terminalStatePath());
	}

	get mode(): ScreenMode {
		return this.screen;
	}

	/** Sets motion, picks the screen and enters it. Returns a one-line notice to show, if any. */
	start(): string | undefined {
		applyStartupMotion({
			flags: { ...this.flags, screenReader: screenReaderRequested(this.flags, this.options.env) },
			env: this.options.env,
			configMotion: this.host.settings.getMotion(),
			osReduceMotion: this.options.osReduceMotion,
		});
		const choice = chooseScreenMode({
			flags: this.flags,
			env: this.options.env,
			fullscreenSetting: this.host.settings.getFullscreen(),
			isTTY: this.host.isTTY,
			state: this.tracker.state(),
		});
		this.choice = choice;
		let notice = choice.notice;
		if (choice.source === "reverted") {
			// Said once: the setting goes back to inline and the count starts over.
			this.host.settings.setFullscreen(false);
			this.tracker.reset();
		}
		if (choice.mode === "linear") {
			this.screen = "linear";
			this.host.enterLinear();
		} else if (choice.mode === "fullscreen") {
			notice = this.startFullscreen() ?? notice;
		}
		if (this.host.probe && this.host.isTTY && choice.mode !== "linear") {
			this.probePromise = this.host.probe(this.options.capabilitiesPath ?? terminalCapabilitiesPath());
		}
		return notice;
	}

	/** The startup probe's answer, once it has one. */
	capabilities(): Promise<ProbedCapabilities> | undefined {
		return this.probePromise;
	}

	/** Where this start's screen choice came from. */
	get source(): ScreenChoice["source"] | undefined {
		return this.choice?.source;
	}

	/** `/screen`, `/screen inline`, `/screen fullscreen`. Returns the line to show and whether it is an error. */
	screenCommand(args: string | undefined): { text: string; error?: boolean } {
		const target = parseScreenArgument(args);
		if (target === undefined) return { text: "Usage: /screen [inline|fullscreen]", error: true };
		if (target === "show") {
			return {
				text:
					this.screen === "linear"
						? "Screen: linear (--screen-reader) · append-only, no motion"
						: `Screen: ${this.screen} · /screen ${this.screen === "inline" ? "fullscreen" : "inline"} to switch`,
			};
		}
		return this.setScreen(target);
	}

	/** Switches between inline and fullscreen and saves the choice. */
	setScreen(target: "inline" | "fullscreen"): { text: string; error?: boolean } {
		if (this.screen === "linear") {
			return {
				text: "Screen-reader output stays linear until Relay restarts without --screen-reader.",
				error: true,
			};
		}
		if (target === "fullscreen" && !this.host.isTTY) {
			return { text: "Fullscreen needs an interactive terminal.", error: true };
		}
		this.host.settings.setFullscreen(target === "fullscreen");
		if (target === this.screen) {
			return { text: `Screen: ${target}` };
		}
		if (target === "inline") {
			this.clearConfirmTimer();
			this.tracker.confirm();
			this.host.exitFullscreen();
			this.screen = "inline";
			return { text: "Screen: inline · output stays in your scrollback" };
		}
		// Asking for it is a fresh start: earlier failures no longer count.
		this.tracker.reset();
		const failure = this.startFullscreen();
		if (failure) return { text: failure, error: true };
		return { text: "Screen: fullscreen · /screen inline to go back" };
	}

	/** `/motion`, `/motion full|reduced|off`. */
	motionCommand(args: string | undefined): { text: string; error?: boolean } {
		const target = parseMotionArgument(args);
		if (target === undefined) return { text: "Usage: /motion [full|reduced|off]", error: true };
		if (target === "show") {
			return { text: `Motion: ${getMotionMode()} · reduced and off freeze the spinner, never timers` };
		}
		if (this.screen === "linear" && target !== "off") {
			return { text: "Screen-reader output keeps motion off.", error: true };
		}
		this.host.settings.setMotion(target);
		setMotionMode(target);
		return { text: `Motion: ${target}` };
	}

	/** A clean exit: a fullscreen start that got this far worked. */
	stop(): void {
		this.clearConfirmTimer();
		if (this.screen === "fullscreen" && this.tracker.state().fullscreenStartPending) {
			this.tracker.confirm();
		}
	}

	/** Enters fullscreen; on a throw, falls back to inline and returns the one line that says so. */
	private startFullscreen(): string | undefined {
		this.tracker.begin();
		try {
			this.host.enterFullscreen();
		} catch {
			const reverted = this.tracker.fail();
			try {
				this.host.exitFullscreen();
			} catch {
				// already inline
			}
			this.screen = "inline";
			if (reverted) {
				this.host.settings.setFullscreen(false);
				this.tracker.reset();
				return FULLSCREEN_REVERTED_NOTICE;
			}
			return "Fullscreen did not start, so this session is inline.";
		}
		this.screen = "fullscreen";
		this.clearConfirmTimer();
		this.confirmTimer = setTimeout(() => {
			this.confirmTimer = undefined;
			if (this.screen === "fullscreen") this.tracker.confirm();
		}, this.options.confirmMs ?? FULLSCREEN_CONFIRM_MS);
		this.confirmTimer.unref?.();
		return undefined;
	}

	private clearConfirmTimer(): void {
		if (this.confirmTimer) {
			clearTimeout(this.confirmTimer);
			this.confirmTimer = undefined;
		}
	}
}
