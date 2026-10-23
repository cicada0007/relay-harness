import type { Api, Model } from "@relay/ai";
import { describe, expect, it } from "vitest";
import { defaultModelPerProvider } from "../src/core/model-resolver.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import { ONBOARDING_CONNECT_ACTIONS } from "../src/modes/interactive/components/onboarding-menu.js";
import {
	API_KEY_ROW,
	describeSpendCap,
	FIRST_RUN_API_KEY_PROVIDERS,
	FIRST_RUN_SPEND_CAP,
	getConnectProviderOptions,
	getRecommendedModels,
	nextOnboardingStep,
	ONBOARDING_STEPS,
	onboardingSteps,
	parseSpendCapAnswer,
	previousOnboardingStep,
	proposedSpendCap,
	RECOMMENDED_CONNECT_PROVIDERS,
	resumeOnboardingStep,
} from "../src/modes/interactive/onboarding-steps.js";

function model(provider: string, id: string, overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_000,
		...overrides,
	} as Model<Api>;
}

function option(id: string, authType: "oauth" | "api_key", name = id): AuthSelectorProvider {
	return { id, name, authType };
}

describe("getConnectProviderOptions", () => {
	const all: AuthSelectorProvider[] = [
		option("zai", "api_key"),
		option("openai", "api_key"),
		option("github-copilot", "oauth"),
		option("amazon-bedrock", "api_key"),
		option("anthropic", "api_key"),
		option("google-vertex", "api_key"),
		option("anthropic", "oauth"),
		option("openai-codex", "oauth"),
	];

	it("returns the recommended providers in declared order, not caller order", () => {
		expect(getConnectProviderOptions(all).map((o) => `${o.id}:${o.authType}`)).toEqual(
			RECOMMENDED_CONNECT_PROVIDERS.map((p) => `${p.id}:${p.authType}`),
		);
	});

	/* A FIRST RUN LEADS WITH SIGNING IN, AND SHOWS THE KEY LAST.
	   This list used to carry two API-key rows among the sign-ins, which asked a
	   brand-new user to go and find a key before anyone had seen the product
	   work. The sign-in options are still subscriptions only. D-64 (amending
	   D-54's "subscription only") adds ONE visible row after them, "API key —
	   bills your platform account", which is never the row selected when the list
	   opens and leads to the masked key entry. What is pinned here: the sign-ins
	   are subscriptions, and the key is the one row that follows them, before
	   Skip, which is a way out rather than a way in. */
	it("offers subscription sign-ins first, then one API-key row that says whose bill it is", () => {
		const authTypes = getConnectProviderOptions(all).map((o) => o.authType);

		expect(authTypes).not.toContain("api_key");
		expect(authTypes.every((t) => t === "oauth")).toBe(true);
		expect(ONBOARDING_CONNECT_ACTIONS.map((action) => `${action.label} — ${action.detail}`)).toEqual([
			"API key — bills your platform account",
			"Skip — I will sign in later with /login",
		]);
		expect(ONBOARDING_CONNECT_ACTIONS[0]).toMatchObject({ label: API_KEY_ROW.label, neverPreselected: true });
		expect(ONBOARDING_CONNECT_ACTIONS[1]?.neverPreselected).toBeUndefined();
	});

	it("offers the subscriptions a new user is most likely to already have", () => {
		expect(getConnectProviderOptions(all).map((o) => o.id)).toEqual(["openai-codex", "github-copilot"]);
	});

	// 0.6.103: Relay's Claude Pro/Max sign-in is removed. Anthropic stays on the key row.
	it("does not offer the removed Claude Pro/Max sign-in, even when the caller lists it", () => {
		const offered = getConnectProviderOptions(all).map((o) => `${o.id}:${o.authType}`);
		expect(offered).not.toContain("anthropic:oauth");
		expect(FIRST_RUN_API_KEY_PROVIDERS).toContain("anthropic");
	});

	it("omits providers whose real setup happens outside this dialog", () => {
		const ids = getConnectProviderOptions(all).map((o) => o.id);
		expect(ids).not.toContain("amazon-bedrock");
		expect(ids).not.toContain("google-vertex");
	});

	it("skips a recommended provider the caller does not offer", () => {
		const withoutCopilot = all.filter((o) => o.id !== "github-copilot");
		expect(getConnectProviderOptions(withoutCopilot).map((o) => o.id)).not.toContain("github-copilot");
	});

	it("returns nothing when no providers are available at all", () => {
		expect(getConnectProviderOptions([])).toEqual([]);
	});
});

describe("getRecommendedModels", () => {
	it("offers only providers the user actually connected", () => {
		const catalog = [model("anthropic", "claude-opus-4-7"), model("openai", "gpt-5.4")];
		const models = getRecommendedModels(new Set(["anthropic"]), catalog);
		expect(models.map((m) => m.provider)).toEqual(["anthropic"]);
	});

	it("leads with the provider's own default model", () => {
		const catalog = [
			model("anthropic", "some-other-model", { reasoning: true, contextWindow: 999_999 }),
			model("anthropic", defaultModelPerProvider.anthropic),
		];
		const models = getRecommendedModels(new Set(["anthropic"]), catalog);
		expect(models[0]?.id).toBe(defaultModelPerProvider.anthropic);
	});

	it("ranks the rest by reasoning, then context window, then cost", () => {
		const catalog = [
			model("openai", "cheap-small"),
			model("openai", "big-context", { contextWindow: 500_000 }),
			model("openai", "thinker", { reasoning: true }),
			model("openai", "big-context-cheaper", {
				contextWindow: 500_000,
				cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0 },
			}),
		];
		const models = getRecommendedModels(new Set(["openai"]), catalog);
		expect(models.map((m) => m.id)).toEqual(["thinker", "big-context-cheaper", "big-context"]);
	});

	it("keeps the list short so a first run is a choice, not a catalogue", () => {
		const catalog = Array.from({ length: 40 }, (_, i) => model("openai", `model-${i}`));
		expect(getRecommendedModels(new Set(["openai"]), catalog)).toHaveLength(3);
	});

	it("orders providers by the codebase's own priority ranking", () => {
		const catalog = [model("openai", "gpt-5.4"), model("anthropic", "claude-opus-4-7")];
		const providers = getRecommendedModels(new Set(["anthropic", "openai"]), catalog).map((m) => m.provider);
		const order = Object.keys(defaultModelPerProvider);
		expect(order.indexOf(providers[0] as string)).toBeLessThan(order.indexOf(providers.at(-1) as string));
	});

	it("still offers a models.json provider that has no default entry", () => {
		const catalog = [model("my-local-gateway", "llama-70b")];
		const models = getRecommendedModels(new Set(["my-local-gateway"]), catalog);
		expect(models.map((m) => m.id)).toEqual(["llama-70b"]);
	});

	it("survives a default id that is not in the catalogue", () => {
		// The exact rot this function exists to avoid: claude-sonnet-4.5 ships for
		// github-copilot but not for anthropic. A missing id must degrade to ranking,
		// never to an empty list or a crash.
		const catalog = [model("anthropic", "claude-sonnet-4-6", { reasoning: true })];
		const models = getRecommendedModels(new Set(["anthropic"]), catalog);
		expect(models.map((m) => m.id)).toEqual(["claude-sonnet-4-6"]);
	});

	it("returns nothing when the user has connected nothing", () => {
		expect(getRecommendedModels(new Set(), [model("anthropic", "claude-opus-4-7")])).toEqual([]);
	});
});

describe("resumeOnboardingStep", () => {
	it("opens on the step first run was left on", () => {
		for (const step of ONBOARDING_STEPS) {
			expect(resumeOnboardingStep(step, true)).toBe(step);
		}
	});

	it("opens on signing in when no provider is there any more, whatever was saved", () => {
		for (const step of ONBOARDING_STEPS) {
			expect(resumeOnboardingStep(step, false)).toBe("connect");
		}
	});

	it("reads a step from another version as nothing saved", () => {
		expect(resumeOnboardingStep("account", true)).toBe("choose");
		expect(resumeOnboardingStep("account", false)).toBe("connect");
	});

	it("starts fresh at choosing a model when a provider is already there", () => {
		expect(resumeOnboardingStep(undefined, true)).toBe("choose");
		expect(resumeOnboardingStep(undefined, false)).toBe("connect");
	});

	it("opens on the last screen when it was left on the Relay account and the machine has signed in since", () => {
		expect(resumeOnboardingStep("relay", true, onboardingSteps(false))).toBe("relay");
		expect(resumeOnboardingStep("relay", true, onboardingSteps(true))).toBe("ready");
		expect(resumeOnboardingStep("cap", true, onboardingSteps(true))).toBe("cap");
		expect(resumeOnboardingStep("relay", false, onboardingSteps(true))).toBe("connect");
	});
});

describe("onboardingSteps", () => {
	it("offers the Relay account, before the last screen, only to a machine not signed in to Relay", () => {
		expect(onboardingSteps(false)).toEqual(["connect", "choose", "cap", "relay", "ready"]);
		expect(onboardingSteps(true)).toEqual(["connect", "choose", "cap", "ready"]);
	});

	it("with sign in first (D-81), starts a machine not signed in with the Relay account, and changes nothing else", () => {
		expect(onboardingSteps(false, false)).toEqual(["connect", "choose", "cap", "relay", "ready"]);
		expect(onboardingSteps(false, true)).toEqual(["relay", "connect", "choose", "cap", "ready"]);
		expect(onboardingSteps(true, true)).toEqual(["connect", "choose", "cap", "ready"]);
		const first = onboardingSteps(false, true);
		expect(nextOnboardingStep(first, "relay")).toBe("connect");
		expect(nextOnboardingStep(first, "cap")).toBe("ready");
		expect(previousOnboardingStep(first, "ready")).toBe("cap");
		expect(previousOnboardingStep(first, "relay")).toBeUndefined();
		const today = onboardingSteps(false);
		expect(nextOnboardingStep(today, "cap")).toBe("relay");
		expect(nextOnboardingStep(today, "relay")).toBe("ready");
		expect(previousOnboardingStep(today, "ready")).toBe("relay");
	});

	it("with sign in first, opens on signing in unless first run was left on a later step", () => {
		const first = onboardingSteps(false, true);
		expect(resumeOnboardingStep(undefined, false, first)).toBe("relay");
		expect(resumeOnboardingStep(undefined, true, first)).toBe("relay");
		expect(resumeOnboardingStep("relay", true, first)).toBe("relay");
		expect(resumeOnboardingStep("account", true, first)).toBe("relay");
		expect(resumeOnboardingStep("connect", false, first)).toBe("connect");
		expect(resumeOnboardingStep("cap", true, first)).toBe("cap");
		expect(resumeOnboardingStep("cap", false, first)).toBe("connect");
	});
});

describe("the spend-cap question", () => {
	it("proposes PLAN F1's cap on a machine with none", () => {
		expect(FIRST_RUN_SPEND_CAP).toEqual({ perTaskUsd: 25, perDayUsd: 100 });
		expect(proposedSpendCap({})).toEqual(FIRST_RUN_SPEND_CAP);
		expect(describeSpendCap(FIRST_RUN_SPEND_CAP)).toBe("$25 per task, $100 per day");
	});

	it("proposes the ceilings already set, so Enter never changes a cap somebody chose", () => {
		expect(proposedSpendCap({ maxUsdPerTask: 5, maxUsdPerDay: 40 })).toEqual({ perTaskUsd: 5, perDayUsd: 40 });
		expect(proposedSpendCap({ maxUsdPerTask: 250 })).toEqual({ perTaskUsd: 250, perDayUsd: 250 });
		expect(proposedSpendCap({ maxUsdPerDay: 10 })).toEqual({ perTaskUsd: 10, perDayUsd: 10 });
	});

	it("takes Enter alone as the cap shown", () => {
		expect(parseSpendCapAnswer("", { perTaskUsd: 5, perDayUsd: 40 })).toEqual({
			kind: "cap",
			cap: { perTaskUsd: 5, perDayUsd: 40 },
		});
		expect(parseSpendCapAnswer("   ", FIRST_RUN_SPEND_CAP)).toEqual({ kind: "cap", cap: FIRST_RUN_SPEND_CAP });
	});

	it("reads one amount as the task's cap and two as the task's and the day's, with or without dollar signs", () => {
		expect(parseSpendCapAnswer("10", FIRST_RUN_SPEND_CAP)).toEqual({
			kind: "cap",
			cap: { perTaskUsd: 10, perDayUsd: 100 },
		});
		expect(parseSpendCapAnswer("$10, $50", FIRST_RUN_SPEND_CAP)).toEqual({
			kind: "cap",
			cap: { perTaskUsd: 10, perDayUsd: 50 },
		});
		expect(parseSpendCapAnswer("2.5 20", FIRST_RUN_SPEND_CAP)).toEqual({
			kind: "cap",
			cap: { perTaskUsd: 2.5, perDayUsd: 20 },
		});
		expect(describeSpendCap({ perTaskUsd: 2.5, perDayUsd: 20 })).toBe("$2.50 per task, $20 per day");
	});

	it("takes none as no cap", () => {
		expect(parseSpendCapAnswer("None", FIRST_RUN_SPEND_CAP)).toEqual({ kind: "none" });
	});

	it("refuses what is not one or two positive amounts, and a task above its day, saying what it wants", () => {
		for (const answer of ["ten", "0", "-5", "1 2 3", "$"]) {
			const parsed = parseSpendCapAnswer(answer, FIRST_RUN_SPEND_CAP);
			expect(parsed.kind).toBe("invalid");
			if (parsed.kind === "invalid")
				expect(parsed.message).toContain("Enter alone keeps $25 per task, $100 per day");
		}
		expect(parseSpendCapAnswer("50 20", FIRST_RUN_SPEND_CAP)).toEqual({
			kind: "invalid",
			message: "The per-task cap of $50 is above the daily cap of $20. Give the day at least as much.",
		});
	});
});
