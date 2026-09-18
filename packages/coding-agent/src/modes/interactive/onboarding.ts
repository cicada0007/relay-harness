import type { Api, Model } from "@relay/ai";
import type { AuthStatus } from "../../core/auth-storage.js";

export interface OnboardingSettingsReader {
	getOnboardingShown(): boolean;
	/** The step first-run setup was left on, part-way; undefined when it never started or was settled. */
	getOnboardingStep(): string | undefined;
}

export interface OnboardingModelRegistryReader {
	refresh(): void;
	hasConfiguredAuth(model: Model<Api>): boolean;
	getProviderAuthStatus(provider: string): AuthStatus;
}

export interface OnboardingStartupState {
	settingsManager: OnboardingSettingsReader;
	modelRegistry: OnboardingModelRegistryReader;
	model: Model<Api> | undefined;
}

export function isOnboardingModelReady(state: OnboardingStartupState): boolean {
	return state.model !== undefined && state.modelRegistry.hasConfiguredAuth(state.model);
}

/**
 * Whether this start opens first-run setup.
 *
 * Settled means never again: it was finished, or put off with "not now". Left part-way (the terminal closed, the
 * process quit) means it resumes, even once a model is ready: a sign-in that worked before the terminal closed has
 * still not had its model, spend cap or last screen (PLAN §8, "Terminal closed mid-onboarding").
 */
export function shouldRunOnboarding(state: OnboardingStartupState): boolean {
	if (state.settingsManager.getOnboardingShown()) {
		return false;
	}
	if (state.settingsManager.getOnboardingStep() !== undefined) {
		return true;
	}
	state.modelRegistry.refresh();
	return !isOnboardingModelReady(state);
}
