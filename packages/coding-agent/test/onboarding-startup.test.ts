import type { Api, Model } from "@relay/ai";
import { describe, expect, test } from "vitest";
import type { AuthStatus } from "../src/core/auth-storage.js";
import { type OnboardingStartupState, shouldRunOnboarding } from "../src/modes/interactive/onboarding.js";

function makeModel(provider: string): Model<Api> {
	return { id: "test-model", provider } as Model<Api>;
}

function makeState(overrides: {
	onboardingShown: boolean;
	onboardingStep?: string;
	model: Model<Api> | undefined;
	modelHasAuth?: boolean;
	primeAuthSource?: AuthStatus["source"];
}): OnboardingStartupState {
	return {
		settingsManager: {
			getOnboardingShown: () => overrides.onboardingShown,
			getOnboardingStep: () => overrides.onboardingStep,
		},
		modelRegistry: {
			refresh: () => {},
			hasConfiguredAuth: () => overrides.modelHasAuth ?? false,
			getProviderAuthStatus: () => ({
				configured: overrides.primeAuthSource !== undefined,
				source: overrides.primeAuthSource,
			}),
		},
		model: overrides.model,
	};
}

describe("startup onboarding decision", () => {
	test("runs onboarding on first launch when no model is available", () => {
		expect(shouldRunOnboarding(makeState({ onboardingShown: false, model: undefined }))).toBe(true);
	});

	test("does not reopen onboarding after dismissal when the current model has no local auth", () => {
		expect(
			shouldRunOnboarding(makeState({ onboardingShown: true, model: makeModel("anthropic"), modelHasAuth: false })),
		).toBe(false);
	});

	test("does not reopen onboarding after dismissal when no model is available", () => {
		expect(shouldRunOnboarding(makeState({ onboardingShown: true, model: undefined }))).toBe(false);
	});

	/* PROV-07 item 6: first run left part-way (the terminal closed, the interrupt key) resumes at its step next time,
	   even once a model is ready, because a sign-in that worked has still not had its model, cap or last screen.
	   Settled (finished, Skip, "not now") never reopens, whatever step was last written. */
	test("resumes first run left part-way, even once a model is ready", () => {
		expect(
			shouldRunOnboarding(
				makeState({
					onboardingShown: false,
					onboardingStep: "cap",
					model: makeModel("anthropic"),
					modelHasAuth: true,
				}),
			),
		).toBe(true);
	});

	test("never reopens settled first run, whatever step is still written", () => {
		expect(
			shouldRunOnboarding(makeState({ onboardingShown: true, onboardingStep: "choose", model: undefined })),
		).toBe(false);
	});

	test("does not open for a machine that was ready before first run existed", () => {
		expect(
			shouldRunOnboarding(makeState({ onboardingShown: false, model: makeModel("anthropic"), modelHasAuth: true })),
		).toBe(false);
	});
});
