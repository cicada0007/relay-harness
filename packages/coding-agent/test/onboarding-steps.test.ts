import type { Api, Model } from "@relay/ai";
import { describe, expect, it } from "vitest";
import { defaultModelPerProvider } from "../src/core/model-resolver.js";
import { taskLimitUsd } from "../src/core/relay-credits/limits.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import { onboardingConnectActions } from "../src/modes/interactive/components/onboarding-menu.js";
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
	previousOnboardingStep,
	proposedSpendCap,
	RECOMMENDED_CONNECT_PROVIDERS,
	relayTaskLimitStatusLabel,
	resumeOnboardingStep,
	spendCapStatusLabel,
	taskSpendStatusLabel,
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
	it("offers subscription sign-ins first, then one API-key row that says whose bill it is, then Other…", () => {
		const authTypes = getConnectProviderOptions(all).map((o) => o.authType);

		expect(authTypes).not.toContain("api_key");
		expect(authTypes.every((t) => t === "oauth")).toBe(true);
		expect(onboardingConnectActions(false).map((action) => `${action.label} — ${action.detail}`)).toEqual([
			"API key — bills your platform account",
			"Other… — every provider Relay supports",
		]);
		expect(onboardingConnectActions(false)[0]).toMatchObject({ label: API_KEY_ROW.label, neverPreselected: true });
		expect(onboardingConnectActions(true).map((action) => action.label)).toEqual([
			"Claude Pro/Max",
			"API key",
			"Other…",
		]);
		expect(onboardingConnectActions(true)[0]).toMatchObject({ first: true });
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

describe("resumeOnboardingStep", () => {
	it("opens on the step first run was left on", () => {
		for (const step of ONBOARDING_STEPS) {
			expect(resumeOnboardingStep(step, true)).toBe(step);
		}
	});

	it("with no AI any more, the model opens on Connect AI; the agents, the repo and its rules need none", () => {
		expect(resumeOnboardingStep("choose", false)).toBe("connect");
		expect(resumeOnboardingStep("connect", false)).toBe("connect");
		for (const step of ["agents", "repo", "prefs"] as const) expect(resumeOnboardingStep(step, false)).toBe(step);
	});

	it("opens on the first step when nothing was saved", () => {
		expect(resumeOnboardingStep(undefined, true)).toBe("connect");
		expect(resumeOnboardingStep(undefined, false, onboardingSteps(true))).toBe("agents");
	});

	it("reads an older first run's spend cap or last screen as past the model: the repo is next", () => {
		expect(resumeOnboardingStep("cap", true, onboardingSteps(false))).toBe("repo");
		expect(resumeOnboardingStep("ready", true, onboardingSteps(true))).toBe("repo");
		expect(resumeOnboardingStep("cap", false, onboardingSteps(true))).toBe("agents");
	});

	it("opens on the agents when it was left on the Relay account and the machine has signed in since", () => {
		expect(resumeOnboardingStep("relay", true, onboardingSteps(false))).toBe("relay");
		expect(resumeOnboardingStep("relay", true, onboardingSteps(true))).toBe("agents");
		expect(resumeOnboardingStep("relay", false, onboardingSteps(true))).toBe("agents");
	});
});

describe("onboardingSteps", () => {
	it("with sign in first off, offers the Relay account last, only to a machine not signed in to Relay", () => {
		expect(onboardingSteps(false)).toEqual(["agents", "connect", "choose", "repo", "prefs", "relay"]);
		expect(onboardingSteps(true)).toEqual(["agents", "connect", "choose", "repo", "prefs"]);
		const today = onboardingSteps(false);
		expect(nextOnboardingStep(today, "prefs")).toBe("relay");
		expect(nextOnboardingStep(today, "relay")).toBeUndefined();
		expect(previousOnboardingStep(today, "relay")).toBe("prefs");
	});

	it("with sign in first (D-81), starts a machine not signed in with the Relay account, then the agents, the repo and its rules", () => {
		expect(onboardingSteps(false, true)).toEqual(["relay", "agents", "connect", "choose", "repo", "prefs"]);
		expect(onboardingSteps(true, true)).toEqual(["agents", "connect", "choose", "repo", "prefs"]);
		const first = onboardingSteps(false, true);
		expect(nextOnboardingStep(first, "relay")).toBe("agents");
		expect(nextOnboardingStep(first, "choose")).toBe("repo");
		expect(nextOnboardingStep(first, "prefs")).toBeUndefined();
		expect(previousOnboardingStep(first, "relay")).toBeUndefined();
	});

	it("with sign in first, opens on signing in unless first run was left on a later step", () => {
		const first = onboardingSteps(false, true);
		expect(resumeOnboardingStep(undefined, false, first)).toBe("relay");
		expect(resumeOnboardingStep(undefined, true, first)).toBe("relay");
		expect(resumeOnboardingStep("relay", true, first)).toBe("relay");
		expect(resumeOnboardingStep("account", true, first)).toBe("relay");
		expect(resumeOnboardingStep("cap", true, first)).toBe("relay");
		expect(resumeOnboardingStep("connect", false, first)).toBe("connect");
		expect(resumeOnboardingStep("choose", true, first)).toBe("choose");
		expect(resumeOnboardingStep("choose", false, first)).toBe("connect");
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

	it("is said in the status line as the founder wrote it", () => {
		expect(spendCapStatusLabel(25)).toBe("cap $25 a task");
		expect(spendCapStatusLabel(12.5)).toBe("cap $12.50 a task");
		expect(spendCapStatusLabel(undefined)).toBeUndefined();
	});

	it("on Relay's own models, or nothing connected with them on, says the plan's task limit, never the $25 cap", () => {
		const cap = spendCapStatusLabel(FIRST_RUN_SPEND_CAP.perTaskUsd);
		const label = (input: {
			provider: string | undefined;
			ownConnected?: boolean;
			relayOn?: boolean;
			plan?: "free" | "pro" | "team";
		}) =>
			taskSpendStatusLabel({
				provider: input.provider,
				ownConnected: input.ownConnected ?? false,
				relayModelsOn: () => input.relayOn ?? true,
				planLimitUsd: () => taskLimitUsd(input.plan ?? "free"),
				onPlan: false,
				capLabel: cap,
			});
		expect(label({ provider: "relay" })).toBe("limit $0.50 a task");
		expect(label({ provider: "relay", plan: "pro" })).toBe("limit $5 a task");
		expect(label({ provider: "relay", plan: "team" })).toBe("limit $10 a task");
		expect(relayTaskLimitStatusLabel(7.5)).toBe("limit $7.50 a task");
		// 20 Nov 2026: the same account says the same thing in every folder, read credits or not, model chosen or not.
		expect(label({ provider: undefined, plan: "pro" })).toBe("limit $5 a task");
		expect(label({ provider: "anthropic", ownConnected: false, plan: "pro" })).toBe("limit $5 a task");
		// The person's own provider, connected, or Relay's models off: the person's own cap, as before.
		expect(label({ provider: "anthropic", ownConnected: true })).toBe("cap $25 a task");
		expect(label({ provider: undefined, relayOn: false })).toBe("cap $25 a task");
		// On a Claude or ChatGPT plan nothing in dollars (decision 4), unless the chat runs on Relay's models.
		const onPlan = (provider: string) =>
			taskSpendStatusLabel({
				provider,
				ownConnected: true,
				relayModelsOn: () => true,
				planLimitUsd: () => 0.5,
				onPlan: true,
				capLabel: cap,
			});
		expect(onPlan("anthropic")).toBeUndefined();
		expect(onPlan("relay")).toBe("limit $0.50 a task");
	});
});
