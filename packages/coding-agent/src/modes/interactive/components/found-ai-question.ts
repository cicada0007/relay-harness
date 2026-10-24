/**
 * Connect AI's one question (D-81, amended 24 Oct 2026): "Found Claude Max signed in on this computer. Enter use it ·
 * o other AI". While the computer is still being looked at, one line says so; the caller swaps this for the short list
 * when nothing was found.
 *
 * It renders and reports keys. Using what was found runs the sign-in first run already has (onboarding-menu.ts).
 */

import { type Component, Container, type Focusable, getKeybindings, Spacer, Text } from "@relay/tui";
import { theme } from "../theme/theme.js";
import { MenuPanel } from "./menu-panel.js";

export type FoundAiQuestionState = { phase: "looking" } | { phase: "found"; line: string };

export interface FoundAiQuestionOptions {
	header?: Component;
	title: string;
	subtitle?: string;
	onUse: () => void;
	onOther: () => void;
	onCancel: () => void;
}

export class FoundAiQuestionComponent extends Container implements Focusable {
	focused = false;
	private state: FoundAiQuestionState = { phase: "looking" };
	private readonly body: Container;

	constructor(private readonly options: FoundAiQuestionOptions) {
		super();
		const panel = new MenuPanel({
			title: options.title,
			...(options.subtitle ? { subtitle: options.subtitle } : {}),
		});
		this.addChild(panel);
		if (options.header) panel.addChild(options.header);
		this.body = new Container();
		panel.addChild(this.body);
		this.rebuild();
	}

	getState(): FoundAiQuestionState {
		return this.state;
	}

	setState(state: FoundAiQuestionState): void {
		this.state = state;
		this.rebuild();
	}

	private rebuild(): void {
		this.body.clear();
		if (this.state.phase === "looking") {
			this.body.addChild(new Text(theme.fg("muted", "Looking for an AI on this computer…"), 1, 0));
			return;
		}
		this.body.addChild(new Text(theme.fg("text", this.state.line), 1, 0));
		this.body.addChild(new Spacer(1));
		this.body.addChild(
			new Text(
				`${theme.bold(theme.fg("text", "Enter"))} ${theme.fg("muted", "use it")}   ${theme.bold(theme.fg("text", "o"))} ${theme.fg("muted", "other AI")}`,
				1,
				0,
			),
		);
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.options.onCancel();
			return;
		}
		if (this.state.phase !== "found") return;
		if (kb.matches(keyData, "tui.select.confirm")) {
			this.options.onUse();
			return;
		}
		if (keyData === "o" || keyData === "O") this.options.onOther();
	}
}
