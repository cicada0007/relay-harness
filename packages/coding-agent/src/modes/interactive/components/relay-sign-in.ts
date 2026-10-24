/**
 * The sign-in screen behind `/account login`.
 *
 * It renders a state and emits actions. It owns no timer, no promise and no
 * network call — the driver does. That is what keeps a fifteen-minute poll out
 * of a UI component, and what makes every screen below testable without a
 * terminal.
 */

import { type Component, Container, type Focusable, getKeybindings, Spacer, Text } from "@relay/tui";
import type { SignInProvider } from "../../../core/relay-account/device-login.js";
import type { ClipboardTarget } from "../../../utils/clipboard.js";
import { describeCodeCopy } from "../../../utils/device-code-clipboard.js";
import { RELAY_CODE_REQUEST } from "../relay-sign-in-flow.js";
import { theme } from "../theme/theme.js";
import { keyHint, rawKeyHint } from "./keybinding-hints.js";
import { getMenuListLayout, MenuList, MenuPanel, MenuRow, type MenuViewportProvider } from "./menu-panel.js";

export type RelaySignInState =
	| { phase: "idle" }
	| { phase: "starting" }
	| {
			phase: "waiting";
			userCode: string;
			/** The short page, the one shown. */
			verificationUri: string;
			/** The page with the code filled in, when the server sent one: opened, never shown. */
			verificationUriComplete?: string;
			secondsRemaining: number;
			/** Where a copy of the code went, once it is on the clipboard. */
			codeCopied?: ClipboardTarget;
	  }
	| { phase: "linked"; account: string | null; producerId: string }
	/** `codeEnded`: the code expired or was declined, and a new one is one keypress away (PLAN §8). */
	| { phase: "failed"; message: string; codeEnded?: "expired" | "denied" };

export type RelaySignInAction = "sign-in" | "open-browser" | "cancel" | "skip" | "continue";

/** One way in on the first screen: what it is called, the key that picks it, and what the site is told. */
export interface SignInWay {
	provider: SignInProvider;
	label: string;
	key: string;
}

/**
 * The four ways in (D-81, amended 24 Oct 2026), in the founder's order and with the founder's keys: GitHub, Google,
 * Agent ID and an email sign-in link. Each opens the same device sign-in; the site shows the chosen one first.
 */
export const SIGN_IN_WAYS: readonly SignInWay[] = [
	{ provider: "github", label: "GitHub", key: "g" },
	{ provider: "google", label: "Google", key: "G" },
	{ provider: "agentid", label: "Agent ID", key: "a" },
	{ provider: "email", label: "email", key: "e" },
];

/** The first screen's title when it is the first thing Relay shows (D-81). */
export const SIGN_IN_FIRST_TITLE = "Welcome to Relay. Sign in to start, free:";

export interface RelaySignInOptions {
	header?: Component;
	getHeaderRows?: () => number;
	getRows?: () => number;
	/** False where no browser can be used (SSH, CI, no display): "Open the page again" is not offered. */
	openBrowser?: boolean;
	/** In place of the line under the title, where the screen is a step of something else (first run). */
	subtitle?: string;
	/** The skip hint names Esc alone: in first run the interrupt key leaves the whole setup part-way instead. */
	escapeOnlyHint?: boolean;
	/** In place of "Sign in to Relay" (first run's "Your Relay account"). */
	title?: string;
	/** In place of the privacy line on the first screen. */
	idleLines?: readonly string[];
	/** The first screen's two choices, in place of "Sign in with GitHub" and "Not now". */
	idleChoices?: { signIn: string; skip: string };
	/**
	 * The ways in, one row each with its key, in place of the two choices (D-81): the row or the key starts the sign-in
	 * with that provider, and Esc is "not now". A failed sign-in tries the same way again.
	 */
	ways?: readonly SignInWay[];
	/**
	 * The waiting screen in one line, as first run draws it: "Opened your browser · or use code RLAY-7Q2K at
	 * relayevals.com/device" (or, with no browser here, where to open it on another device).
	 */
	compactWaiting?: boolean;
}

interface Choice {
	label: string;
	action: RelaySignInAction;
	/** The way in a sign-in row starts with. */
	provider?: SignInProvider;
	/** Its key, shown on the right. */
	key?: string;
}

const RESERVED_BASE_ROWS = 7;

function choicesFor(
	state: RelaySignInState,
	openBrowser = true,
	idleChoices: { signIn: string; skip: string } = { signIn: "Sign in with GitHub", skip: "Not now" },
	ways?: readonly SignInWay[],
): Choice[] {
	switch (state.phase) {
		case "idle":
			if (ways && ways.length > 0) {
				return ways.map((way) => ({ label: way.label, action: "sign-in", provider: way.provider, key: way.key }));
			}
			return [
				{ label: idleChoices.signIn, action: "sign-in" },
				{ label: idleChoices.skip, action: "skip" },
			];
		case "starting":
			return [{ label: "Cancel", action: "cancel" }];
		case "waiting":
			return openBrowser
				? [
						{ label: "Open the page again", action: "open-browser" },
						{ label: "Cancel", action: "cancel" },
					]
				: [{ label: "Cancel", action: "cancel" }];
		case "linked":
			// "Sign in again" is the way out of a token the server has since revoked.
			// Without it, reopening this screen on an already-linked machine offers
			// nothing but Continue, and a machine whose token is dead would have no
			// route back at all. Second, not first: the common case is somebody
			// confirming who they are and moving on.
			return [
				{ label: "Continue", action: "continue" },
				{ label: "Sign in again", action: "sign-in" },
			];
		case "failed":
			return [
				{ label: state.codeEnded ? "Get a new code" : "Try again", action: "sign-in" },
				{ label: "Not now", action: "skip" },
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
	private readonly openBrowser: boolean;
	private readonly idleLines: readonly string[] | undefined;
	private readonly idleChoices: { signIn: string; skip: string } | undefined;
	private readonly ways: readonly SignInWay[] | undefined;
	private readonly compactWaiting: boolean;
	private listLayout = getMenuListLayout({
		preferredVisibleItems: 2,
		reservedRows: RESERVED_BASE_ROWS,
		comfortableItemRows: 1,
		compactItemRows: 1,
	});

	constructor(
		initial: RelaySignInState,
		private readonly onAction: (action: RelaySignInAction, provider?: SignInProvider) => void,
		options: RelaySignInOptions = {},
	) {
		super();
		this.state = initial;
		this.openBrowser = options.openBrowser ?? true;
		this.idleLines = options.idleLines;
		this.idleChoices = options.idleChoices;
		this.ways = options.ways;
		this.compactWaiting = options.compactWaiting === true;
		this.viewport = { getRows: options.getRows };
		this.getHeaderRows = options.header ? (options.getHeaderRows ?? (() => 0)) : () => 0;

		this.panel = new MenuPanel({
			title: options.title ?? "Sign in to Relay",
			// D-71: free, and asked for once this machine has done $20 of work.
			subtitle: options.subtitle ?? "Free. Required after $20 of model spend on this machine.",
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
				`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", options.ways ? "not now" : "skip", { primaryOnly: options.escapeOnlyHint === true })}`,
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
				return this.idleLines
					? this.idleLines.map((line) => theme.fg("muted", line))
					: [
							theme.fg(
								"muted",
								"Signing in reports what each session costs to your account: counts and money, never your code.",
							),
						];
			case "starting":
				return [theme.fg("muted", "Contacting the sign-in service…")];
			case "waiting": {
				if (this.compactWaiting) {
					const page = state.verificationUri.replace(/^https?:\/\//u, "");
					const code = theme.bold(theme.fg("accent", state.userCode));
					return [
						this.openBrowser
							? `${theme.fg("text", "Opened your browser")}${theme.fg("muted", " · or use code ")}${code}${theme.fg("muted", ` at ${page}`)}`
							: `${theme.fg("text", `Open ${page} on any device`)}${theme.fg("muted", " and enter ")}${code}`,
						...(state.codeCopied ? [theme.fg("success", describeCodeCopy(state.codeCopied))] : []),
						theme.fg("muted", `Waiting for you to approve it · ${formatRemaining(state.secondsRemaining)} left`),
					];
				}
				// The code is its own emphasised line, under the short page a person types on
				// another device. The page opened here may carry the code; it is never shown.
				return [
					`${theme.fg("muted", "Open        ")}${theme.fg("text", state.verificationUri)}${this.openBrowser ? "" : theme.fg("muted", "  on any device")}`,
					`${theme.fg("muted", "Enter code  ")}${theme.bold(theme.fg("accent", state.userCode))}`,
					...(state.codeCopied
						? [`${" ".repeat(12)}${theme.fg("success", describeCodeCopy(state.codeCopied))}`]
						: []),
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
				return state.codeEnded
					? [
							theme.fg("warning", state.message),
							theme.fg("muted", RELAY_CODE_REQUEST),
							rawKeyHint("r", "new code"),
						]
					: [theme.fg("warning", state.message)];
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
			preferredVisibleItems: Math.max(
				1,
				choicesFor(this.state, this.openBrowser, this.idleChoices, this.ways).length,
			),
			totalItems: choicesFor(this.state, this.openBrowser, this.idleChoices, this.ways).length,
			reservedRows: RESERVED_BASE_ROWS + this.bodyLines().length + this.getHeaderRows(),
			comfortableItemRows: 1,
			compactItemRows: 1,
		});
	}

	private updateList(): void {
		this.listContainer.clear();
		for (const [index, choice] of choicesFor(this.state, this.openBrowser, this.idleChoices, this.ways).entries()) {
			this.listContainer.addChild(
				new MenuRow({
					primary: choice.label,
					...(choice.key ? { meta: choice.key } : {}),
					selected: index === this.selectedIndex,
				}),
			);
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const choices = choicesFor(this.state, this.openBrowser, this.idleChoices, this.ways);
		// One key for a new code once the last one expired or was declined.
		if ((keyData === "r" || keyData === "R") && this.state.phase === "failed" && this.state.codeEnded) {
			this.onAction("sign-in");
			return;
		}
		// A way's own key picks it on the first screen (g GitHub, G Google, a Agent ID, e email).
		if (this.state.phase === "idle") {
			const way = this.ways?.find((candidate) => candidate.key === keyData);
			if (way) {
				this.onAction("sign-in", way.provider);
				return;
			}
		}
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
			if (choice) this.onAction(choice.action, choice.provider);
			return;
		}
		if (kb.matches(keyData, "tui.select.cancel")) {
			// Escape does the optional thing on a screen that is explicitly optional:
			// stop a poll in flight, otherwise close the screen.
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
