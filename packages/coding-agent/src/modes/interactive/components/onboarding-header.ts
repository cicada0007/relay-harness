/**
 * The top of every first-run screen (O03): on a fresh first run's first screen, the welcome banner (the capsule, 15
 * frames at 10 a second, any key skips it, settled after 1.5 s) with "Welcome to Relay" and what Relay does; then, on
 * every screen, the four-stage stepper with what is left on the right.
 *
 * The banner is never drawn on a resume or after the first stage, and gives way on a short terminal: under 34 rows the
 * capsule goes, under 26 the welcome folds into one line, so 80×24 still shows the sign-in in full.
 */

import { type Component, visibleWidth, wrapTextWithAnsi } from "@relay/tui";
import { stepperNote, stepperRow, welcomeBanner, welcomeRows } from "../onboarding-canvas.js";
import {
	BANNER_FRAME_MS,
	BANNER_FRAMES,
	type FirstRunStage,
	type MotionMode,
	shortWelcomeLine,
} from "../onboarding-stepper.js";
import { theme } from "../theme/theme.js";

export interface OnboardingHeaderOptions {
	version: string;
	/** The stage the screen is on. */
	getStage: () => FirstRunStage;
	/** In place of the time left: "your rules", "Setup done in 2m 10s". */
	getNote?: () => string | undefined;
	/** A line of keys under the stepper, for screens whose own lists say nothing of first run's keys. */
	getHint?: () => string | undefined;
	/** A fresh first run (not a resume): the banner plays on its first screen. */
	showBanner: boolean;
	motion: MotionMode;
	getRows?: () => number;
	requestRender: () => void;
}

export class OnboardingHeaderComponent implements Component {
	private frame = 0;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly options: OnboardingHeaderOptions) {
		if (options.showBanner && options.motion === "full") {
			this.timer = setInterval(() => {
				this.frame += 1;
				if (this.frame >= BANNER_FRAMES - 1) this.settle();
				options.requestRender();
			}, BANNER_FRAME_MS);
			this.timer.unref?.();
		} else {
			this.frame = BANNER_FRAMES - 1;
		}
	}

	/** Any key: the banner settles at once. */
	skipBanner(): void {
		if (this.frame >= BANNER_FRAMES - 1) return;
		this.settle();
		this.options.requestRender();
	}

	/** Whether the banner is still playing. */
	isPlaying(): boolean {
		if (this.timer !== undefined && this.options.getStage() !== 0) this.settle();
		return this.timer !== undefined;
	}

	dispose(): void {
		this.settle();
	}

	private settle(): void {
		this.frame = BANNER_FRAMES - 1;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	invalidate(): void {}

	getRowCount(width: number): number {
		return this.render(width).length;
	}

	render(width: number): string[] {
		const safe = Math.max(20, width);
		const rows = this.options.getRows?.() ?? 40;
		const stage = this.options.getStage();
		const lines: string[] = [];
		const playing = this.options.motion === "full" && this.frame < BANNER_FRAMES - 1;
		if (this.options.showBanner && stage === 0) {
			// As drawn (O03): the capsule on its grid of dots, "Welcome to Relay", what Relay does. A short terminal keeps
			// the words: under 34 rows the banner goes, under 26 the welcome folds into one line.
			if (rows >= 34) lines.push(...welcomeBanner(playing ? this.frame : BANNER_FRAMES, this.options.motion), "");
			if (rows >= 26) {
				lines.push(...welcomeRows(this.options.version, playing));
			} else {
				lines.push(
					...wrapTextWithAnsi(
						`  ${theme.bold(theme.fg("text", "Welcome to Relay"))}${theme.fg("muted", ` · relay ${this.options.version} · first run`)}`,
						safe,
					),
				);
				lines.push(...wrapTextWithAnsi(`  ${theme.fg("muted", shortWelcomeLine(true))}`, safe));
			}
			lines.push("");
		}
		lines.push(...this.stepperLines(stage, safe));
		const hint = this.options.getHint?.();
		if (hint) lines.push(...wrapTextWithAnsi(`  ${theme.fg("muted", hint)}`, safe));
		lines.push("");
		return lines;
	}

	private stepperLines(stage: FirstRunStage, width: number): string[] {
		const row = stepperRow(stage, this.options.getNote?.() ?? stepperNote(stage));
		if (visibleWidth(row) <= width) return [row];
		return wrapTextWithAnsi(row, width);
	}
}
