import type { Api, Model } from "@relay/ai";
import { type Component, Container, type Focusable, getKeybindings, type TUI, visibleWidth } from "@relay/tui";
import { APP_NAME, VERSION } from "../../../config.js";
import type { AuthStorage } from "../../../core/auth-storage.js";
import type { ModelRegistry } from "../../../core/model-registry.js";
import type { SignInProvider } from "../../../core/relay-account/device-login.js";
import { firstRunKeys, ink, keysRow } from "../onboarding-canvas.js";
import { type MotionMode, stageOfStep } from "../onboarding-stepper.js";
import {
	formatDollars,
	ONBOARDING_STEPS,
	type OnboardingStep,
	OWN_AI_BILLING,
	OWN_AI_PRIVACY,
	PICKER_API_KEY_ROW,
	RELAY_MODELS_PRIVACY,
} from "../onboarding-steps.js";
import { keyText } from "./keybinding-hints.js";
import { getMenuPanelInnerWidth } from "./menu-panel.js";
import { ModelSelectorComponent } from "./model-selector.js";
import { type AuthSelectorAction, type AuthSelectorProvider, OAuthSelectorComponent } from "./oauth-selector.js";
import { OnboardingHeaderComponent } from "./onboarding-header.js";
import { FirstRunSignInBody } from "./onboarding-sign-in.js";
import { wrapHanging } from "./onboarding-wrap.js";
import { type RelaySignInAction, RelaySignInComponent, type RelaySignInState, SIGN_IN_WAYS } from "./relay-sign-in.js";
import { type MachineWord, machineWord } from "./spend-gate-panel.js";

/** What the Relay account step says with sign in first off (D-71): not needed to start, asked for after $20 of work. */
function relayStepSubtitle(machine: MachineWord): string {
	return `You don't need one to start. Relay is free. Once you've done $20 of work on this ${machine}, we'll ask you to sign in with GitHub. Or do it now and never think about it again.`;
}

/**
 * The picker's title (the TUI craft spec §3.3, 25 Nov 2026; it was "Connect AI" with "Use an AI you already have" under
 * it, which stopped being the whole list once Relay's own models lead it). No line under the title: each row says what
 * it uses.
 */
export const CONNECT_AI_TITLE = "Which AI should do the work?";

/** Nothing under the picker's title: each row says what it uses, and "Something else" says who bills (OWN_AI_BILLING). */
export const CONNECT_AI_SUBTITLE = "";

/** The way to every provider, after the short list (D-81, amended 24 Oct 2026: "three choices plus Other…"). */
export const OTHER_AI_ROW = { label: "Something else", detail: "every provider Relay supports" } as const;

/** The first-run row for people who pay for Claude Pro/Max, named for what they have. */
export const ONBOARDING_CLAUDE_PLAN_ROW = {
	label: "Claude",
	detail: "your Pro or Max plan",
} as const;

/** The ChatGPT sign-in as the picker names it: what the person has, never "(Codex Subscription)". */
export const ONBOARDING_CHATGPT_ROW = { label: "ChatGPT", detail: "your Plus or Pro plan" } as const;

/** Whether Relay's models are on for the account, as the picker's first row says it. */
export type PickerRelayModels =
	| { state: "ready" /** The credits, when known. */; balance?: number | undefined }
	| { state: "needs-credits" };

/**
 * Relay's models, first whenever they are on (spec §4, product call 3): "Relay's models   $9.55 of credits, nothing
 * to set up", or with no credits yet "Relay's models   add credits: relay topup".
 */
export function relayModelsRow(relay: PickerRelayModels): { label: string; detail: string } {
	if (relay.state === "needs-credits") return { label: "Relay's models", detail: `add credits: ${APP_NAME} topup` };
	const balance = relay.balance;
	return {
		label: "Relay's models",
		detail:
			balance !== undefined && balance > 0
				? `${formatDollars(Math.round(balance * 100) / 100)} of credits, nothing to set up`
				: "nothing to set up",
	};
}

/**
 * The picker's own sign-in rows, named for what the person has ("ChatGPT   your Plus or Pro plan"). Every other
 * provider keeps its name.
 */
export function pickerProviderOptions(options: ReadonlyArray<AuthSelectorProvider>): AuthSelectorProvider[] {
	return options.map((option) =>
		option.id === "openai-codex" && option.authType === "oauth"
			? { ...option, name: ONBOARDING_CHATGPT_ROW.label, detail: ONBOARDING_CHATGPT_ROW.detail }
			: option,
	);
}

/**
 * The rows around the sign-ins on the short list: Relay's models first whenever they are on for the account, then
 * Claude while its route is on (the default; RELAY_CLAUDE_PLAN=0 or the catalogue's switch turns it off), then after
 * the sign-ins the API key (D-64, never pre-selected) and Something else, which opens every provider. Esc decides
 * later; there is no Skip row.
 */
export function onboardingConnectActions(
	withClaudePlan: boolean,
	relay?: PickerRelayModels,
): ReadonlyArray<AuthSelectorAction> {
	return [
		...(relay ? [{ id: "relay-models", ...relayModelsRow(relay), first: true }] : []),
		...(withClaudePlan
			? [
					{
						id: "claude-plan",
						label: ONBOARDING_CLAUDE_PLAN_ROW.label,
						detail: ONBOARDING_CLAUDE_PLAN_ROW.detail,
						first: true,
					},
				]
			: []),
		{ id: "api-key", label: PICKER_API_KEY_ROW.label, detail: PICKER_API_KEY_ROW.detail, neverPreselected: true },
		{ id: "other", label: OTHER_AI_ROW.label, detail: OTHER_AI_ROW.detail, neverPreselected: true },
	];
}

/**
 * What the Relay account says it holds, first (O04, 30 Oct 2026): separate from the Claude and ChatGPT logins, which
 * stay with claude and codex. Only what the account really holds today is named.
 */
export const SIGN_IN_TO_RELAY_TITLE = "Sign in to Relay";
export const SIGN_IN_TO_RELAY_LINES = [
	"Your Relay account holds your plan and the GitHub app. It's separate from your Claude and ChatGPT logins.",
	"Those stay with claude and codex, and Relay never sees them.",
] as const;

/**
 * The keys on #244's Connect AI and model screens, whose lists read Esc as "not now". Connect AI is the first thing first
 * run asks after the sign-in (auto setup, 23 Nov 2026), so it has nothing to go back to; the model goes back to it.
 */
function connectKeys(step: OnboardingStep): string {
	const backKey = keyText("app.modal.back", { primaryOnly: true });
	const cancelKey = keyText("tui.select.cancel", { primaryOnly: true });
	return `enter choose${step === "choose" ? ` · ${backKey} back` : ""} · ${cancelKey} decide later`;
}

export interface OnboardingMenuOptions {
	tui: TUI;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	/** The short list's sign-ins, after Claude Pro/Max when its row is there. */
	connectOptions: AuthSelectorProvider[];
	/** Every provider, behind Other…. */
	allProviderOptions: AuthSelectorProvider[];
	recommendedModels: ReadonlyArray<Model<Api>>;
	allAvailableModels: ReadonlyArray<Model<Api>>;
	configuredProviders: ReadonlySet<string>;
	currentModel: Model<Api> | undefined;
	/** The steps this run walks, in order (onboardingSteps). */
	steps?: ReadonlyArray<OnboardingStep>;
	/**
	 * Sign in first (D-81): the Relay account is the first step and carries the welcome; Connect AI follows.
	 * Set only when `steps` starts with "relay".
	 */
	signInFirst?: boolean;
	initialStep: OnboardingStep;
	getRows?: () => number;
	requestRender: () => void;
	onSelectProvider: (provider: AuthSelectorProvider) => void;
	/** The API-key row. */
	onApiKey: () => void;
	/** The Claude Pro/Max row, first in the list; set only while that route is on. */
	onClaudePlan?: () => void;
	/** The Relay's models row, first in the list once `setRelayModels` says they are on for the account. */
	onRelayModels?: (relay: PickerRelayModels) => void;
	/** Set where no browser can be used: the sign-in lists put device codes first and say why (PROV-06). */
	noBrowserSubtitle?: string;
	/** A line under the welcome, on its own: the anonymous counts' one-time notice (D-72). */
	welcomeNotice?: string;
	onSelectModel: (model: Model<Api>) => void;
	/** A choice on the Relay account step; a sign-in carries the way in the person chose. */
	onRelayAction: (action: RelaySignInAction, provider?: SignInProvider, text?: string) => void;
	/** False where no browser can be used: the Relay account step offers no page to open again. */
	relayOpenBrowser?: boolean;
	onBack: () => void;
	/** Esc: "not now", which settles first run. */
	onCancel: () => void;
	/** The app's interrupt key (Ctrl+C): leaving part-way, so the next start opens on this step again. */
	onLeave: () => void;
	/** Relay's version, for the welcome. */
	version?: string;
	/** A fresh first run (not a resume): the welcome banner plays on its first screen (O03). */
	showBanner?: boolean;
	motion?: MotionMode;
	/** Where Relay is, on the right of the keys row: "~ · relay 0.6.122", "~/code/scriptonia · main". */
	getWhere?: () => string;
	/**
	 * Drawn inline, under what the terminal already shows (the installer's answered block, the shell's `relay`), as O03
	 * draws it: as tall as its rows, never padded to the screen's height. Off, the screen's bottom rows (an overlay).
	 */
	inline?: boolean;
}

/** What Connect AI shows: the short list, or every provider. */
type ConnectView = "list" | "all";

/**
 * While first run sets itself up (auto-setup.ts): the header and one line saying what it is doing, with no question
 * and no keys but quitting.
 */
class FirstRunWorkingBody implements Component, Focusable {
	focused = false;

	constructor(
		private readonly header: Component,
		private readonly line: string,
	) {}

	invalidate(): void {}

	keys(): string {
		return "ctrl+c quit";
	}

	render(width: number): string[] {
		return [...this.header.render(width), `  ${ink.dim(this.line)}`];
	}

	handleInput(): void {}
}

/**
 * First run as one mounted overlay whose body is swapped per step, exactly as ConfigurationMenuComponent swaps tabs.
 * ENG-4658 pins that an onboarding overlay is never hidden while a sign-in is in flight; with no hide() anywhere in the
 * flow, that whole class of focus race is unreachable rather than merely avoided.
 */
export class OnboardingMenuComponent extends Container implements Focusable {
	private readonly bodies: {
		connect: OAuthSelectorComponent;
		connectAll: OAuthSelectorComponent;
		choose: ModelSelectorComponent;
		relay: RelaySignInComponent;
	};
	/** The redesign's own screens (agents, repo, prefs), made by the flow as each step opens. */
	private readonly stepBodies = new Map<OnboardingStep, Component & Focusable>();
	/** The stepper and, on a fresh first run's first screen, the welcome banner (O03). */
	readonly header: OnboardingHeaderComponent;
	private activeStep: OnboardingStep;
	private connectView: ConnectView = "list";
	/** Set while first run decides something by itself; any step opened after it takes its place. */
	private working: FirstRunWorkingBody | undefined;
	private showingAllModels = false;
	private readonly completed = new Set<OnboardingStep>();
	private _focused = false;
	private renderWidth = 78;
	/** Relay's models, once first run knows they are on for the account: the picker's first row. */
	private relayModels: PickerRelayModels | undefined;
	/** First run's own sign-in, as drawn (O03/O04), with sign in first. */
	private readonly firstRunSignIn: FirstRunSignInBody | undefined;
	/** What finished steps keep on screen above the one now (O05–O08's tops). */
	private readonly history: string[] = [];

	constructor(private readonly options: OnboardingMenuOptions) {
		super();
		this.activeStep = options.initialStep;
		const steps = options.steps ?? ONBOARDING_STEPS;
		const signInFirst = options.signInFirst === true;
		// Opening part-way (resumed) means the steps before it were done. Not the Relay account: a machine still on the bar
		// was not signed in, so that step was put off, not done.
		for (const step of steps.slice(0, Math.max(0, steps.indexOf(options.initialStep)))) {
			if (step !== "relay") this.completed.add(step);
		}
		// The keys row and the blank row above it are the menu's: the step's own screen has the rest.
		const bodyRows = options.getRows ? () => Math.max(6, (options.getRows?.() ?? 40) - 2) : undefined;
		this.header = new OnboardingHeaderComponent({
			version: options.version ?? VERSION,
			getStage: () => stageOfStep(this.activeStep),
			showBanner: options.showBanner === true,
			motion: options.motion ?? "full",
			...(bodyRows ? { getRows: bodyRows } : {}),
			requestRender: options.requestRender,
		});
		const stepBar = this.header;
		const getHeaderRows = () => stepBar.getRowCount(getMenuPanelInnerWidth(this.renderWidth)) + 1;
		const authStatus = (providerId: string) => options.modelRegistry.getProviderAuthStatus(providerId);
		const onSelectAction = (action: AuthSelectorAction) => {
			if (action.id === "relay-models") {
				if (this.relayModels) options.onRelayModels?.(this.relayModels);
			} else if (action.id === "api-key") options.onApiKey();
			else if (action.id === "claude-plan") options.onClaudePlan?.();
			else if (action.id === "other") this.showConnect("all");
			else if (action.id === "short-list") this.showConnect("list");
		};
		// The picker asks its one question as its title (the TUI craft spec §3.3), whichever screen came first; the
		// welcome is the sign-in's, above it, on a fresh first run.
		const connectTitle = CONNECT_AI_TITLE;
		const connectSubtitle = `${[CONNECT_AI_SUBTITLE, options.noBrowserSubtitle].filter(Boolean).join(" ")}${options.welcomeNotice && !signInFirst ? `\n\n${options.welcomeNotice}` : ""}`;

		const connect = new OAuthSelectorComponent(
			"login",
			options.authStorage,
			pickerProviderOptions(options.connectOptions),
			options.onSelectProvider,
			options.onCancel,
			authStatus,
			{
				getRows: bodyRows,
				header: stepBar,
				getHeaderRows,
				title: connectTitle,
				subtitle: connectSubtitle,
				searchPlaceholder: "Search",
				actions: onboardingConnectActions(options.onClaudePlan !== undefined),
				onSelectAction,
				preferDeviceCode: options.noBrowserSubtitle !== undefined,
			},
		);
		// A second instance rather than a list swap: OAuthSelectorComponent has no updateProviders, and refresh() only
		// re-sorts the providers it was built with.
		const connectAll = new OAuthSelectorComponent(
			"login",
			options.authStorage,
			options.allProviderOptions,
			options.onSelectProvider,
			options.onCancel,
			authStatus,
			{
				getRows: bodyRows,
				header: stepBar,
				getHeaderRows,
				title: "Every AI provider",
				subtitle: `Every provider Relay supports. ${OWN_AI_BILLING}`,
				searchPlaceholder: "Search providers",
				actions: [{ id: "short-list", label: "Back to the short list", detail: "Claude, ChatGPT, an API key" }],
				onSelectAction,
				preferDeviceCode: options.noBrowserSubtitle !== undefined,
			},
		);
		const tabKey = keyText("tui.input.tab", { primaryOnly: true });
		const choose = new ModelSelectorComponent(
			options.tui,
			options.currentModel,
			options.modelRegistry,
			[],
			options.onSelectModel,
			options.onCancel,
			undefined,
			{
				availableModels: options.recommendedModels,
				configuredProviders: options.configuredProviders,
				header: stepBar,
				getHeaderRows,
				getRows: bodyRows,
				subtitle: `Picked for the AI you connected. ${tabKey} switches between these and every model.`,
			},
		);
		// The same sign-in screen as /account login, under the step bar. First (D-81), it carries the welcome and the four
		// ways in; last (sign in first off), it is D-71's optional step.
		// 20 Nov 2026: "Never your code or your prompts" is so only on the person's own AI, not on Relay's models.
		const privacy = `We see this ${machineWord()}'s name and what each session cost. ${OWN_AI_PRIVACY} ${RELAY_MODELS_PRIVACY}`;
		const relay = new RelaySignInComponent({ phase: "idle" }, options.onRelayAction, {
			header: stepBar,
			getHeaderRows,
			getRows: bodyRows,
			openBrowser: options.relayOpenBrowser ?? true,
			escapeOnlyHint: true,
			...(signInFirst
				? {
						// O04 under the stepper: what the account is, then the four ways in. Required: no skip.
						title: SIGN_IN_TO_RELAY_TITLE,
						subtitle: "",
						idleLines: [...SIGN_IN_TO_RELAY_LINES, privacy],
						ways: SIGN_IN_WAYS,
						compactWaiting: true,
						required: true,
						headerFirst: true,
					}
				: {
						title: "Your Relay account",
						subtitle: relayStepSubtitle(machineWord()),
						idleLines: [privacy],
						idleChoices: { signIn: "Sign in with GitHub now", skip: "Later" },
					}),
		});

		this.firstRunSignIn = signInFirst
			? new FirstRunSignInBody({
					header: stepBar,
					onAction: (action, provider) => options.onRelayAction(action, provider),
					openBrowser: options.relayOpenBrowser ?? true,
				})
			: undefined;
		this.bodies = { connect, connectAll, choose, relay };
		this.addChild(this.activeBody);
	}

	private get activeBody(): Component & Focusable {
		if (this.working) return this.working;
		const custom = this.stepBodies.get(this.activeStep);
		if (custom) return custom;
		if (this.activeStep === "connect")
			return this.connectView === "all" ? this.bodies.connectAll : this.bodies.connect;
		if (this.activeStep === "choose") return this.bodies.choose;
		// The email way asks its address and code in place: the sign-in screen that has the input for them.
		if (this.firstRunSignIn && this.firstRunSignIn.getState().phase !== "email") return this.firstRunSignIn;
		return this.bodies.relay;
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.activeBody.focused = value;
	}

	/**
	 * The screen as drawn: what finished steps kept, the step now, and the keys row last, the newest lines at the
	 * bottom of the screen (O03–O08).
	 */
	override render(width: number): string[] {
		this.renderWidth = width;
		const body = super.render(width);
		const keys = keysRow(
			width,
			this.keysText(),
			this.options.getWhere?.() ?? `~ · relay ${this.options.version ?? VERSION}`,
		);
		// A box ends right above the keys row, as drawn; anything else has a blank row between.
		const last = [...body].reverse().find((line) => line.trim() !== "") ?? "";
		const boxed = /╯\S*$/u.test(last.replace(/\x1b\[[0-9;]*m/gu, "").trimEnd());
		while (boxed && body.length > 0 && body[body.length - 1]?.trim() === "") body.pop();
		// A row wider than the screen wraps under its own text, never cut (a narrow terminal, 80×24).
		const fitRow = (line: string): string[] => {
			if (visibleWidth(line) <= width) return [line];
			const indent = /^ */u.exec(line.replace(/\x1b\[[0-9;]*m/gu, ""))?.[0].length ?? 0;
			return wrapHanging(line, width, Math.min(indent + 2, 12));
		};
		const all = [...this.history, ...body, ...(boxed ? [] : [""])].flatMap(fitRow).concat(fitRow(keys));
		if (this.options.inline) return all;
		const rows = this.options.getRows?.() ?? all.length;
		if (!Number.isFinite(rows) || rows <= 0) return all;
		if (all.length >= rows) return all.slice(all.length - rows);
		return [...Array.from({ length: rows - all.length }, () => ""), ...all];
	}

	/** The keys row's words: the step's own, else first run's. */
	private keysText(): string {
		const body = this.activeBody as { keys?: () => string };
		if (typeof body.keys === "function") return body.keys();
		// Connect AI and the model, whose lists read Esc as "not now".
		if (this.activeStep === "connect" || this.activeStep === "choose") return connectKeys(this.activeStep);
		return firstRunKeys(true);
	}

	/** What finished steps kept, oldest first: what stays in the terminal above the chat once first run ends. */
	getHistory(): readonly string[] {
		return this.history;
	}

	/** Lines a finished step keeps above the next one. */
	pushHistory(lines: readonly string[]): void {
		this.history.push(...lines);
		this.options.requestRender();
	}

	getActiveStep(): OnboardingStep {
		return this.activeStep;
	}

	/** What Connect AI shows: "list" (three and Other…) or "all". */
	getConnectView(): ConnectView {
		return this.connectView;
	}

	isStepComplete(step: OnboardingStep): boolean {
		return this.completed.has(step);
	}

	markStepComplete(step: OnboardingStep): void {
		this.completed.add(step);
		this.options.requestRender();
	}

	setActiveStep(step: OnboardingStep): void {
		if (step === this.activeStep && !this.working) return;
		this.swapBody(() => {
			this.working = undefined;
			this.activeStep = step;
		});
	}

	/**
	 * Relay's models for the picker's first row: on (ready, or needing credits) puts them at the top, off leaves them
	 * out. Said before the picker opens, so the list never changes under the reader.
	 */
	setRelayModels(relay: PickerRelayModels | undefined): void {
		this.relayModels = relay;
		this.bodies.connect.setActions(onboardingConnectActions(this.options.onClaudePlan !== undefined, relay));
		this.options.requestRender();
	}

	/** First run is deciding something by itself (auto-setup.ts): one line under the header, nothing to answer. */
	showWorking(line: string): void {
		this.swapBody(() => {
			this.working = new FirstRunWorkingBody(this.header, line);
		});
	}

	/** Opens one of the redesign's own steps (agents, repo, prefs) on the screen the flow made for it. */
	showStepBody(step: OnboardingStep, body: Component & Focusable): void {
		this.swapBody(() => {
			this.working = undefined;
			this.stepBodies.set(step, body);
			this.activeStep = step;
		});
	}

	/** Stops the banner's timer, as the flow ends. */
	dispose(): void {
		this.header.dispose();
	}

	private showConnect(view: ConnectView): void {
		this.swapBody(() => {
			this.connectView = view;
		});
	}

	/** Tab: between the short list and every provider, or between the recommended models and every model. */
	private toggleBreadth(): void {
		if (this.activeStep === "connect") {
			this.showConnect(this.connectView === "all" ? "list" : "all");
			return;
		}
		if (this.activeStep === "choose") {
			this.showingAllModels = !this.showingAllModels;
			this.bodies.choose.updateState(
				this.options.currentModel,
				this.showingAllModels ? this.options.allAvailableModels : this.options.recommendedModels,
				this.options.configuredProviders,
			);
			this.options.requestRender();
		}
	}

	private swapBody(mutate: () => void): void {
		this.activeBody.focused = false;
		mutate();
		this.clear();
		this.addChild(this.activeBody);
		this.activeBody.focused = this._focused;
		this.options.requestRender();
	}

	refreshAuthentication(): void {
		this.bodies.connect.refresh();
		this.bodies.connectAll.refresh();
		this.options.requestRender();
	}

	updateModels(
		currentModel: Model<Api> | undefined,
		models?: ReadonlyArray<Model<Api>>,
		configuredProviders?: ReadonlySet<string>,
	): void {
		this.bodies.choose.updateState(currentModel, models, configuredProviders);
		this.options.requestRender();
	}

	/** The Relay account step's sign-in, as its driver reports it. */
	setRelaySignInState(state: RelaySignInState): void {
		const before = this.activeBody;
		this.bodies.relay.setState(state);
		this.firstRunSignIn?.setState(state);
		if (this.activeBody !== before) this.swapBody(() => {});
		this.options.requestRender();
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		// Checked before the step sees it: the lists would read Ctrl+C as their cancel, which here is "not now".
		if (kb.matches(keyData, "app.clear")) {
			this.options.onLeave();
			return;
		}
		// Any key skips the welcome banner while it plays (O03), and does nothing else.
		if (this.header.isPlaying()) {
			this.header.skipBanner();
			return;
		}
		// Deciding by itself: nothing to answer, and nothing to go back to.
		if (this.working) return;
		if (this.stepBodies.has(this.activeStep)) {
			this.activeBody.handleInput?.(keyData);
			return;
		}
		if (kb.matches(keyData, "tui.input.tab")) {
			this.toggleBreadth();
			return;
		}
		if (kb.matches(keyData, "app.modal.back")) {
			// Back from every provider to the short list.
			if (this.activeStep === "connect" && this.connectView === "all") {
				this.showConnect("list");
				return;
			}
			this.options.onBack();
			return;
		}
		this.activeBody.handleInput?.(keyData);
	}
}
