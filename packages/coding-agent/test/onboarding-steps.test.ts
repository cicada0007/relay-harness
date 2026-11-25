import type { Api, Model } from "@relay/ai";
import { describe, expect, it } from "vitest";
import { defaultModelPerProvider } from "../src/core/model-resolver.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import { onboardingConnectActions } from "../src/modes/interactive/components/onboarding-menu.js";
import {
	describeSpendCap,
	FIRST_RUN_API_KEY_PROVIDERS,
	FIRST_RUN_SPEND_CAP,
	getConnectProviderOptions,
	getRecommendedModels,
	onboardingSteps,
	PICKER_API_KEY_ROW,
	proposedSpendCap,
	RECOMMENDED_CONNECT_PROVIDERS,
	resumeOnboardingStep,
	statusMoneyMode,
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
	   The sign-in options are subscriptions only. D-64 (amending D-54's "subscription only") adds ONE visible row after
	   them, "API key — bills your platform account", which is never the row selected when the list opens. Since 24 Oct
	   2026 (D-81's amendment) Other… follows it, the way to every provider, and Esc is the way out: there is no Skip
	   row. With the Claude plan route on, Claude Pro/Max leads. */
	it("offers subscription sign-ins first, then one API-key row that names its platforms, then Something else", () => {
		const authTypes = getConnectProviderOptions(all).map((o) => o.authType);

		expect(authTypes).not.toContain("api_key");
		expect(authTypes.every((t) => t === "oauth")).toBe(true);
		// Worded by the TUI craft spec §3.3 (25 Nov 2026).
		expect(onboardingConnectActions(false).map((action) => `${action.label} — ${action.detail}`)).toEqual([
			"An API key — Anthropic, OpenAI or Google",
			"Something else — every provider Relay supports",
		]);
		expect(onboardingConnectActions(false)[0]).toMatchObject({
			label: PICKER_API_KEY_ROW.label,
			neverPreselected: true,
		});
		expect(onboardingConnectActions(true).map((action) => action.label)).toEqual([
			"Claude",
			"An API key",
			"Something else",
		]);
		expect(onboardingConnectActions(true)[0]).toMatchObject({ first: true });
		// Relay's models lead whenever they are on, ready or needing credits (spec §4, product call 3).
		expect(
			onboardingConnectActions(true, { state: "ready", balance: 9.55 }).map(
				(action) => `${action.label} — ${action.detail}`,
			),
		).toEqual([
			"Relay's models — $9.55 of credits, nothing to set up",
			"Claude — your Pro or Max plan",
			"An API key — Anthropic, OpenAI or Google",
			"Something else — every provider Relay supports",
		]);
		expect(onboardingConnectActions(false, { state: "needs-credits" })[0]).toMatchObject({
			label: "Relay's models",
			detail: "add credits: relay topup",
			first: true,
		});
	});

	it("shows three choices at most before Other…: one sign-in beside Claude Pro/Max, two without it", () => {
		expect(getConnectProviderOptions(all, 1).map((o) => o.id)).toEqual(["openai-codex"]);
		expect(getConnectProviderOptions(all, 2).map((o) => o.id)).toEqual(["openai-codex", "github-copilot"]);
	});

	it("offers the subscriptions a new user is most likely to already have", () => {
		expect(getConnectProviderOptions(all).map((o) => o.id)).toEqual(["openai-codex", "github-copilot"]);
	});

	// 0.6.103: Relay's old Claude OAuth sign-in is removed; Claude Pro/Max is the Claude plan route's own row. Anthropic
	// stays on the key row.
	it("does not offer the removed Claude OAuth sign-in, even when the caller lists it", () => {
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

describe("the steps first run can show (auto setup, 23 Nov 2026)", () => {
	it("signs a machine in first only with sign in first on and no Relay account; the AI and its model follow", () => {
		expect(onboardingSteps(false, true)).toEqual(["relay", "connect", "choose"]);
		expect(onboardingSteps(true, true)).toEqual(["connect", "choose"]);
		// Sign in first off: D-71 asks for the account after $20 of work, never in first run.
		expect(onboardingSteps(false)).toEqual(["connect", "choose"]);
		expect(onboardingSteps(true)).toEqual(["connect", "choose"]);
	});

	it("opens on signing in while it is needed, else on the AI, whatever an older first run saved", () => {
		expect(resumeOnboardingStep(onboardingSteps(false, true))).toBe("relay");
		expect(resumeOnboardingStep(onboardingSteps(true, true))).toBe("connect");
		expect(resumeOnboardingStep(onboardingSteps(false))).toBe("connect");
	});
});

describe("the spend cap, set without asking", () => {
	it("is PLAN F1's cap on a machine with none", () => {
		expect(FIRST_RUN_SPEND_CAP).toEqual({ perTaskUsd: 25, perDayUsd: 100 });
		expect(proposedSpendCap({})).toEqual(FIRST_RUN_SPEND_CAP);
		expect(describeSpendCap(FIRST_RUN_SPEND_CAP)).toBe("$25 per task, $100 per day");
	});

	it("keeps the ceilings already set, so it never changes a cap somebody chose", () => {
		expect(proposedSpendCap({ maxUsdPerTask: 5, maxUsdPerDay: 40 })).toEqual({ perTaskUsd: 5, perDayUsd: 40 });
		expect(proposedSpendCap({ maxUsdPerTask: 250 })).toEqual({ perTaskUsd: 250, perDayUsd: 250 });
		expect(proposedSpendCap({ maxUsdPerDay: 10 })).toEqual({ perTaskUsd: 10, perDayUsd: 10 });
		expect(describeSpendCap({ perTaskUsd: 2.5, perDayUsd: 20 })).toBe("$2.50 per task, $20 per day");
	});

	it("is never said on the status line: the money there is one phrase, chosen by what the chat runs on", () => {
		const mode = (input: {
			provider: string | undefined;
			ownConnected?: boolean;
			relayOn?: boolean;
			onPlan?: boolean;
		}) =>
			statusMoneyMode({
				provider: input.provider,
				onPlan: input.onPlan ?? false,
				ownConnected: input.ownConnected ?? false,
				relayModelsOn: () => input.relayOn ?? true,
			});
		// Relay's own models, or nothing of the person's own connected with Relay's models on: credits and the task limit.
		expect(mode({ provider: "relay" })).toBe("relay");
		expect(mode({ provider: "relay", onPlan: true })).toBe("relay");
		expect(mode({ provider: "anthropic", ownConnected: false })).toBe("relay");
		// The person's own provider, connected: the chat's cost; Relay's models off and nothing connected: nothing.
		expect(mode({ provider: "anthropic", ownConnected: true })).toBe("key");
		expect(mode({ provider: "anthropic", relayOn: false })).toBeUndefined();
		// A Claude or ChatGPT plan: the plan meter.
		expect(mode({ provider: "claude-plan", ownConnected: true, onPlan: true })).toBe("plan");
		// 25 Nov 2026: before the model is known, nothing, whatever else is known ("cap $25 a task" flipped to "limit $5 a
		// task" while the model loaded).
		expect(mode({ provider: undefined })).toBeUndefined();
		expect(mode({ provider: undefined, relayOn: false })).toBeUndefined();
		expect(mode({ provider: undefined, ownConnected: true })).toBeUndefined();
	});
});
