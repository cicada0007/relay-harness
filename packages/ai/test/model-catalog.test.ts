/**
 * The catalogue parser is the gate every downloaded model passes (the CLI) and every compiled-in model passes
 * (`scripts/sync-models.ts`). These pin what it refuses, and that the bundled list the sync produced has the models
 * that were missing when this was written.
 */

import { describe, expect, it } from "vitest";
import {
	getModel,
	getModels,
	getProviders,
	isModelCompat,
	MAX_MODEL_CATALOG_MODELS,
	parseModelCatalog,
} from "../src/index.js";
import type { KnownProvider } from "../src/types.js";

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "claude-test-1",
		name: "Claude Test 1",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		...overrides,
	};
}

describe("parseModelCatalog", () => {
	it("reads a valid catalogue, and the mirror's extra envelope keys do not bother it", () => {
		// The mirror adds asOf and source beside models; refusing them would refuse every mirrored file.
		const catalog = parseModelCatalog({
			schemaVersion: 1,
			asOf: "2026-09-25",
			source: { repo: "PrimeIntellect-ai/prime-agent-catalog", etag: '"abc"' },
			models: [entry()],
		});
		expect(catalog.models).toHaveLength(1);
		expect(catalog.models[0]).toMatchObject({ provider: "anthropic", id: "claude-test-1" });
	});

	it("refuses schema version 2", () => {
		// A future format may mean something this build cannot read; guessing would be worse than the bundled list.
		expect(() => parseModelCatalog({ schemaVersion: 2, models: [entry()] })).toThrow(/schema version/);
	});

	it("refuses an id or a name with a control character", () => {
		// Ids end up in terminal output and in snapshot text; an escape sequence in one is an injection.
		expect(() => parseModelCatalog({ schemaVersion: 1, models: [entry({ id: "claude\u001b[2Jtest" })] })).toThrow(
			/Invalid model catalog entry/,
		);
		expect(() => parseModelCatalog({ schemaVersion: 1, models: [entry({ name: "Claude\nTest" })] })).toThrow(
			/Invalid model catalog entry/,
		);
	});

	it("refuses a baseUrl with a control character", () => {
		// A newline in a URL is how header injection starts; the transport pin would drop it, but it never gets that far.
		expect(() =>
			parseModelCatalog({ schemaVersion: 1, models: [entry({ baseUrl: "https://api.anthropic.com\r\nX: y" })] }),
		).toThrow(/Invalid model catalog entry/);
	});

	it("refuses two entries with the same provider and id", () => {
		// Which one would win is undefined, so neither does; even when told to skip invalid entries.
		expect(() => parseModelCatalog({ schemaVersion: 1, models: [entry(), entry({ name: "Other" })] })).toThrow(
			/Duplicate/,
		);
		expect(() =>
			parseModelCatalog({ schemaVersion: 1, models: [entry(), entry()] }, { skipInvalidModels: true }),
		).toThrow(/Duplicate/);
	});

	it("refuses an oversized catalogue and an empty one", () => {
		// The cap keeps a hostile file from making a synchronous startup parse slow.
		const models = Array.from({ length: MAX_MODEL_CATALOG_MODELS + 1 }, (_, index) => entry({ id: `m-${index}` }));
		expect(() => parseModelCatalog({ schemaVersion: 1, models })).toThrow(/model count/);
		expect(() => parseModelCatalog({ schemaVersion: 1, models: [] })).toThrow(/model count/);
	});

	it("refuses out-of-range numbers and unknown fields", () => {
		// The per-model schema is strict: a field this build does not know is a field it cannot honour.
		for (const bad of [
			entry({ contextWindow: 0 }),
			entry({ maxTokens: 1.5 }),
			entry({ cost: { input: -1, output: 15, cacheRead: 0, cacheWrite: 0 } }),
			entry({ input: ["text", "text"] }),
			entry({ headers: { Authorization: "Bearer x" } }),
			entry({ surprise: true }),
		]) {
			expect(() => parseModelCatalog({ schemaVersion: 1, models: [bad] })).toThrow(/Invalid model catalog entry/);
		}
	});

	it("skips invalid entries when told to, and keeps the rest", () => {
		// One bad row upstream must not take every other new model with it.
		const catalog = parseModelCatalog(
			{ schemaVersion: 1, models: [entry(), entry({ id: "broken", contextWindow: -5 }), entry({ id: "ok-2" })] },
			{ skipInvalidModels: true },
		);
		expect(catalog.models.map((model) => model.id)).toEqual(["claude-test-1", "ok-2"]);
		expect(() =>
			parseModelCatalog(
				{ schemaVersion: 1, models: [entry({ id: "broken", reasoning: "yes" })] },
				{ skipInvalidModels: true },
			),
		).toThrow(/no compatible entries/);
	});

	it("returns fresh objects carrying only the schema's fields", () => {
		// A cost object may grow upstream; the extra key must not ride into the Model this build prices with.
		const catalog = parseModelCatalog({
			schemaVersion: 1,
			models: [entry({ cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 9 } })],
		});
		expect(catalog.models[0]!.cost).toEqual({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
	});
});

describe("isModelCompat", () => {
	it("takes the compat flags this build types, per api", () => {
		// compat changes a request's shape; a flag with no type here would be silently ignored, so it is refused instead.
		expect(isModelCompat("openai-completions", { supportsStore: false, thinkingFormat: "deepseek" })).toBe(true);
		expect(isModelCompat("anthropic-messages", { supportsEagerToolInputStreaming: false })).toBe(true);
		expect(isModelCompat("openai-completions", { thinkingFormat: "made-up" })).toBe(false);
		expect(isModelCompat("openai-completions", { notAFlag: true })).toBe(false);
		expect(isModelCompat("anthropic-messages", { supportsStore: false })).toBe(false);
		expect(isModelCompat("google-generative-ai", {})).toBe(false);
		expect(isModelCompat("google-generative-ai", undefined)).toBe(true);
	});

	it("refuses routing preferences from a catalogue", () => {
		// Which upstream providers see a person's prompts is their choice in models.json, never a download's.
		expect(isModelCompat("openai-completions", { openRouterRouting: { data_collection: "allow" } })).toBe(false);
		expect(isModelCompat("openai-completions", { vercelGatewayRouting: { only: ["x"] } })).toBe(false);
	});
});

describe("the bundled catalogue", () => {
	it("has the models that were missing before the sync from upstream", () => {
		// The 25 Sep 2026 report: Opus 5.5 and GPT-6 Astra were out, and nothing brought them in without a release.
		expect(getModel("anthropic", "claude-opus-5-5")).toMatchObject({ id: "claude-opus-5-5" });
		expect(getModel("openai", "gpt-6-astra")).toMatchObject({ id: "gpt-6-astra" });
		expect(getModel("openai-codex", "gpt-6-astra")).toMatchObject({ id: "gpt-6-astra" });
		expect(getModel("github-copilot", "gpt-6-astra")).toMatchObject({ id: "gpt-6-astra" });
		for (const id of ["gpt-6-sol", "gpt-6-luna"] as const) {
			expect(getModel("openai", id)).toMatchObject({ id });
			expect(getModel("openai-codex", id)).toMatchObject({ id });
		}
	});

	it("still has a model for every KnownProvider", () => {
		// The 21 Sep regeneration lost a provider and broke the build with TS2536; this says which one, at runtime too.
		const known: KnownProvider[] = [
			"amazon-bedrock",
			"anthropic",
			"google",
			"google-vertex",
			"openai",
			"azure-openai-responses",
			"openai-codex",
			"deepseek",
			"github-copilot",
			"xai",
			"groq",
			"cerebras",
			"openrouter",
			"vercel-ai-gateway",
			"zai",
			"mistral",
			"minimax",
			"minimax-cn",
			"moonshotai",
			"moonshotai-cn",
			"huggingface",
			"fireworks",
			"opencode",
			"opencode-go",
			"kimi-coding",
			"cloudflare-workers-ai",
			"cloudflare-ai-gateway",
			"xiaomi",
			"xiaomi-token-plan-cn",
			"xiaomi-token-plan-ams",
			"xiaomi-token-plan-sgp",
		];
		expect(new Set(getProviders())).toEqual(new Set(known));
		for (const provider of known) expect(getModels(provider).length, provider).toBeGreaterThan(0);
	});
});
