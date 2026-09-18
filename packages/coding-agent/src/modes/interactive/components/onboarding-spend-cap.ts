/**
 * First run's spend-cap step: one question, a default, Enter accepts (PLAN F1 and §9).
 *
 * "Spend cap: $25 per task, $100 per day on your provider account." The answer goes to policies.json through
 * core/queue/policy.ts; this component only asks, and shows what the caller says was wrong with an answer.
 */

import { DEFAULT_TURN_BUDGET } from "@relay/supervisor";
import { type Component, Container, type Focusable, getKeybindings, Spacer, Text } from "@relay/tui";
import { describeSpendCap, type SpendCap } from "../onboarding-steps.js";
import { theme } from "../theme/theme.js";
import { keyHint } from "./keybinding-hints.js";
import { MenuPanel, MenuSearchInput } from "./menu-panel.js";

export interface OnboardingSpendCapOptions {
	header?: Component;
}

export class OnboardingSpendCapComponent extends Container implements Focusable {
	private readonly input = new MenuSearchInput("Enter to accept");
	private readonly question = new Text("", 1, 0);
	private readonly problem = new Text("", 1, 0);
	private proposed: SpendCap | undefined;
	private _focused = false;

	constructor(
		private readonly onAnswer: (answer: string) => void,
		private readonly onCancel: () => void,
		options: OnboardingSpendCapOptions = {},
	) {
		super();
		const panel = new MenuPanel({
			title: "Set a spend cap",
			subtitle: "Model spend on your provider account, across every queue on this machine.",
		});
		this.addChild(panel);
		if (options.header) {
			panel.addChild(options.header);
			panel.addChild(new Spacer(1));
		}
		panel.addChild(this.question);
		panel.addChild(
			new Text(
				theme.fg(
					"muted",
					`Enter to accept, or type new values: two amounts such as 10 50, or none. A task still stops at ${DEFAULT_TURN_BUDGET} turns if that comes first.`,
				),
				1,
				0,
			),
		);
		panel.addChild(new Spacer(1));
		panel.addChild(this.input);
		panel.addChild(this.problem);
		panel.addChild(new Spacer(1));
		panel.addChild(
			// Esc only: the interrupt key leaves first run part-way, which is not "not now".
			new Text(
				`${keyHint("tui.select.confirm", "accept")}  ${keyHint("tui.select.cancel", "not now", { primaryOnly: true })}`,
				1,
				0,
			),
		);
		// Enter before the proposal is known would accept a default nobody has seen.
		this.input.onSubmit = (value) => {
			if (this.proposed) this.onAnswer(value);
		};
		this.drawQuestion();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	/** The cap Enter accepts: policies.json's own where it has one, else PLAN F1's. */
	setProposed(cap: SpendCap): void {
		this.proposed = cap;
		this.drawQuestion();
	}

	/** Why the last answer was not saved: it could not be read, or the file could not be written. */
	showProblem(message: string): void {
		this.problem.setText(theme.fg("error", message));
	}

	/** The answer line, for the step's back key to leave alone while its cursor is not at the start. */
	getInput(): MenuSearchInput {
		return this.input;
	}

	private drawQuestion(): void {
		this.question.setText(
			this.proposed
				? `${theme.fg("text", `Spend cap: ${describeSpendCap(this.proposed)} on your provider account.`)}`
				: theme.fg("muted", "Reading the spend caps already set on this machine…"),
		);
	}

	handleInput(keyData: string): void {
		if (getKeybindings().matches(keyData, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		this.problem.setText("");
		this.input.handleInput(keyData);
	}
}
