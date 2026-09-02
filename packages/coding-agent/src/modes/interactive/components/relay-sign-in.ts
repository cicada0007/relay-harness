/**
 * The sign-in step.
 *
 * It renders a state and emits actions. It owns no timer, no promise and no
 * network call — the flow drives it. That is what keeps a fifteen-minute poll out
 * of a UI component, and what makes every screen below testable without a
 * terminal.
 */

import { type Component, Container, type Focusable, getKeybindings, Spacer, Text } from "@relay/tui";
import { theme } from "../theme/theme.js";
import { keyHint, rawKeyHint } from "./keybinding-hints.js";
import { getMenuListLayout, MenuList, MenuPanel, MenuRow, type MenuViewportProvider } from "./menu-panel.js";

export type RelaySignInState =
	| { phase: "idle" }
	| { phase: "starting" }
	| { phase: "waiting"; userCode: string; verificationUri: string; secondsRemaining: number }
	| { phase: "linked"; account: string | null; producerId: string }
	| { phase: "failed"; message: string };

export type RelaySignInAction = "sign-in" | "open-browser" | "cancel" | "skip" | "continue";

export interface RelaySignInOptions {
	header?: Component;
	getHeaderRows?: () => number;
	getRows?: () => number;
}

interface Choice {
	label: string;
	action: RelaySignInAction;
}

const RESERVED_BASE_ROWS = 7;

function choicesFor(state: RelaySignInState): Choice[] {
	switch (state.phase) {
		case "idle":
			return [
				{ label: "Sign in with GitHub", action: "sign-in" },
				{ label: "Skip for now", action: "skip" },
			];
		case "starting":
			return [{ label: "Cancel", action: "cancel" }];
		case "waiting":
			return [
				{ label: "Open the page again", action: "open-browser" },
				{ label: "Cancel", action: "cancel" },
			];
		case "linked":
			// "Sign in again" is the way out of a token the server has since revoked.
			// Without it, reopening this screen on an already-linked machine offers
			// nothing but Continue — and a machine whose token is dead would have no
			// route back at all, which is the exact dead end this screen was reachable
			// from before /relay existed. Second, not first: the common case is
			// somebody confirming who they are and moving on.
			return [
				{ label: "Continue", action: "continue" },
				{ label: "Sign in again", action: "sign-in" },
			];
		case "failed":
			return [
				{ label: "Try again", action: "sign-in" },
				{ label: "Skip for now", action: "skip" },
			];
	}
}

export class RelaySignInComponent extends Container implements Focusable {
	focused = false;
	private state: RelaySignInState;
	private selectedIndex = 0;
	private readonly panel: MenuPanel;
	private readonly bodyContainer: Container;
	private readonly listContainer: Container;
	private readonly viewport: MenuViewportProvider;
	private readonly getHeaderRows: () => number;
	private listLayout = getMenuListLayout({
		preferredVisibleItems: 2,
		reservedRows: RESERVED_BASE_ROWS,
		comfortableItemRows: 1,
		compactItemRows: 1,
	});

	constructor(
		initial: RelaySignInState,
		private readonly onAction: (action: RelaySignInAction) => void,
		options: RelaySignInOptions = {},
	) {
		super();
		this.state = initial;
		this.viewport = { getRows: options.getRows };
		this.getHeaderRows = options.header ? (options.getHeaderRows ?? (() => 0)) : () => 0;

		this.panel = new MenuPanel({
			title: "Sign in to Relay",
			subtitle: "Links this machine to your account. Relay works without it.",
		});
		this.addChild(this.panel);
		if (options.header) this.panel.addChild(options.header);

		this.bodyContainer = new Container();
		this.panel.addChild(this.bodyContainer);
		this.panel.addChild(new Spacer(1));
		this.listContainer = new MenuList({ compact: true });
		this.panel.addChild(this.listContainer);
		this.panel.addChild(new Spacer(1));
		this.panel.addChild(
			new Text(
				`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", "skip")}`,
				1,
				0,
			),
		);

		this.setState(initial);
	}

	getState(): RelaySignInState {
		return this.state;
	}

	setState(state: RelaySignInState): void {
		const phaseChanged = state.phase !== this.state.phase;
		this.state = state;
		if (phaseChanged) this.selectedIndex = 0;
		this.rebuild();
	}

	private rebuild(): void {
		this.bodyContainer.clear();
		for (const line of this.bodyLines()) this.bodyContainer.addChild(new Text(line, 1, 0));
		this.updateList();
	}

	private bodyLines(): string[] {
		const state = this.state;
		switch (state.phase) {
			case "idle":
				return [theme.fg("muted", "Sign in so this machine is yours — teams and plans attach to it later.")];
			case "starting":
				return [theme.fg("muted", "Contacting the sign-in service…")];
			case "waiting": {
				// The code is its own emphasised line. There is deliberately no prefilled
				// link: a URL carrying the code is a URL an attacker can mail to someone.
				return [
					`${theme.fg("muted", "Open        ")}${theme.fg("text", state.verificationUri)}`,
					`${theme.fg("muted", "Enter code  ")}${theme.bold(theme.fg("accent", state.userCode))}`,
					"",
					theme.fg(
						"muted",
						`Waiting for approval in your browser — ${formatRemaining(state.secondsRemaining)} left`,
					),
				];
			}
			case "linked": {
				const who = state.account ? `@${state.account}` : "this machine";
				return [
					`${theme.fg("success", "✓ ")}${theme.fg("text", `Signed in as ${who}`)}`,
					`${theme.fg("muted", "Machine     ")}${theme.fg("text", abbreviate(state.producerId))}`,
				];
			}
			case "failed":
				return [theme.fg("warning", state.message)];
		}
	}

	override render(width: number): string[] {
		const previous = this.listLayout;
		this.updateLayout();
		if (this.listLayout.compact !== previous.compact || this.listLayout.visibleItems !== previous.visibleItems) {
			this.updateList();
		}
		return super.render(width);
	}

	private updateLayout(): void {
		this.listLayout = getMenuListLayout({
			getRows: this.viewport.getRows,
			preferredVisibleItems: Math.max(1, choicesFor(this.state).length),
			totalItems: choicesFor(this.state).length,
			reservedRows: RESERVED_BASE_ROWS + this.bodyLines().length + this.getHeaderRows(),
			comfortableItemRows: 1,
			compactItemRows: 1,
		});
	}

	private updateList(): void {
		this.listContainer.clear();
		for (const [index, choice] of choicesFor(this.state).entries()) {
			this.listContainer.addChild(new MenuRow({ primary: choice.label, selected: index === this.selectedIndex }));
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const choices = choicesFor(this.state);
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.updateList();
			return;
		}
		if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(choices.length - 1, this.selectedIndex + 1);
			this.updateList();
			return;
		}
		if (kb.matches(keyData, "tui.select.confirm")) {
			const choice = choices[this.selectedIndex];
			if (choice) this.onAction(choice.action);
			return;
		}
		if (kb.matches(keyData, "tui.select.cancel")) {
			// Escape does the optional thing on a step that is explicitly optional:
			// stop a poll in flight, otherwise skip the step. It never leaves setup —
			// the next step's escape still does that.
			this.onAction(this.state.phase === "waiting" || this.state.phase === "starting" ? "cancel" : "skip");
		}
	}
}

function formatRemaining(seconds: number): string {
	const safe = Math.max(0, Math.floor(seconds));
	return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

function abbreviate(producerId: string): string {
	const hex = producerId.replace(/^producer:/u, "");
	return hex.length > 16 ? `producer:${hex.slice(0, 8)}…${hex.slice(-4)}` : producerId;
}
