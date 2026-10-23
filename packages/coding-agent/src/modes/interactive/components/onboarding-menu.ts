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
import type { ModelRegistry } from "../../../core/model-registry.js";
import {
	API_KEY_ROW,
	firstRunWelcome,
	NEVER_BILLS_FOR_MODELS,
	ONBOARDING_STEPS,
	type OnboardingStep,
	SKIP_ROW,
	type SpendCap,
} from "../onboarding-steps.js";
import { theme } from "../theme/theme.js";
import { keyText } from "./keybinding-hints.js";
import { getMenuPanelInnerWidth } from "./menu-panel.js";
import { shouldTreatAsBack } from "./modal-back.js";
import { ModelSelectorComponent } from "./model-selector.js";
import { type AuthSelectorAction, type AuthSelectorProvider, OAuthSelectorComponent } from "./oauth-selector.js";
import {
	type OnboardingReadyChoice,
	OnboardingReadyComponent,
	type OnboardingReadySummary,
} from "./onboarding-ready.js";
import { OnboardingSpendCapComponent } from "./onboarding-spend-cap.js";
import { type RelaySignInAction, RelaySignInComponent, type RelaySignInState } from "./relay-sign-in.js";
import { type MachineWord, machineWord } from "./spend-gate-panel.js";

/**
 * The first step is named for what it connects, a model provider: with a Relay account step on the same bar, "sign
 * in" alone read as either of the two sign-ins. "Connect" is still kept for repositories (PLAN §9).
 */
const STEP_LABELS: Record<OnboardingStep, string> = {
	connect: "model provider",
	choose: "model",
	cap: "spend cap",
	relay: "Relay account",
	ready: "ready",
};

/** What the Relay account step says (D-71): not needed to start, asked for after $20 of work, or now. */
function relayStepSubtitle(machine: MachineWord): string {
	return `You don't need one to start. Relay is free. Once you've done $20 of work on this ${machine}, we'll ask you to sign in with GitHub. Or do it now and never think about it again.`;
}

/** What the Relay account step says when it comes first (D-81): sign in, then connect a model. */
export const SIGN_IN_FIRST_SUBTITLE =
	"First, sign in to Relay. It's free, and you can use GitHub, Google or Agent ID. Then you'll connect a model.";

/** The first step's title when the Relay account comes first, and the welcome is on it. */
export const CONNECT_AFTER_SIGN_IN_TITLE = "Connect a model";

/**
 * The rows after the sign-ins on the first list: the API key (D-64), after every subscription and never pre-selected,
 * then Skip, which puts first run off rather than failing it.
 */
export const ONBOARDING_CONNECT_ACTIONS: ReadonlyArray<AuthSelectorAction> = [
	{ id: "api-key", label: API_KEY_ROW.label, detail: API_KEY_ROW.detail, neverPreselected: true },
	{ id: "skip", label: SKIP_ROW.label, detail: SKIP_ROW.detail },
];

/** The first-run row for people who pay for Claude Pro/Max, named for what they have. */
export const ONBOARDING_CLAUDE_PLAN_ROW = {
	label: "Claude Pro/Max",
	detail: "sign in with your Claude account",
} as const;

/**
 * With the Claude plan route on (the default; RELAY_CLAUDE_PLAN=0 or the catalogue's switch turns it off), its row
 * leads the list and is the one selected when it opens: signing in with a Claude plan is the main way Relay is used.
 */
export function onboardingConnectActions(withClaudePlan: boolean): ReadonlyArray<AuthSelectorAction> {
	if (!withClaudePlan) return ONBOARDING_CONNECT_ACTIONS;
	return [
		{
			id: "claude-plan",
			label: ONBOARDING_CLAUDE_PLAN_ROW.label,
			detail: ONBOARDING_CLAUDE_PLAN_ROW.detail,
			first: true,
		},
		...ONBOARDING_CONNECT_ACTIONS,
	];
}

/** The full list already has a key row per provider; it keeps only the way out. */
const ONBOARDING_ALL_PROVIDER_ACTIONS: ReadonlyArray<AuthSelectorAction> = [
	{ id: "skip", label: SKIP_ROW.label, detail: SKIP_ROW.detail },
];

/**
 * The progress line above every step.
 *
 * It reports state rather than decorating: a step is done, current, or still
 * ahead, and the glyphs come from the vocabulary already used elsewhere in this
 * UI so it reads the same as the rest of the app.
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
		const active = this.getActiveStep();
		const labels = this.steps.map((step, index) => {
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
		// Esc is the explicit "not now" (PLAN §9): it settles first run as surely as finishing it. On the optional Relay
		// account it skips that step alone, and the last step follows.
		const cancelWord = active === "relay" ? " skip" : " not now";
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
	/** The short list shown first. */
	connectOptions: AuthSelectorProvider[];
	/** Every provider, one keypress away. */
	allProviderOptions: AuthSelectorProvider[];
	recommendedModels: ReadonlyArray<Model<Api>>;
	allAvailableModels: ReadonlyArray<Model<Api>>;
	configuredProviders: ReadonlySet<string>;
	currentModel: Model<Api> | undefined;
	readySummary: OnboardingReadySummary;
	/** The steps this run walks, in order: every one unless the caller leaves the Relay account out. */
	steps?: ReadonlyArray<OnboardingStep>;
	/**
	 * Sign in first (D-81): the Relay account is the first step and carries the welcome; connecting a model follows.
	 * Set only when `steps` starts with "relay".
	 */
	signInFirst?: boolean;
	initialStep: OnboardingStep;
	getRows?: () => number;
	requestRender: () => void;
	onSelectProvider: (provider: AuthSelectorProvider) => void;
	/** The API-key row. */
	onApiKey: () => void;
	/** The Skip row: first run put off, as Esc does. */
	onSkip: () => void;
	/** The Claude Pro/Max row, first in the list; set only while that route is on. */
	onClaudePlan?: () => void;
	/** Set where no browser can be used: the sign-in lists put device codes first and say why (PROV-06). */
	noBrowserSubtitle?: string;
	/** A line under the welcome, on its own: the anonymous counts' one-time notice (D-72). */
	welcomeNotice?: string;
	onSelectModel: (model: Model<Api>) => void;
	/** The answer typed at the spend-cap step, empty for the default shown. */
	onSpendCap: (answer: string) => void;
	/** A choice on the Relay account step's sign-in screen; the caller runs the sign-in and sends back its states. */
	onRelayAction: (action: RelaySignInAction) => void;
	/** False where no browser can be used: the Relay account step offers no page to open again. */
	relayOpenBrowser?: boolean;
	onReadyChoice: (choice: OnboardingReadyChoice) => void;
	onBack: () => void;
	/** Esc: "not now", which settles first run. */
	onCancel: () => void;
	/** The app's interrupt key (Ctrl+C): leaving part-way, so the next start opens on this step again. */
	onLeave: () => void;
}

/**
 * First-run setup as four or five steps in one mounted overlay.
 *
 * The bodies are built once and swapped, exactly as ConfigurationMenuComponent
 * swaps tabs. This is not a stylistic choice: a stack of overlays would have to
 * hide the previous step to show the next, and ENG-4658 pins that an onboarding
 * overlay is never hidden while a login is in flight. With no hide() anywhere in
 * the flow, that whole class of focus race is unreachable rather than merely
 * avoided.
 */
export class OnboardingMenuComponent extends Container implements Focusable {
	private readonly bodies: {
		connect: OAuthSelectorComponent;
		connectAll: OAuthSelectorComponent;
		choose: ModelSelectorComponent;
		cap: OnboardingSpendCapComponent;
		relay: RelaySignInComponent;
		ready: OnboardingReadyComponent;
	};
	private activeStep: OnboardingStep;
	private showingAllProviders = false;
	private showingAllModels = false;
	private readonly completed = new Set<OnboardingStep>();
	private _focused = false;
	private renderWidth = 78;

	constructor(private readonly options: OnboardingMenuOptions) {
		super();
		this.activeStep = options.initialStep;
		const steps = options.steps ?? ONBOARDING_STEPS;
		const signInFirst = options.signInFirst === true;
		// Opening part-way (resumed, or with a provider already there) means the steps before it were done. Not the Relay
		// account: a machine still on the bar was not signed in, so that step was skipped, not done.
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
		const tabKey = keyText("tui.input.tab", { primaryOnly: true });
		const onSelectAction = (action: AuthSelectorAction) => {
			if (action.id === "api-key") options.onApiKey();
			else if (action.id === "skip") options.onSkip();
			else if (action.id === "claude-plan") options.onClaudePlan?.();
		};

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
				// The welcome line, and what the rows below say: a subscription first, an API key as the last way in. With sign in
				// first, the welcome was on the step before.
				title: signInFirst ? CONNECT_AFTER_SIGN_IN_TITLE : firstRunWelcome(VERSION),
				subtitle: `Sign in to a model provider to get started. ${NEVER_BILLS_FOR_MODELS}${options.noBrowserSubtitle ? ` ${options.noBrowserSubtitle}` : ""} ${tabKey} for every provider.${options.welcomeNotice && !signInFirst ? `\n\n${options.welcomeNotice}` : ""}`,
				searchPlaceholder: "Search providers",
				actions: onboardingConnectActions(options.onClaudePlan !== undefined),
				onSelectAction,
				preferDeviceCode: options.noBrowserSubtitle !== undefined,
			},
		);
		// A second instance rather than a list swap: OAuthSelectorComponent has no
		// updateProviders, and refresh() only re-sorts the providers it was built with.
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
				title: "All providers",
				subtitle: `Every provider Relay supports. ${tabKey} for the shorter list.`,
				searchPlaceholder: "Search providers",
				actions: ONBOARDING_ALL_PROVIDER_ACTIONS,
				onSelectAction,
				preferDeviceCode: options.noBrowserSubtitle !== undefined,
			},
		);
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
				// The stock subtitle says "all models across supported providers",
				// which is untrue of the short list this step opens on. One sentence
				// that holds in both states beats one that is wrong in whichever
				// state the user is not in.
				subtitle: `Picked for what you signed in to. ${tabKey} switches between these and every model.`,
			},
		);
		const cap = new OnboardingSpendCapComponent(options.onSpendCap, options.onCancel, { header: stepBar });
		// The same sign-in screen as /account login, under the step bar. First (D-81), it carries the welcome.
		const relay = new RelaySignInComponent({ phase: "idle" }, options.onRelayAction, {
			header: stepBar,
			getHeaderRows,
			getRows: options.getRows,
			openBrowser: options.relayOpenBrowser ?? true,
			title: signInFirst ? firstRunWelcome(VERSION) : "Your Relay account",
			subtitle: signInFirst
				? `${SIGN_IN_FIRST_SUBTITLE}${options.welcomeNotice ? `\n\n${options.welcomeNotice}` : ""}`
				: relayStepSubtitle(machineWord()),
			idleLines: [
				`We see this ${machineWord()}'s name and what each session cost. Never your code or your prompts.`,
			],
			idleChoices: signInFirst
				? { signIn: "Sign in", skip: "Not now" }
				: { signIn: "Sign in with GitHub now", skip: "Later" },
			escapeOnlyHint: true,
		});
		const ready = new OnboardingReadyComponent(options.readySummary, options.onReadyChoice, options.onCancel, {
			header: stepBar,
			getHeaderRows,
			getRows: options.getRows,
		});

		this.bodies = { connect, connectAll, choose, cap, relay, ready };
		this.addChild(this.activeBody);
	}

	private get activeBody():
		| OAuthSelectorComponent
		| ModelSelectorComponent
		| OnboardingSpendCapComponent
		| RelaySignInComponent
		| OnboardingReadyComponent {
		if (this.activeStep === "connect") {
			return this.showingAllProviders ? this.bodies.connectAll : this.bodies.connect;
		}
		if (this.activeStep === "choose") return this.bodies.choose;
		if (this.activeStep === "cap") return this.bodies.cap;
		if (this.activeStep === "relay") return this.bodies.relay;
		return this.bodies.ready;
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

	/** Swap between the curated and full lists on the current step. */
	private toggleBreadth(): void {
		if (this.activeStep === "connect") {
			this.swapBody(() => {
				this.showingAllProviders = !this.showingAllProviders;
			});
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

	/** The spend cap Enter accepts, once policies.json has been read. */
	setSpendCapProposal(cap: SpendCap): void {
		this.bodies.cap.setProposed(cap);
		this.options.requestRender();
	}

	/** Why the spend-cap answer was not taken; the step stays open. */
	showSpendCapProblem(message: string): void {
		this.bodies.cap.showProblem(message);
		this.options.requestRender();
	}

	/** The Relay account step's sign-in, as its driver reports it. */
	setRelaySignInState(state: RelaySignInState): void {
		this.bodies.relay.setState(state);
		this.options.requestRender();
	}

	updateReadySummary(summary: OnboardingReadySummary): void {
		this.bodies.ready.updateSummary(summary);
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
		// On the spend cap's line, left moves the cursor until the cursor is at the start, as in every dialog field.
		if (
			kb.matches(keyData, "app.modal.back") &&
			(this.activeStep !== "cap" || shouldTreatAsBack(keyData, this.bodies.cap.getInput()))
		) {
			this.options.onBack();
			return;
		}
		this.activeBody.handleInput(keyData);
	}
}
