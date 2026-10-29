/**
 * The top of every first-run screen (O03): on a fresh first run's first screen, the welcome banner (the capsule, 15
 * frames at 10 a second, any key skips it, settled after 1.5 s) with "Welcome to Relay" and what Relay does; then, on
 * every screen, the four-stage stepper with what is left on the right.
 *
 * The banner is never drawn on a resume or after the first stage, and gives way on a short terminal: under 34 rows the
 * capsule goes, under 26 the welcome folds into one line, so 80×24 still shows the sign-in in full.
 */

import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@relay/tui";
import {
	BANNER_FRAME_MS,
	BANNER_FRAMES,
	bannerFrame,
	type FirstRunStage,
	formatStepper,
	type MotionMode,
	WELCOME_LINES,
	welcomeSubline,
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
		if (this.options.showBanner && stage === 0) {
			if (rows >= 34) {
				for (const row of bannerFrame(this.frame, this.options.motion)) {
					lines.push(theme.fg("accent", truncateToWidth(row, safe)));
				}
				lines.push("");
			}
			if (rows >= 26) {
				lines.push(theme.bold(theme.fg("text", "Welcome to Relay")));
				lines.push(theme.fg("dim", welcomeSubline(this.options.version, this.options.motion, this.frame)));
				lines.push("");
				for (const line of WELCOME_LINES) lines.push(...wrapTextWithAnsi(theme.fg("text", line), safe));
			} else {
				lines.push(
					...wrapTextWithAnsi(
						`${theme.bold(theme.fg("text", "Welcome to Relay"))}${theme.fg("dim", ` · relay ${this.options.version} · first run`)}`,
						safe,
					),
				);
				lines.push(
					...wrapTextWithAnsi(
						theme.fg(
							"muted",
							"Give it a task: it runs claude and codex, proves the result with your tests, and opens a PR.",
						),
						safe,
					),
				);
			}
			lines.push("");
		}
		lines.push(...this.stepperLines(stage, safe));
		const hint = this.options.getHint?.();
		if (hint) lines.push(...wrapTextWithAnsi(theme.fg("dim", hint), safe));
		lines.push("");
		return lines;
	}

	private stepperLines(stage: FirstRunStage, width: number): string[] {
		const stepper = formatStepper(stage, this.options.getNote?.());
		const stages = stepper.parts
			.map((part) => {
				const text = `${part.mark} ${part.label}`;
				if (part.mark === "✓") return theme.fg("success", text);
				if (part.mark === "●") return theme.bold(theme.fg("accent", text));
				return theme.fg("dim", text);
			})
			.join("   ");
		const note = theme.fg("muted", stepper.note);
		const gap = width - visibleWidth(stages) - visibleWidth(note);
		if (gap >= 4) return [`${stages}${" ".repeat(gap)}${note}`];
		return [...wrapTextWithAnsi(stages, width), note];
	}
}
