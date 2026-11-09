/**
 * The screens of "sign in after $20 of work" (D-71), above the editor: the heads-up and grace notes, the gate, and
 * the sign-in itself. The copy is the approved copy, word for word; "this Mac" on macOS and "this machine" elsewhere.
 * With sign in first on (D-81), the gate says why in its own words (`rule: "first"`).
 *
 * It renders a state and reports keys. The controller in spend-gate.ts owns the sign-in, the saved message and when
 * each screen is shown.
 */

import { type Component, type Focusable, getKeybindings, matchesKey, visibleWidth, wrapTextWithAnsi } from "@relay/tui";
import type { SignInRule } from "../../../core/relay-account/spend.js";
import { theme } from "../theme/theme.js";
import { renderHairlineBox } from "./hairline-box.js";

export type SpendPanelState =
	| { kind: "note"; text: string }
	| { kind: "gate"; rule?: SignInRule }
	| { kind: "starting" }
	| {
			kind: "waiting";
			userCode: string;
			/** The short page, as shown: `relayevals.com/device`. */
			page: string;
			secondsRemaining: number;
			/** False where no browser could be opened here (SSH, CI): the page is opened on another device. */
			browserOpened: boolean;
	  }
	| { kind: "failed"; message: string };

export type SpendPanelAction = "sign-in" | "dismiss" | "stop" | "type" | "quit";

/** Whether the panel may not be put off, carried through the sign-in's own states from the gate that opened it. */
function requiredBy(state: SpendPanelState, before: boolean): boolean {
	if (state.kind === "gate") return state.rule === "first";
	return state.kind === "note" ? false : before;
}

/** "Mac" on macOS, "machine" elsewhere. */
export type MachineWord = "Mac" | "machine";

export function machineWord(platform: NodeJS.Platform = process.platform): MachineWord {
	return platform === "darwin" ? "Mac" : "machine";
}

export class SpendPanelComponent implements Component, Focusable {
	focused = false;
	/** Signing in cannot be put off (sign in first): no "Not now", and no key gets past the panel. Ctrl+C quits Relay. */
	private required: boolean;

	constructor(
		private state: SpendPanelState,
		private readonly machine: MachineWord,
		private readonly onAction: (action: SpendPanelAction, key?: string) => void,
	) {
		this.required = requiredBy(state, false);
	}

	getState(): SpendPanelState {
		return this.state;
	}

	setState(state: SpendPanelState): void {
		this.state = state;
		this.required = requiredBy(state, this.required);
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const state = this.state;
		if (this.required && matchesKey(data, "ctrl+c")) {
			this.onAction("quit");
			return;
		}
		if (state.kind === "starting" || state.kind === "waiting") {
			if (data === "q" || data === "Q" || kb.matches(data, "tui.select.cancel")) this.onAction("stop");
			return;
		}
		if (kb.matches(data, "tui.select.confirm")) {
			this.onAction("sign-in");
			return;
		}
		if (this.required) return;
		if (kb.matches(data, "tui.select.cancel") || (state.kind === "note" && (data === "l" || data === "L"))) {
			this.onAction("dismiss");
			return;
		}
		// Anything else is the person going back to typing: the screen steps aside and the key reaches the editor.
		this.onAction("type", data);
	}

	render(width: number): string[] {
		if (width < 8) return [];
		switch (this.state.kind) {
			case "note":
				return this.renderNote(this.state.text, width);
			case "gate":
				return this.renderBox(this.gateLines(this.state.rule ?? "spend"), width);
			case "starting":
				return this.renderBox(
					[
						[theme.bold(theme.fg("text", "Almost there"))],
						[theme.fg("muted", "Asking relayevals.com for a code…")],
					],
					width,
				);
			case "waiting":
				return this.renderBox(this.waitingLines(this.state), width);
			case "failed":
				return this.renderBox(
					[
						[theme.bold(theme.fg("text", "Sign in to keep going"))],
						[theme.fg("warning", this.state.message)],
						[
							`${key("Enter")} Try again${this.required ? `   ${theme.fg("muted", `${quietKey("Ctrl+C")} Quit`)}` : `   ${theme.fg("muted", `${quietKey("Esc")} Not now`)}`}`,
						],
					],
					width,
				);
		}
	}

	private renderNote(text: string, width: number): string[] {
		const bar = theme.fg("warning", "▌");
		const inner = Math.max(4, width - 3);
		const lines = wrapTextWithAnsi(theme.fg("text", text), inner).map((line) => ` ${bar} ${line}`);
		lines.push(` ${bar} ${key("Enter")} Sure, sign in   ${theme.fg("muted", `${quietKey("L")} Later`)}`);
		return ["", ...lines.map((line) => padTo(line, width))];
	}

	private gateLines(rule: SignInRule): string[][] {
		const machine = this.machine;
		const point = (lead: string, rest: string) =>
			`${theme.fg("accent", "·")} ${theme.bold(theme.fg("text", lead))} ${theme.fg("muted", rest)}`;
		const first = rule === "first";
		return [
			[theme.bold(theme.fg("text", first ? "Sign in to Relay" : "Sign in to keep going"))],
			[
				theme.fg(
					"text",
					first
						? "Sign in to use Relay. It's free, and signing in gets you more of it:"
						: `You've done $20 of work with Relay on this ${machine}. Relay is still free, and signing in gets you more of it:`,
				),
				point(
					"Pro free for 14 days.",
					"Relay keeps working overnight on every repo, even after you close the terminal.",
				),
				point(
					"Apps in one click.",
					"Add Linear, Figma, Sentry and 20 more on relayevals.com, and they're ready here.",
				),
				point(
					`Every ${machine} in one place.`,
					"Send keys, apps and secrets to any of your machines from the browser.",
				),
			],
			[
				theme.fg(
					"muted",
					first
						? `It takes a minute, with GitHub, Google, Agent ID or an email link. We see this ${machine}'s name and what each session cost, never your code, prompts or files.`
						: `One minute with GitHub. Your message is saved and goes out the moment you're back. We see this ${machine}'s name and what each session cost, never your code, prompts or files.`,
				),
			],
			[
				first
					? `${key("Enter")} Sign in   ${theme.fg("muted", `${quietKey("Ctrl+C")} Quit`)}`
					: `${key("Enter")} Sign in with GitHub   ${theme.fg("muted", `${quietKey("Esc")} Not now, I'm just reading`)}`,
			],
			[theme.fg("dim", "The two of us who build Relay")],
		];
	}

	private waitingLines(state: Extract<SpendPanelState, { kind: "waiting" }>): string[][] {
		return [
			[theme.bold(theme.fg("text", "Almost there"))],
			[
				theme.fg(
					"text",
					state.browserOpened
						? "Your browser just opened with the code filled in. Approve it there and come back here."
						: "Open the page on any device, enter the code and approve it there. Then come back here.",
				),
			],
			[
				`${theme.fg("muted", "Open ")}${theme.fg("text", state.page)} ${theme.fg("muted", "(works from your phone too)")}`,
				`${theme.fg("muted", "Code ")}${theme.bold(theme.fg("accent", state.userCode))}`,
			],
			[
				theme.fg(
					"muted",
					`Waiting. The code is good for ${formatRemaining(state.secondsRemaining)}. Press q to stop.`,
				),
			],
		];
	}

	/** Groups of paragraphs, each wrapped, inside a hairline box, with a blank line between groups. */
	private renderBox(groups: readonly (readonly string[])[], width: number): string[] {
		const inner = Math.max(4, width - 4);
		const body: string[] = [];
		for (const [index, group] of groups.entries()) {
			if (index > 0) body.push("");
			for (const paragraph of group) body.push(...wrapTextWithAnsi(paragraph, inner));
		}
		return ["", ...renderHairlineBox(body, width)];
	}
}

function key(name: string): string {
	return theme.bold(theme.fg("text", `[${name}]`));
}

function quietKey(name: string): string {
	return `[${name}]`;
}

function padTo(line: string, width: number): string {
	return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
}

export function formatRemaining(seconds: number): string {
	const safe = Math.max(0, Math.floor(seconds));
	return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}
