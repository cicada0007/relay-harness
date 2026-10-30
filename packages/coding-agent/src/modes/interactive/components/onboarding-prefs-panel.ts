/**
 * The "your rules" screen (O08): the rules, budget, notifications and look Relay will work by, written to
 * .relay/config.toml, then the anonymous counts' one notice with its one choice. Two parts, one screen:
 *
 * - rules: b toggles the bell, d the desktop notification, m cycles motion (full, reduced, off); enter saves;
 * - the notice: 1 or enter shares (the default; telemetry stays opt-out, decision 6), 2 doesn't.
 *
 * esc goes back a step; ctrl+c leaves. The panel only renders and reports; the flow (interactive-mode) saves.
 */

import { type Component, Container, type Focusable, getKeybindings } from "@relay/tui";
import {
	choiceBox,
	firstRunKeys,
	ink,
	rulesRows,
	savedRow,
	TELEMETRY_CHOICES,
	telemetryRows,
} from "../onboarding-canvas.js";
import {
	type FirstRunPrefs,
	nextMotion,
	RULES_ALLOWED,
	RULES_NEVER,
	TASK_FIVE_HOUR_PCT,
	WEEKLY_RESERVE_PCT,
} from "../onboarding-prefs.js";

export type PrefsStage = "rules" | "saving" | "telemetry";

export interface OnboardingPrefsPanelOptions {
	header: Component;
	repoName: string;
	prefs: FirstRunPrefs;
	/** Whether the counts are on at all; off (DO_NOT_TRACK and the like), there is no notice and no question. */
	askTelemetry: boolean;
	onSave: (prefs: FirstRunPrefs) => Promise<string>;
	onTelemetry: (share: boolean) => void;
	onBack: () => void;
	requestRender: () => void;
	/** The terminal's height: under 34 rows the rules fold to one line each, and the notice shows on its own. */
	getRows?: () => number;
}

export class OnboardingPrefsPanel extends Container implements Focusable {
	focused = false;
	private stage: PrefsStage = "rules";
	private saved: string | undefined;
	private selected = 0;
	private readonly prefs: FirstRunPrefs;

	constructor(private readonly options: OnboardingPrefsPanelOptions) {
		super();
		this.prefs = { ...options.prefs };
		this.addChild(options.header);
		this.addChild({ invalidate() {}, render: (width: number) => this.body(width) });
	}

	getStage(): PrefsStage {
		return this.stage;
	}

	getPrefs(): FirstRunPrefs {
		return { ...this.prefs };
	}

	/** The keys row's words, for the screen's last row. */
	keys(): string {
		if (this.stage === "rules") {
			return "enter save · b bell · d desktop · m motion · esc back · ctrl+c quit (nothing half-done is kept)";
		}
		return firstRunKeys(true, "choose");
	}

	/** Whether the file was kept as it was, not written. */
	isKept(): boolean {
		return this.saved?.startsWith("Kept") === true;
	}

	private body(width: number): string[] {
		const compact = (this.options.getRows?.() ?? 40) < 34;
		let rules = rulesRows({
			repoName: this.options.repoName,
			allowed: RULES_ALLOWED,
			never: RULES_NEVER,
			taskPct: TASK_FIVE_HOUR_PCT,
			weekPct: WEEKLY_RESERVE_PCT,
			bell: this.prefs.bell,
			desktop: this.prefs.desktop,
			motion: this.prefs.motion,
		});
		// A short terminal keeps one blank row between groups, not the canvas's room beside the pairing code.
		if (compact) rules = rules.filter((row, index) => row !== "" || (index > 0 && rules[index - 1] !== ""));
		const lines = [...rules];
		if (this.stage === "rules") return lines;
		if (this.stage === "saving") return [...lines, `  ${ink.dim("Saving…")}`];
		if (this.saved) {
			lines.push(
				this.saved.startsWith("Not saved") ? `${ink.red("✗")} ${ink.text(this.saved)}` : savedRow(this.isKept()),
			);
		}
		lines.push(...telemetryRows());
		lines.push(...choiceBox(width, { choices: TELEMETRY_CHOICES, selected: this.selected, focused: true, gap: 6 }));
		return lines;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (this.stage === "saving") return;
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.stage === "telemetry") {
				this.stage = "rules";
				return;
			}
			this.options.onBack();
			return;
		}
		if (this.stage === "rules") {
			if (data === "b" || data === "B") this.prefs.bell = !this.prefs.bell;
			else if (data === "d" || data === "D") this.prefs.desktop = !this.prefs.desktop;
			else if (data === "m" || data === "M") this.prefs.motion = nextMotion(this.prefs.motion);
			else if (kb.matches(data, "tui.select.confirm") || data === "s" || data === "S") void this.save();
			return;
		}
		if (kb.matches(data, "tui.select.up")) this.selected = 0;
		else if (kb.matches(data, "tui.select.down")) this.selected = 1;
		else if (data === "1") this.options.onTelemetry(true);
		else if (data === "2") this.options.onTelemetry(false);
		// s: no answer, so the default stands (decision 6: telemetry stays opt-out).
		else if (data === "s" || data === "S") this.options.onTelemetry(true);
		else if (kb.matches(data, "tui.select.confirm")) this.options.onTelemetry(this.selected === 0);
	}

	private async save(): Promise<void> {
		this.stage = "saving";
		try {
			this.saved = await this.options.onSave(this.getPrefs());
		} catch (error) {
			this.saved = `Not saved: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (!this.options.askTelemetry) {
			this.options.onTelemetry(true);
			return;
		}
		this.stage = "telemetry";
		this.options.requestRender();
	}
}
