import type { Api, Model } from "@relay/ai";
import { describe, expect, it } from "vitest";
import { defaultModelPerProvider } from "../src/core/model-resolver.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import {
	getConnectProviderOptions,
	getRecommendedModels,
	RECOMMENDED_CONNECT_PROVIDERS,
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

	/* A FIRST RUN NEVER ASKS FOR A SECRET.
	   This list used to carry two API-key rows, which asked a brand-new user to
	   go and find a key, paste it into a terminal, and then own the consequences
	   of where it ended up — the one step that can leak something, demanded
	   before anyone has seen the product work. Subscription sign-ins ask for
	   nothing the user has to look after.

	   A key is still reachable: the full provider list is one keypress away and
	   `--api-key` exists for CI, where no browser can finish a sign-in. What is
	   pinned here is that nobody is ASKED. */
	it("offers no API-key row on a first run", () => {
		const authTypes = getConnectProviderOptions(all).map((o) => o.authType);

		expect(authTypes).not.toContain("api_key");
		expect(authTypes.every((t) => t === "oauth")).toBe(true);
	});

	it("offers the subscriptions a new user is most likely to already have", () => {
		expect(getConnectProviderOptions(all).map((o) => o.id)).toEqual(["anthropic", "openai-codex", "github-copilot"]);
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
