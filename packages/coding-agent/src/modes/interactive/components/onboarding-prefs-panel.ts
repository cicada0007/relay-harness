/**
 * The "your rules" screen (O08): the rules, budget, notifications and look Relay will work by, written to
 * .relay/config.toml, then the anonymous counts' one notice with its one choice. Two parts, one screen:
 *
 * - rules: b toggles the bell, d the desktop notification, m cycles motion (full, reduced, off); enter saves;
 * - the notice: 1 or enter shares (the default; telemetry stays opt-out, decision 6), 2 doesn't.
 *
 * esc goes back a step; ctrl+c leaves. The panel only renders and reports; the flow (interactive-mode) saves.
 */

import { type Component, Container, type Focusable, getKeybindings, wrapTextWithAnsi } from "@relay/tui";
import {
	type FirstRunPrefs,
	formatRules,
	nextMotion,
	TELEMETRY_CHOICES,
	TELEMETRY_NOTHING_YET,
	TELEMETRY_QUESTION,
	TELEMETRY_SENT_ONLY,
} from "../onboarding-prefs.js";
import { theme } from "../theme/theme.js";
import { MenuPanel } from "./menu-panel.js";
import { wrapHanging, wrapKeys, wrapRow } from "./onboarding-wrap.js";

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
		const panel = new MenuPanel({ title: "" });
		this.addChild(panel);
		panel.addChild(options.header);
		panel.addChild({ invalidate() {}, render: (width: number) => this.body(width) });
	}

	getStage(): PrefsStage {
		return this.stage;
	}

	getPrefs(): FirstRunPrefs {
		return { ...this.prefs };
	}

	private body(width: number): string[] {
		const lines: string[] = [];
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		wrap(
			`${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", `Your rules for ${this.options.repoName}.`))} ${theme.fg("muted", "Safe defaults; change any line now, or later in .relay/config.toml.")}`,
		);
		lines.push("");
		const compact = (this.options.getRows?.() ?? 40) < 34;
		// Short terminal, at the notice: the rules were just read and saved, so the notice has the screen.
		if (!(compact && this.stage === "telemetry")) {
			for (const row of formatRules(this.prefs)) {
				const shown = compact ? row.lines.filter((_, index) => index === 0 || row.label === "Tell me") : row.lines;
				for (const [index, text] of shown.entries()) {
					const label = index === 0 ? theme.fg("text", row.label.padEnd(10)) : " ".repeat(10);
					lines.push(...wrapHanging(`  ${label}${theme.fg(index === 0 ? "text" : "muted", text)}`, width, 12));
				}
				if (!compact) lines.push("");
			}
			if (compact) lines.push("");
		}
		if (this.stage === "rules") {
			lines.push(
				...wrapKeys(
					"enter save · b bell · d desktop · m motion · esc back · ctrl+c quit (nothing half-done is kept)",
					width,
					(line) => theme.fg("dim", line),
				),
			);
			return lines;
		}
		if (this.stage === "saving") {
			lines.push(theme.fg("muted", "Saving…"));
			return lines;
		}
		if (this.saved) {
			wrap(`${theme.fg("success", "✓")} ${theme.fg("text", this.saved)}`);
			lines.push("");
		}
		wrap(
			`${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", TELEMETRY_QUESTION))}   ${theme.fg("muted", TELEMETRY_NOTHING_YET)}`,
		);
		lines.push("");
		for (const [index, text] of TELEMETRY_SENT_ONLY.entries()) {
			lines.push(
				...wrapHanging(
					`  ${index === 0 ? theme.fg("text", "Sent only".padEnd(12)) : " ".repeat(12)}${theme.fg("muted", text)}`,
					width,
					14,
				),
			);
		}
		lines.push("");
		for (const [index, choice] of TELEMETRY_CHOICES.entries()) {
			const selected = index === this.selected;
			const label = `${index + 1}. ${choice.label}`.padEnd(34);
			lines.push(
				...wrapRow(
					`${selected ? theme.fg("accent", "❯ ") : "  "}${selected ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label)}`,
					choice.detail,
					width,
					36,
					(text) => theme.fg("muted", text),
				),
			);
		}
		lines.push("");
		lines.push(
			...wrapKeys("enter choose · esc back · ctrl+c quit (nothing half-done is kept)", width, (line) =>
				theme.fg("dim", line),
			),
		);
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
