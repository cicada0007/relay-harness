/**
 * "Sign in after $20 of work" in a chat (D-71): when each screen shows, the saved message, and the sign-in. With sign in
 * first on (D-81) the same screens ask before any work, in its own words (`SpendGateState.rule`).
 *
 * The gate is asked only when a person sends a new prompt (submitPrompt). A reply, an agent's own follow-up turns and
 * anything already running finish whatever the count; the notes wait for a reply to end (afterReply). The count and the
 * rule are core/relay-account/spend.ts's; the sign-in is the same device flow as `/account login`.
 */

import type { ImageContent } from "@relay/ai";
import type { Component, Container, Focusable } from "@relay/tui";
import { countGate } from "../../core/counts/sender.js";
import { isModelCatalogOffline } from "../../core/model-catalog-cache.js";
import type { DeviceLoginReason, SignInProvider } from "../../core/relay-account/device-login.js";
import { cachedPlan, type PlanState, relayPlan } from "../../core/relay-account/plan.js";
import {
	SPEND_REMINDER_INTERVAL_MS,
	type SpendGateState,
	spendGateHolds,
	spendGateState,
	takeCheckInsWaitingNotice,
	updateSpendLedger,
	wholeDollars,
} from "../../core/relay-account/spend.js";
import type { RelayAccount } from "../../core/relay-account/store.js";
import type { RelaySignInState } from "./components/relay-sign-in.js";
import {
	type MachineWord,
	machineWord,
	type SpendPanelAction,
	SpendPanelComponent,
	type SpendPanelState,
} from "./components/spend-gate-panel.js";
import type { RelaySignInDriver } from "./relay-sign-in-flow.js";

/** The editor's placeholder while a message waits for the sign-in. */
export const SAVED_MESSAGE_PLACEHOLDER = "Your message is saved. Sign in to send it.";
export const OFFLINE_LINE =
	"You're offline, so keep going. We'll ask you to sign in when relayevals.com answers again.";
/** Said after a sign-in when the account's plan is the 14-day Pro trial, which the first sign-in starts on the site. */
export const TRIAL_LINE = "Your 14-day Pro trial is on: Relay keeps working overnight on every repo.";
/** How long a sign-in waits to read the plan before it says nothing about it and sends the saved message. */
export const PLAN_AFTER_SIGN_IN_MS = 3_000;

/** How long the footer may show a state read from disk before reading it again. */
const STATE_TTL_MS = 2_000;

export interface SpendGateHost {
	/** Where the notes and panels go: above the editor. */
	container: Container;
	requestRender(): void;
	focus(component: Component & Focusable): void;
	focusEditor(): void;
	/** Hands a key the panel stepped aside for to the editor. */
	typeIntoEditor(key: string): void;
	/** Undefined restores the editor's own placeholder. */
	setPlaceholder(text: string | undefined): void;
	createDriver(
		setState: (state: RelaySignInState) => void,
		onLinked: (account: RelayAccount) => void,
		reason: DeviceLoginReason,
	): RelaySignInDriver;
	/** Whether a browser can be opened here; the sign-in opens nothing where it cannot. */
	browserAvailable: boolean;
	/** Quits Relay: the one way out of a sign-in that cannot be put off. */
	quit?: () => void;
	/** Sends a prompt exactly as the editor would have. */
	send(text: string, images: ImageContent[] | undefined): Promise<void>;
	/** One line in the chat. */
	say(line: string, tone: "success" | "warning" | "dim"): void;
	/** Reads the plan the way Relay does (`relay plan`): from this machine's copy, or by asking relayevals.com. */
	readPlan?: (signal: AbortSignal) => Promise<PlanState>;
	agentDir?: string;
	now?: () => number;
}

interface SavedMessage {
	text: string;
	images?: ImageContent[];
	/** How it goes out when it is not a prompt to the session: a side question asks the side pane again. */
	send?: () => Promise<void>;
}

export class SpendGateController {
	private readonly machine: MachineWord = machineWord();
	private saved: SavedMessage | undefined;
	private panel: SpendPanelComponent | undefined;
	private driver: RelaySignInDriver | undefined;
	private signInReason: DeviceLoginReason | undefined;
	private offlineSaid = false;
	private releaseRequired: (() => void) | undefined;
	private cached: { at: number; state: SpendGateState } | undefined;

	constructor(private readonly host: SpendGateHost) {}

	/** The state, read again at most every couple of seconds: the footer asks on every frame. */
	state(fresh = false): SpendGateState {
		const now = this.now();
		if (!fresh && this.cached && now - this.cached.at < STATE_TTL_MS) return this.cached.state;
		const state = spendGateState({ ...(this.host.agentDir ? { agentDir: this.host.agentDir } : {}), now });
		this.cached = { at: now, state };
		return state;
	}

	/**
	 * The footer's words, from $10 until the machine is signed in (amber). "Sign in to keep going" only while a new prompt
	 * would be kept back: during grace it names the day, and offline it says when it will ask.
	 */
	footerLabel(): string | undefined {
		const state = this.state();
		if (state.rule === "first") return signInFirstFooter(state);
		const dollars = wholeDollars(state.totalUsd);
		switch (state.state) {
			case "footer":
			case "headsUp":
				return `$${dollars} of $20 before sign-in`;
			case "grace":
				return state.graceUntil === undefined
					? `$${dollars} of work`
					: `$${dollars} of work · sign in by ${formatDay(state.graceUntil)}`;
			case "gated":
				return state.offline
					? `$${dollars} of work · we'll ask when you're back online`
					: "$20 of work done · sign in to keep going";
			default:
				return undefined;
		}
	}

	/**
	 * A person sent a new prompt. True when it was kept back for the sign-in: it is saved, and the gate is shown. Offline,
	 * nothing is kept back, and the chat is told once. `send` is how a request that is not a prompt to the session (a side
	 * question) goes out after the sign-in.
	 */
	submitPrompt(text: string, images: ImageContent[] | undefined, send?: () => Promise<void>): boolean {
		const state = this.state(true);
		if (state.state !== "gated") return false;
		if (state.offline) {
			if (!this.offlineSaid) {
				this.offlineSaid = true;
				this.host.say(OFFLINE_LINE, "warning");
			}
			return false;
		}
		this.saved = { text, ...(images && images.length > 0 ? { images } : {}), ...(send ? { send } : {}) };
		this.signInReason = "spend-gate";
		this.host.setPlaceholder(SAVED_MESSAGE_PLACEHOLDER);
		if (this.signingIn()) {
			this.focusPanel();
		} else {
			this.show({ kind: "gate", rule: state.rule });
			countGate("ASKED");
		}
		return true;
	}

	/** A reply finished: the heads-up at $15 (once ever), or the grace reminder (once a day). Never mid-answer. */
	afterReply(): void {
		this.sayCheckInsWaiting();
		if (this.panel) return;
		const state = this.state(true);
		const now = this.now();
		if (state.state === "headsUp" && state.headsUpShownAt === undefined) {
			this.record((ledger) => {
				ledger.headsUpShownAt = new Date(now).toISOString();
			});
			this.signInReason = "heads-up";
			countGate("HEADS_UP");
			this.show({
				kind: "note",
				text: `Heads-up: you're at $${wholeDollars(state.totalUsd)} of work with Relay on this ${this.machine}. At $20 we'll ask you to sign in with GitHub. It's free and takes a minute. Want to get it out of the way now?`,
			});
			return;
		}
		if (
			state.state === "grace" &&
			state.graceUntil !== undefined &&
			(state.lastReminderAt === undefined || now - state.lastReminderAt >= SPEND_REMINDER_INTERVAL_MS)
		) {
			this.record((ledger) => {
				ledger.lastReminderAt = new Date(now).toISOString();
			});
			this.signInReason = "grace";
			countGate("REMINDER");
			this.show({
				kind: "note",
				text: `You've done $${wholeDollars(state.totalUsd)} of work with Relay on this ${this.machine}. From ${formatDay(state.graceUntil)} we'll ask you to sign in with GitHub. It's free and takes a minute. Want to do it now?`,
			});
		}
	}

	/**
	 * At start, once first run is over: a machine that is not signed in sees the sign-in and nothing else, and this
	 * resolves when it is signed in. Offline nothing is held up (the first prompt says so), as for every gate.
	 */
	requireSignIn(): Promise<void> {
		const state = this.state(true);
		if (state.rule !== "first" || !spendGateHolds(state)) return Promise.resolve();
		this.signInReason = "first-run";
		this.show({ kind: "gate", rule: "first" });
		countGate("ASKED");
		return new Promise((resolve) => {
			this.releaseRequired = resolve;
		});
	}

	/** At start: what waited for a sign-in while nobody was here. */
	atStart(): void {
		this.sayCheckInsWaiting();
	}

	/**
	 * The machine may have signed in another way (`/account login`, `relay login` in another terminal). A saved message
	 * then goes out, as the gate promised.
	 */
	resumeIfSignedIn(): void {
		if ((!this.saved && !this.releaseRequired) || !this.state(true).signedIn) return;
		this.closePanel();
		this.release();
		this.sendSaved();
	}

	dispose(): void {
		this.driver?.dispose();
		this.driver = undefined;
	}

	private sayCheckInsWaiting(): void {
		const notice = takeCheckInsWaitingNotice(this.host.agentDir ? { agentDir: this.host.agentDir } : {});
		if (notice) this.host.say(notice, "warning");
	}

	private show(state: SpendPanelState): void {
		if (!this.panel) {
			this.panel = new SpendPanelComponent(state, this.machine, (action, key, provider) =>
				this.onAction(action, key, provider),
			);
			this.host.container.addChild(this.panel);
		} else {
			this.panel.setState(state);
		}
		this.focusPanel();
	}

	private focusPanel(): void {
		if (!this.panel) return;
		this.host.focus(this.panel);
		this.host.requestRender();
	}

	private closePanel(): void {
		if (this.panel) {
			this.host.container.removeChild(this.panel);
			this.panel = undefined;
		}
		this.host.focusEditor();
		this.host.requestRender();
	}

	private release(): void {
		this.releaseRequired?.();
		this.releaseRequired = undefined;
	}

	private signingIn(): boolean {
		const kind = this.panel?.getState().kind;
		return kind === "starting" || kind === "waiting";
	}

	private onAction(action: SpendPanelAction, key: string | undefined, provider?: SignInProvider): void {
		switch (action) {
			case "sign-in":
				// Signed in another way meanwhile (`relay login` in another terminal): nothing left to ask.
				if (this.releaseRequired && this.state(true).signedIn) {
					this.resumeIfSignedIn();
					return;
				}
				this.startSignIn(this.signInReason ?? "spend-gate", provider);
				return;
			case "quit":
				this.host.quit?.();
				return;
			case "stop":
				this.driver?.cancel();
				return;
			case "dismiss":
				if (this.panel?.getState().kind === "gate") countGate("NOT_NOW");
				this.closePanel();
				return;
			case "type":
				this.closePanel();
				if (key !== undefined) this.host.typeIntoEditor(key);
				return;
		}
	}

	private startSignIn(reason: DeviceLoginReason, provider?: SignInProvider): void {
		this.driver?.dispose();
		const driver = this.host.createDriver(
			(state) => {
				if (this.driver === driver) this.onSignInState(state);
			},
			(account) => {
				if (this.driver === driver) this.onLinked(account);
			},
			reason,
		);
		this.driver = driver;
		this.show({ kind: "starting" });
		void driver.start(provider);
	}

	private onSignInState(state: RelaySignInState): void {
		switch (state.phase) {
			case "starting":
				this.show({ kind: "starting" });
				return;
			case "waiting":
				this.show({
					kind: "waiting",
					userCode: state.userCode,
					page: state.verificationUri.replace(/^https?:\/\//u, ""),
					secondsRemaining: state.secondsRemaining,
					browserOpened: this.host.browserAvailable,
				});
				return;
			case "failed":
				this.show({ kind: "failed", message: state.message });
				return;
			case "idle":
				// Stopped with q: back to where the person was.
				if ((this.saved || this.releaseRequired) && this.state(true).state === "gated")
					this.show({ kind: "gate", rule: this.state().rule });
				else this.closePanel();
				return;
			case "linked":
				return;
		}
	}

	private onLinked(account: RelayAccount): void {
		this.driver = undefined;
		this.cached = undefined;
		this.closePanel();
		this.release();
		const who = account.githubLogin ? `@${account.githubLogin}` : "this machine";
		const saved = this.takeSaved();
		this.host.say(saved ? `You're in, ${who}. Sending your message now.` : `You're in, ${who}.`, "success");
		void this.trialIsOn().then((trial) => {
			if (trial) this.host.say(TRIAL_LINE, "dim");
			this.send(saved);
		});
	}

	/**
	 * Whether the account's plan is the Pro trial. The first sign-in starts it on the site, and asking for the plan is
	 * how this machine learns of it. A plan not read within a few seconds, or not read at all, is said nothing about.
	 */
	private async trialIsOn(): Promise<boolean> {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = this.host.readPlan ?? ((signal: AbortSignal) => this.readPlan(signal));
		try {
			const state = await Promise.race([
				read(controller.signal),
				new Promise<undefined>((resolve) => {
					timer = setTimeout(() => {
						controller.abort();
						resolve(undefined);
					}, PLAN_AFTER_SIGN_IN_MS);
				}),
			]);
			return state?.plan.source === "trial";
		} catch {
			return false;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	/** As `relay plan` reads it; with `--offline`, from this machine's copy alone, since a session then asks nothing. */
	private async readPlan(signal: AbortSignal): Promise<PlanState> {
		const agentDir = this.host.agentDir;
		if (isModelCatalogOffline()) return agentDir ? cachedPlan(agentDir) : cachedPlan();
		return relayPlan({ ...(agentDir ? { agentDir } : {}), signal });
	}

	private sendSaved(): void {
		this.send(this.takeSaved());
	}

	/** The saved message, no longer saved: the editor's own placeholder is back. */
	private takeSaved(): SavedMessage | undefined {
		const saved = this.saved;
		this.saved = undefined;
		this.host.setPlaceholder(undefined);
		this.host.requestRender();
		return saved;
	}

	private send(saved: SavedMessage | undefined): void {
		if (!saved) return;
		void (saved.send ? saved.send() : this.host.send(saved.text, saved.images)).catch((error: unknown) => {
			this.host.say(error instanceof Error ? error.message : String(error), "warning");
		});
	}

	private record(change: Parameters<typeof updateSpendLedger>[0]): void {
		updateSpendLedger(change, this.host.agentDir ? { agentDir: this.host.agentDir } : {});
		this.cached = undefined;
	}

	private now(): number {
		return this.host.now?.() ?? Date.now();
	}
}

/**
 * The footer under sign in first (D-81): the day to sign in by during the seven days, and "sign in to keep going" only
 * while a new prompt would be kept back.
 */
function signInFirstFooter(state: SpendGateState): string | undefined {
	switch (state.state) {
		case "gated":
			return state.offline ? "not signed in · we'll ask when you're back online" : "sign in to Relay to keep going";
		default:
			return undefined;
	}
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Monday, 20 Oct`, in this machine's time zone. */
export function formatDay(epochMs: number): string {
	const date = new Date(epochMs);
	return `${WEEKDAYS[date.getDay()]}, ${date.getDate()} ${MONTHS[date.getMonth()]}`;
}
