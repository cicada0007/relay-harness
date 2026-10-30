/**
 * SIGNING IN TO RELAY ON FIRST RUN (O03, O04; 30 Oct 2026, "match the canvas exactly").
 *
 * First run's first stage, as drawn: under the welcome, "Press enter to sign in to Relay."; Enter asks relayevals.com
 * for a device code and opens its page, where the person picks GitHub, Google or email; the screen shows the code in
 * its box, "c copy link · enter open again", and how long it has waited. Signed in, the flow goes on to Connect agents
 * and keeps the "✓ Signed in as …" line above it.
 *
 * Signing in is required (decision 9): there is no "s skip" and no "Use without an account" row. The ways in still
 * have their own keys from before (g GitHub, G Google, a Agent ID, e email), for anyone who knows them.
 */

import { type Component, type Focusable, getKeybindings } from "@relay/tui";
import { copyToClipboard } from "../../../utils/clipboard.js";
import { deviceCodeRows, ink, pressEnterRow, signInIntroRows, waitingRow } from "../onboarding-canvas.js";
import type { RelaySignInAction, RelaySignInState } from "./relay-sign-in.js";
import { SIGN_IN_WAYS } from "./relay-sign-in.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** "relayevals.com/device" for "https://relayevals.com/device": the page as a person types it. */
export function shortPage(uri: string): string {
	return uri.replace(/^https?:\/\//u, "").replace(/\/$/u, "");
}

export interface FirstRunSignInOptions {
	header: Component;
	onAction: (action: RelaySignInAction, provider?: (typeof SIGN_IN_WAYS)[number]["provider"]) => void;
	/** False where no browser can be used: the page is named for another device. */
	openBrowser: boolean;
	now?: () => number;
	copy?: (text: string) => Promise<unknown>;
}

export class FirstRunSignInBody implements Component, Focusable {
	focused = false;
	private state: RelaySignInState = { phase: "idle" };
	private waitingSince: number | undefined;
	/** The way in last picked by its key, so "enter try again" uses the same one. */
	private lastWay: (typeof SIGN_IN_WAYS)[number]["provider"] | undefined;

	constructor(private readonly options: FirstRunSignInOptions) {}

	invalidate(): void {}

	setState(state: RelaySignInState): void {
		if (state.phase === "waiting" && this.state.phase !== "waiting") this.waitingSince = this.now();
		if (state.phase !== "waiting") this.waitingSince = undefined;
		this.state = state;
	}

	getState(): RelaySignInState {
		return this.state;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	keys(): string {
		if (this.state.phase === "waiting")
			return "enter open again · c copy link · esc cancel · ctrl+c quit (nothing half-done is kept)";
		return "enter continue · esc back · ctrl+c quit (nothing half-done is kept)";
	}

	render(width: number): string[] {
		const lines = [...this.options.header.render(width)];
		const state = this.state;
		if (state.phase === "idle") {
			lines.push(pressEnterRow());
			return lines;
		}
		lines.push(...signInIntroRows(), "");
		if (state.phase === "starting") {
			lines.push(`  ${ink.dim("Asking relayevals.com for a code…")}`);
		} else if (state.phase === "waiting") {
			const elapsed = Math.max(0, Math.floor((this.now() - (this.waitingSince ?? this.now())) / 1000));
			lines.push(
				...deviceCodeRows({
					page: shortPage(state.verificationUri),
					code: state.userCode,
					opened: this.options.openBrowser,
				}),
				"",
				waitingRow(
					SPINNER[elapsed % SPINNER.length],
					elapsed,
					Math.max(0, Math.floor(state.secondsRemaining / 60)),
				),
			);
		} else if (state.phase === "failed") {
			lines.push(`  ${ink.red("✗")} ${ink.text(state.message)}`, `  ${ink.dim("enter try again")}`);
		} else if (state.phase === "email") {
			lines.push(
				`  ${ink.dim(`Check ${state.sentTo ?? "your email"} for the code, or open ${shortPage(state.verificationUri)}`)}`,
			);
		} else if (state.phase === "linked") {
			lines.push(`  ${ink.green("✓")} ${ink.white(`Signed in as ${state.account ?? state.producerId}`)}`);
		}
		return lines;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const state = this.state;
		if (state.phase === "idle" || state.phase === "failed") {
			const way = SIGN_IN_WAYS.find((candidate) => candidate.key === data);
			if (way) {
				this.lastWay = way.provider;
				this.options.onAction("sign-in", way.provider);
				return;
			}
			if (kb.matches(data, "tui.select.confirm") || data === "r" || data === "R") {
				if (state.phase === "failed" && this.lastWay) this.options.onAction("sign-in", this.lastWay);
				else this.options.onAction("sign-in");
			}
			return;
		}
		if (state.phase === "waiting") {
			if (kb.matches(data, "tui.select.confirm")) this.options.onAction("open-browser");
			else if (data === "c" || data === "C")
				void (this.options.copy ?? copyToClipboard)(state.verificationUriComplete ?? state.verificationUri).catch(
					() => {},
				);
			else if (kb.matches(data, "tui.select.cancel")) this.options.onAction("cancel");
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) this.options.onAction("cancel");
	}
}
