import type { Api, Model } from "@relay/ai";
import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@relay/tui";
import { VERSION } from "../../../config.js";
import type { AuthStorage } from "../../../core/auth-storage.js";
import type { FoundAi } from "../../../core/found-ai.js";
import { foundAiLine } from "../../../core/found-ai.js";
import type { ModelRegistry } from "../../../core/model-registry.js";
import type { SignInProvider } from "../../../core/relay-account/device-login.js";
import {
	API_KEY_ROW,
	firstRunWelcome,
	NEVER_BILLS_FOR_MODELS,
	ONBOARDING_STEPS,
	type OnboardingStep,
} from "../onboarding-steps.js";
import { theme } from "../theme/theme.js";
import { FoundAiQuestionComponent } from "./found-ai-question.js";
import { keyText } from "./keybinding-hints.js";
import { getMenuPanelInnerWidth } from "./menu-panel.js";
import { ModelSelectorComponent } from "./model-selector.js";
import { type AuthSelectorAction, type AuthSelectorProvider, OAuthSelectorComponent } from "./oauth-selector.js";
import {
	type RelaySignInAction,
	RelaySignInComponent,
	type RelaySignInState,
	SIGN_IN_FIRST_TITLE,
	SIGN_IN_WAYS,
} from "./relay-sign-in.js";
import { type MachineWord, machineWord } from "./spend-gate-panel.js";

/**
 * One word for one thing (D-81, amended 24 Oct 2026): "Relay account" for the account `relay login` signs in to, and
 * "Connect AI" for the model provider. The model is chosen for the person and has no place on the bar of its own.
 */
const STEP_LABELS: Record<OnboardingStep, string> = {
	relay: "Relay account",
	connect: "Connect AI",
	choose: "Connect AI",
};

/** What the Relay account step says with sign in first off (D-71): not needed to start, asked for after $20 of work. */
function relayStepSubtitle(machine: MachineWord): string {
	return `You don't need one to start. Relay is free. Once you've done $20 of work on this ${machine}, we'll ask you to sign in with GitHub. Or do it now and never think about it again.`;
}

/** Connect AI's title when the Relay account came first and carried the welcome. */
export const CONNECT_AI_TITLE = "Connect AI";

/** The line under Connect AI's title: what it uses, and who pays. */
export const CONNECT_AI_SUBTITLE = `Use an AI you already have. ${NEVER_BILLS_FOR_MODELS}`;

/** The way to every provider, after the short list's three (D-81, amended 24 Oct 2026: "three choices plus Other…"). */
export const OTHER_AI_ROW = { label: "Other…", detail: "every provider Relay supports" } as const;

/** The first-run row for people who pay for Claude Pro/Max, named for what they have. */
export const ONBOARDING_CLAUDE_PLAN_ROW = {
	label: "Claude Pro/Max",
	detail: "sign in with your Claude account",
} as const;

/**
 * The rows around the sign-ins on the short list: Claude Pro/Max first while its route is on (the default;
 * RELAY_CLAUDE_PLAN=0 or the catalogue's switch turns it off), then after the sign-ins the API key (D-64, never
 * pre-selected) and Other…, which opens every provider. Esc puts first run off; there is no Skip row.
 */
export function onboardingConnectActions(withClaudePlan: boolean): ReadonlyArray<AuthSelectorAction> {
	return [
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
		{ id: "api-key", label: API_KEY_ROW.label, detail: API_KEY_ROW.detail, neverPreselected: true },
		{ id: "other", label: OTHER_AI_ROW.label, detail: OTHER_AI_ROW.detail, neverPreselected: true },
	];
}

/**
 * The progress line above every step. A step is done, current, or still ahead, in the glyphs the rest of the app
 * uses. Choosing the model is part of Connect AI on the bar.
 */
class OnboardingStepBar implements Component {
	constructor(
		private readonly steps: ReadonlyArray<OnboardingStep>,
		private readonly getActiveStep: () => OnboardingStep,
		private readonly isComplete: (step: OnboardingStep) => boolean,
	) {}

	render(width: number): string[] {
		return this.getLines(width);
	}

	getRowCount(width: number): number {
		return this.getLines(width).length;
	}

	private getLines(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const active = this.getActiveStep() === "choose" ? "connect" : this.getActiveStep();
		const shown = this.steps.filter((step) => step !== "choose");
		const labels = shown.map((step, index) => {
			const number = String(index + 1).padStart(2, "0");
			if (step === active) {
				return theme.bold(theme.fg("accent", `▶ ${number} ${STEP_LABELS[step]}`));
			}
			if (this.isComplete(step)) {
				return theme.fg("success", `✓ ${number} ${STEP_LABELS[step]}`);
			}
			return theme.fg("dim", `· ${number} ${STEP_LABELS[step]}`);
		});
		const lines = this.wrapItems(labels, theme.fg("muted", "   "), safeWidth);
		const backKey = keyText("app.modal.back", { primaryOnly: true });
		const cancelKey = keyText("tui.select.cancel", { primaryOnly: true });
		// Esc is the explicit "not now" (PLAN §9). On the optional Relay account at the end (sign in first off) it skips
		// that step alone.
		const cancelWord = active === "relay" && shown[0] !== "relay" ? " skip" : " not now";
		const hint = `${theme.fg("dim", backKey)}${theme.fg("muted", " back · ")}${theme.fg("dim", cancelKey)}${theme.fg("muted", cancelWord)}`;
		return [...lines, ...wrapTextWithAnsi(hint, safeWidth)];
	}

	private wrapItems(items: string[], separator: string, width: number): string[] {
		const lines: string[] = [];
		let line = "";
		for (const item of items) {
			const candidate = line ? `${line}${separator}${item}` : item;
			if (line && visibleWidth(candidate) > width) {
				lines.push(...wrapTextWithAnsi(line, width));
				line = item;
			} else {
				line = candidate;
			}
		}
		if (line) lines.push(...wrapTextWithAnsi(line, width));
		return lines;
	}

	invalidate(): void {}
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
	/** "Enter use it" on the AI this computer already has. */
	onUseFound: (found: FoundAi) => void;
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
}

/** What Connect AI shows: the one question while looking or once something was found, or the short list. */
type ConnectView = "question" | "list" | "all";

/**
 * First run as one mounted overlay whose body is swapped per step, exactly as ConfigurationMenuComponent swaps tabs.
 * ENG-4658 pins that an onboarding overlay is never hidden while a sign-in is in flight; with no hide() anywhere in the
 * flow, that whole class of focus race is unreachable rather than merely avoided.
 */
export class OnboardingMenuComponent extends Container implements Focusable {
	private readonly bodies: {
		question: FoundAiQuestionComponent;
		connect: OAuthSelectorComponent;
		connectAll: OAuthSelectorComponent;
		choose: ModelSelectorComponent;
		relay: RelaySignInComponent;
	};
	private activeStep: OnboardingStep;
	private connectView: ConnectView = "question";
	private found: FoundAi | undefined;
	private showingAllModels = false;
	private readonly completed = new Set<OnboardingStep>();
	private _focused = false;
	private renderWidth = 78;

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
		const stepBar = new OnboardingStepBar(
			steps,
			() => this.activeStep,
			(step) => this.completed.has(step),
		);
		const getHeaderRows = () => stepBar.getRowCount(getMenuPanelInnerWidth(this.renderWidth)) + 1;
		const authStatus = (providerId: string) => options.modelRegistry.getProviderAuthStatus(providerId);
		const onSelectAction = (action: AuthSelectorAction) => {
			if (action.id === "api-key") options.onApiKey();
			else if (action.id === "claude-plan") options.onClaudePlan?.();
			else if (action.id === "other") this.showConnect("all");
			else if (action.id === "short-list") this.showConnect("list");
		};
		// The welcome is on the first screen: the Relay account's with sign in first, Connect AI's without it.
		const connectTitle = signInFirst ? CONNECT_AI_TITLE : firstRunWelcome(VERSION);
		const connectSubtitle = `${CONNECT_AI_SUBTITLE}${options.noBrowserSubtitle ? ` ${options.noBrowserSubtitle}` : ""}${options.welcomeNotice && !signInFirst ? `\n\n${options.welcomeNotice}` : ""}`;

		const question = new FoundAiQuestionComponent({
			header: stepBar,
			title: connectTitle,
			subtitle: connectSubtitle,
			onUse: () => {
				if (this.found) options.onUseFound(this.found);
			},
			onOther: () => this.showConnect("list"),
			onCancel: options.onCancel,
		});
		const connect = new OAuthSelectorComponent(
			"login",
			options.authStorage,
			options.connectOptions,
			options.onSelectProvider,
			options.onCancel,
			authStatus,
			{
				getRows: options.getRows,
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
				getRows: options.getRows,
				header: stepBar,
				getHeaderRows,
				title: "Every AI provider",
				subtitle: `Every provider Relay supports. ${NEVER_BILLS_FOR_MODELS}`,
				searchPlaceholder: "Search providers",
				actions: [{ id: "short-list", label: "Back to the short list", detail: "Claude, ChatGPT, a key" }],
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
				getRows: options.getRows,
				subtitle: `Picked for the AI you connected. ${tabKey} switches between these and every model.`,
			},
		);
		// The same sign-in screen as /account login, under the step bar. First (D-81), it carries the welcome and the four
		// ways in; last (sign in first off), it is D-71's optional step.
		const privacy = `We see this ${machineWord()}'s name and what each session cost. Never your code or your prompts.`;
		const relay = new RelaySignInComponent({ phase: "idle" }, options.onRelayAction, {
			header: stepBar,
			getHeaderRows,
			getRows: options.getRows,
			openBrowser: options.relayOpenBrowser ?? true,
			escapeOnlyHint: true,
			...(signInFirst
				? {
						title: SIGN_IN_FIRST_TITLE,
						subtitle: privacy,
						idleLines: options.welcomeNotice ? [options.welcomeNotice] : [],
						ways: SIGN_IN_WAYS,
						compactWaiting: true,
					}
				: {
						title: "Your Relay account",
						subtitle: relayStepSubtitle(machineWord()),
						idleLines: [privacy],
						idleChoices: { signIn: "Sign in with GitHub now", skip: "Later" },
					}),
		});

		this.bodies = { question, connect, connectAll, choose, relay };
		this.addChild(this.activeBody);
	}

	private get activeBody():
		| FoundAiQuestionComponent
		| OAuthSelectorComponent
		| ModelSelectorComponent
		| RelaySignInComponent {
		if (this.activeStep === "connect") {
			if (this.connectView === "question") return this.bodies.question;
			return this.connectView === "all" ? this.bodies.connectAll : this.bodies.connect;
		}
		if (this.activeStep === "choose") return this.bodies.choose;
		return this.bodies.relay;
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.activeBody.focused = value;
	}

	override render(width: number): string[] {
		this.renderWidth = width;
		return super.render(width);
	}

	getActiveStep(): OnboardingStep {
		return this.activeStep;
	}

	/** What Connect AI shows: "question" (looking, or something found), "list" (three and Other…) or "all". */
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
		if (step === this.activeStep) return;
		this.swapBody(() => {
			this.activeStep = step;
		});
	}

	/**
	 * What looking at this computer found: an AI to offer in one question, or nothing, and the short list instead. Until
	 * this is called Connect AI says it is looking.
	 */
	setFound(found: FoundAi | undefined): void {
		this.found = found;
		if (found) {
			this.bodies.question.setState({ phase: "found", line: foundAiLine(found) });
			if (this.connectView !== "question") this.options.requestRender();
			return;
		}
		if (this.connectView === "question") this.showConnect("list");
	}

	private showConnect(view: ConnectView): void {
		this.swapBody(() => {
			this.connectView = view;
		});
	}

	/** Tab: between the short list and every provider, or between the recommended models and every model. */
	private toggleBreadth(): void {
		if (this.activeStep === "connect" && this.connectView !== "question") {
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
		this.bodies.relay.setState(state);
		this.options.requestRender();
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		// Checked before the step sees it: the lists would read Ctrl+C as their cancel, which here is "not now".
		if (kb.matches(keyData, "app.clear")) {
			this.options.onLeave();
			return;
		}
		if (kb.matches(keyData, "tui.input.tab")) {
			this.toggleBreadth();
			return;
		}
		if (kb.matches(keyData, "app.modal.back")) {
			// Back from every provider, or from the short list to the question that offered something found.
			if (this.activeStep === "connect" && this.connectView === "all") {
				this.showConnect("list");
				return;
			}
			if (this.activeStep === "connect" && this.connectView === "list" && this.found) {
				this.showConnect("question");
				return;
			}
			this.options.onBack();
			return;
		}
		this.activeBody.handleInput(keyData);
	}
}
