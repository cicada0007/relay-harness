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
	/**
	 * Sign in first (D-81) is on and this machine is not signed in to Relay: first run opens even with a model ready
	 * (a key in the environment), since the Relay account comes before the first task, and it finds that AI for the
	 * person in one question.
	 */
	signInFirstPending?: boolean;
}

export function isOnboardingModelReady(state: OnboardingStartupState): boolean {
	return state.model !== undefined && state.modelRegistry.hasConfiguredAuth(state.model);
}

/**
 * Whether this start opens first-run setup.
 *
 * Settled means never again: it was finished, or put off with "not now". Left part-way (the terminal closed, the
 * process quit) means it resumes, even once a model is ready: a sign-in that worked before the terminal closed has
 * still not had its model or its Relay account (PLAN §8, "Terminal closed mid-onboarding"). Never settled, a machine
 * that sign in first still asks of opens it even with a model ready.
 */
export function shouldRunOnboarding(state: OnboardingStartupState): boolean {
	if (state.settingsManager.getOnboardingShown()) {
		return false;
	}
	if (state.settingsManager.getOnboardingStep() !== undefined) {
		return true;
	}
	if (state.signInFirstPending) {
		return true;
	}
	state.modelRegistry.refresh();
	return !isOnboardingModelReady(state);
}
