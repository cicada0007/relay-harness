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
import type { AuthStorage } from "../../../core/auth-storage.js";
import type { ModelRegistry } from "../../../core/model-registry.js";
import { ONBOARDING_STEPS, type OnboardingStep } from "../onboarding-steps.js";
import { theme } from "../theme/theme.js";
import { keyText } from "./keybinding-hints.js";
import { getMenuPanelInnerWidth } from "./menu-panel.js";
import { ModelSelectorComponent } from "./model-selector.js";
import { type AuthSelectorProvider, OAuthSelectorComponent } from "./oauth-selector.js";
import {
	type OnboardingReadyChoice,
	OnboardingReadyComponent,
	type OnboardingReadySummary,
} from "./onboarding-ready.js";
import { type RelaySignInAction, RelaySignInComponent, type RelaySignInState } from "./relay-sign-in.js";

const STEP_LABELS: Record<OnboardingStep, string> = {
	account: "account",
	connect: "connect",
	choose: "model",
	ready: "ready",
};

/**
 * The progress line above every step.
 *
 * It reports state rather than decorating: a step is done, current, or still
 * ahead, and the glyphs come from the vocabulary already used elsewhere in this
 * UI so it reads the same as the rest of the app.
 */
class OnboardingStepBar implements Component {
	constructor(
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
		const labels = ONBOARDING_STEPS.map((step, index) => {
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
		// Escape does different things on the optional first step and on the rest, so
		// the hint says which. A hint that is wrong on one screen is worse than none.
		const escapeDoes = active === "account" ? " skip sign-in" : " skip setup";
		const hint = `${theme.fg("dim", backKey)}${theme.fg("muted", " back · ")}${theme.fg("dim", cancelKey)}${theme.fg("muted", escapeDoes)}`;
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
	initialAccountState: RelaySignInState;
	recommendedModels: ReadonlyArray<Model<Api>>;
	allAvailableModels: ReadonlyArray<Model<Api>>;
	configuredProviders: ReadonlySet<string>;
	currentModel: Model<Api> | undefined;
	readySummary: OnboardingReadySummary;
	initialStep: OnboardingStep;
	getRows?: () => number;
	requestRender: () => void;
	onAccountAction: (action: RelaySignInAction) => void;
	onSelectProvider: (provider: AuthSelectorProvider) => void;
	onSelectModel: (model: Model<Api>) => void;
	onReadyChoice: (choice: OnboardingReadyChoice) => void;
	onBack: () => void;
	onCancel: () => void;
}

/**
 * First-run setup as three steps in one mounted overlay.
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
		account: RelaySignInComponent;
		connect: OAuthSelectorComponent;
		connectAll: OAuthSelectorComponent;
		choose: ModelSelectorComponent;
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
		const stepBar = new OnboardingStepBar(
			() => this.activeStep,
			(step) => this.completed.has(step),
		);
		const getHeaderRows = () => stepBar.getRowCount(getMenuPanelInnerWidth(this.renderWidth)) + 1;
		const authStatus = (providerId: string) => options.modelRegistry.getProviderAuthStatus(providerId);
		const tabKey = keyText("tui.input.tab", { primaryOnly: true });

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
				title: "Connect a provider",
				subtitle: `Sign in with a subscription, or paste an API key. ${tabKey} for every provider.`,
				searchPlaceholder: "Search providers",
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
				subtitle: `Picked for what you connected. ${tabKey} switches between these and every model.`,
			},
		);
		const ready = new OnboardingReadyComponent(options.readySummary, options.onReadyChoice, options.onCancel, {
			header: stepBar,
			getHeaderRows,
			getRows: options.getRows,
		});

		const account = new RelaySignInComponent(options.initialAccountState, options.onAccountAction, {
			header: stepBar,
			getHeaderRows,
			getRows: options.getRows,
		});

		this.bodies = { account, connect, connectAll, choose, ready };
		this.addChild(this.activeBody);
	}

	private get activeBody():
		| OAuthSelectorComponent
		| ModelSelectorComponent
		| OnboardingReadyComponent
		| RelaySignInComponent {
		if (this.activeStep === "account") return this.bodies.account;
		if (this.activeStep === "connect") {
			return this.showingAllProviders ? this.bodies.connectAll : this.bodies.connect;
		}
		if (this.activeStep === "choose") return this.bodies.choose;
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

	setAccountState(state: RelaySignInState): void {
		this.bodies.account.setState(state);
		this.options.requestRender();
	}

	updateReadySummary(summary: OnboardingReadySummary): void {
		this.bodies.ready.updateSummary(summary);
		this.options.requestRender();
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.input.tab")) {
			this.toggleBreadth();
			return;
		}
		if (kb.matches(keyData, "app.modal.back")) {
			this.options.onBack();
			return;
		}
		this.activeBody.handleInput(keyData);
	}
}
