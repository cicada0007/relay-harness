/**
 * 0.6.103: Relay's Claude Pro/Max sign-in is removed (anthropic-subscription.ts, claude-plan/migrate.ts).
 *
 * - A machine that used it, with no other Anthropic credential, is told the one-line fix (the Claude plan route that
 *   replaces it first, while that route is on) wherever an Anthropic model is asked for: `--model`, the default model, a queue run, a session's request. `ANTHROPIC_OAUTH_TOKEN` counts as having
 *   used it, and is no longer read.
 * - A Claude subscription token given as an API key is refused with the same fix instead of reaching Anthropic.
 * - What stays from 0.6.102 is the generic way a model with credentials can still be unavailable: listed with the
 *   reason, refused by name, never picked. The Claude-plan route adds its version gate through it; here a test source
 *   stands in for that route.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listModels } from "../src/cli/list-models.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import {
	ANTHROPIC_SIGN_IN_REMOVED,
	ANTHROPIC_SIGN_IN_REMOVED_FILE,
	ANTHROPIC_SIGN_IN_REMOVED_REASON,
	ANTHROPIC_SIGN_IN_REMOVED_REASON_WITHOUT_PLAN,
	ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
	anthropicSignInRemovedMessage,
	anthropicSignInRemovedReason,
	anthropicSignInWasRemoved,
	isAnthropicSubscriptionToken,
} from "../src/core/anthropic-subscription.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { catalogUnavailableReason, describeUnavailableModel, ModelRegistry } from "../src/core/model-registry.js";
import { findInitialModel } from "../src/core/model-resolver.js";
import { chooseTeamModel, ModelHealth } from "../src/core/model-team.js";
import { resolveDefaultModel } from "../src/core/queue/models.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { getRecommendedModels } from "../src/modes/interactive/onboarding-steps.js";
import { readModels, setTiers } from "../src/panel/models-view.js";

const GATED = ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5"];
const GATE_REASON = "needs a newer Claude Code (test gate)";
// Built so this file does not carry a token-shaped literal.
const SUBSCRIPTION_TOKEN = ["sk", "ant", "oat01", "test"].join("-");

function withKey(): ModelRegistry {
	return ModelRegistry.inMemory(AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-anthropic-key" } }));
}

/** An Anthropic key, and a source that says the three newest Claude models cannot run (as the Claude-plan gate will). */
function gated(authStorage = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-anthropic-key" } })) {
	const registry = ModelRegistry.inMemory(authStorage);
	registry.addUnavailableReasonSource((model) =>
		model.provider === "anthropic" && GATED.includes(model.id) ? GATE_REASON : undefined,
	);
	return registry;
}

function anthropicIds(models: ReadonlyArray<{ provider: string; id: string }>): string[] {
	return models.filter((model) => model.provider === "anthropic").map((model) => model.id);
}

const ENV_NAMES = ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "RELAY_CLAUDE_PLAN", ENV_AGENT_DIR];

describe("on a machine that used the removed Claude sign-in", () => {
	const saved: Record<string, string | undefined> = {};
	let agentDir: string;

	beforeEach(() => {
		for (const name of ENV_NAMES) {
			saved[name] = process.env[name];
			delete process.env[name];
		}
		agentDir = mkdtempSync(join(tmpdir(), "relay-removed-"));
		process.env[ENV_AGENT_DIR] = agentDir;
	});

	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(agentDir, { recursive: true, force: true });
	});

	function markRemoved(): void {
		writeFileSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), '{"removedAt":"x","noticeShown":true}\n');
	}

	it("says what to use instead of the sign-in, in one line: `relay login claude` first", () => {
		expect(ANTHROPIC_SIGN_IN_REMOVED).toBe(
			"Relay's old Claude Pro/Max sign-in has been replaced. Run `relay login claude` once to keep using your Claude plan. An Anthropic API key (/connect), Bedrock or OpenRouter also work.",
		);
		expect(ANTHROPIC_SIGN_IN_REMOVED).not.toContain("\n");
		expect(anthropicSignInRemovedMessage({ env: {} })).toBe(ANTHROPIC_SIGN_IN_REMOVED);
		expect(anthropicSignInRemovedReason({ env: {} })).toBe(ANTHROPIC_SIGN_IN_REMOVED_REASON);
	});

	it("leaves the Claude plan out of the fix when the route is opted out (RELAY_CLAUDE_PLAN=0) or switched off", () => {
		const off = { RELAY_CLAUDE_PLAN: "0" };
		expect(anthropicSignInRemovedMessage({ env: off })).toBe(ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN);
		expect(ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN).toBe(
			"Relay's Claude Pro/Max sign-in has been removed. Use an Anthropic API key (/connect), Bedrock or OpenRouter.",
		);
		expect(anthropicSignInRemovedReason({ env: off })).toBe(ANTHROPIC_SIGN_IN_REMOVED_REASON_WITHOUT_PLAN);
		const catalogPath = join(agentDir, "catalog.json");
		writeFileSync(
			catalogPath,
			JSON.stringify({
				version: 1,
				url: "https://example.invalid/models/catalog.v1.json",
				checkedAt: Date.now(),
				payload: { schemaVersion: 1, models: [], claudePlan: { enabled: false } },
			}),
		);
		expect(anthropicSignInRemovedMessage({ env: {}, catalogPath })).toBe(ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN);

		// The registry says the same for an Anthropic model on a machine that used the removed sign-in.
		markRemoved();
		process.env.RELAY_CLAUDE_PLAN = "0";
		expect(
			ModelRegistry.inMemory(AuthStorage.inMemory()).getUnavailableReason({
				provider: "anthropic",
				id: "claude-opus-5",
			}),
		).toBe(ANTHROPIC_SIGN_IN_REMOVED_REASON_WITHOUT_PLAN);
	});

	it("gives an Anthropic model with no credential the fix, not 'no API key'", () => {
		expect(anthropicSignInWasRemoved(agentDir)).toBe(false);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		expect(registry.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5" })).toBeUndefined();

		markRemoved();
		expect(anthropicSignInWasRemoved(agentDir)).toBe(true);
		expect(registry.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5" })).toBe(
			ANTHROPIC_SIGN_IN_REMOVED_REASON,
		);
		expect(
			describeUnavailableModel({ provider: "anthropic", id: "claude-opus-5" }, ANTHROPIC_SIGN_IN_REMOVED_REASON),
		).toBe(
			"anthropic/claude-opus-5 has no credential since Relay's old Claude Pro/Max sign-in was replaced: run `relay login claude` once to keep using your Claude plan, or add an Anthropic API key (/connect), Bedrock or OpenRouter.",
		);
		// Other providers, and an Anthropic model with a key, are not the removed sign-in's to refuse.
		expect(registry.getUnavailableReason({ provider: "openrouter", id: "anthropic/claude-opus-5" })).toBeUndefined();
		expect(withKey().getUnavailableReason({ provider: "anthropic", id: "claude-opus-5" })).toBeUndefined();
		expect(anthropicIds(withKey().getAvailable())).toContain("claude-opus-5");
	});

	it("counts ANTHROPIC_OAUTH_TOKEN as the removed sign-in, and no longer reads it", () => {
		process.env.ANTHROPIC_OAUTH_TOKEN = "test-oauth-token";
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		expect(registry.hasConfiguredAuth(registry.find("anthropic", "claude-opus-5")!)).toBe(false);
		expect(anthropicIds(registry.getAvailable())).toEqual([]);
		expect(registry.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5" })).toBe(
			ANTHROPIC_SIGN_IN_REMOVED_REASON,
		);
		process.env.ANTHROPIC_API_KEY = "test-api-key";
		expect(registry.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5" })).toBeUndefined();
		expect(anthropicIds(registry.getAvailable())).toContain("claude-opus-5");
	});

	it("stops a queue run at once with the fix, by name or as the default model", async () => {
		markRemoved();
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		await expect(
			resolveDefaultModel(SettingsManager.inMemory(), registry, "anthropic/claude-opus-5"),
		).rejects.toThrow(`anthropic/claude-opus-5 ${ANTHROPIC_SIGN_IN_REMOVED_REASON}.`);

		const settings = SettingsManager.inMemory();
		settings.setDefaultModelAndProvider("anthropic", "claude-opus-5");
		await expect(resolveDefaultModel(settings, registry)).rejects.toThrow(
			`The default model anthropic/claude-opus-5 ${ANTHROPIC_SIGN_IN_REMOVED_REASON}.`,
		);
	});

	it("does not restore the default model, and the fallback says why", async () => {
		markRemoved();
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: false,
			defaultProvider: "anthropic",
			defaultModelId: "claude-opus-5",
			modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory({ openai: { type: "api_key", key: "test" } })),
		});
		expect(result.model?.provider).toBe("openai");
		expect(result.fallbackMessage).toContain(
			`The default model anthropic/claude-opus-5 ${ANTHROPIC_SIGN_IN_REMOVED_REASON}.`,
		);
	});
});

describe("a Claude subscription token given as an API key", () => {
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const name of ENV_NAMES) {
			saved[name] = process.env[name];
			delete process.env[name];
		}
	});

	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	it("is recognised by its prefix, and an API key is not", () => {
		expect(isAnthropicSubscriptionToken(SUBSCRIPTION_TOKEN)).toBe(true);
		expect(isAnthropicSubscriptionToken(` ${SUBSCRIPTION_TOKEN}`)).toBe(true);
		expect(isAnthropicSubscriptionToken("test-anthropic-key")).toBe(false);
		expect(isAnthropicSubscriptionToken(undefined)).toBe(false);
	});

	it("gets the fix instead of a request, stored, set in the environment or given for the run", async () => {
		const stored = ModelRegistry.inMemory(
			AuthStorage.inMemory({ anthropic: { type: "api_key", key: SUBSCRIPTION_TOKEN } }),
		);
		const model = stored.find("anthropic", "claude-opus-5")!;
		expect(await stored.getApiKeyAndHeaders(model)).toEqual({ ok: false, error: ANTHROPIC_SIGN_IN_REMOVED });

		process.env.ANTHROPIC_API_KEY = SUBSCRIPTION_TOKEN;
		const fromEnv = ModelRegistry.inMemory(AuthStorage.inMemory());
		expect(await fromEnv.getApiKeyAndHeaders(model)).toEqual({ ok: false, error: ANTHROPIC_SIGN_IN_REMOVED });
		delete process.env.ANTHROPIC_API_KEY;

		const forRun = withKey();
		forRun.authStorage.setRuntimeApiKey("anthropic", SUBSCRIPTION_TOKEN);
		expect(await forRun.getApiKeyAndHeaders(model)).toEqual({ ok: false, error: ANTHROPIC_SIGN_IN_REMOVED });

		// A real key, and the same prefix on another provider, pass through.
		expect(await withKey().getApiKeyAndHeaders(model)).toMatchObject({ ok: true, apiKey: "test-anthropic-key" });
		const other = ModelRegistry.inMemory(
			AuthStorage.inMemory({ openrouter: { type: "api_key", key: SUBSCRIPTION_TOKEN } }),
		);
		const openrouterModel = other.getAll().find((candidate) => candidate.provider === "openrouter")!;
		expect(await other.getApiKeyAndHeaders(openrouterModel)).toMatchObject({ ok: true });
	});
});

describe("models a credential in use cannot run (the generic gate the Claude-plan route uses)", () => {
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const name of ENV_NAMES) {
			saved[name] = process.env[name];
			delete process.env[name];
		}
	});

	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	it("are unavailable with the source's reason, and the others stay", async () => {
		const registry = gated();
		const opus55 = registry.find("anthropic", "claude-opus-5-5");
		expect(opus55).toBeDefined();
		for (const id of GATED) {
			expect(registry.getUnavailableReason({ provider: "anthropic", id })).toBe(GATE_REASON);
		}
		expect(registry.getUnavailableReason({ provider: "openrouter", id: "claude-opus-5-5" })).toBeUndefined();

		const available = anthropicIds(registry.getAvailable());
		for (const id of GATED) expect(available).not.toContain(id);
		expect(available).toEqual(expect.arrayContaining(["claude-fable-5", "claude-opus-5", "claude-haiku-4-5"]));
		expect(anthropicIds(await registry.getExecutableModels())).not.toContain("claude-opus-5-5");
		expect(await registry.canUseModel(opus55!)).toBe(false);
		expect(registry.hasConfiguredAuth(opus55!)).toBe(true);
	});

	it("are available without a source, and again once the source is removed", async () => {
		const plain = withKey();
		for (const id of GATED) expect(plain.getUnavailableReason({ provider: "anthropic", id })).toBeUndefined();
		expect(anthropicIds(plain.getAvailable())).toEqual(expect.arrayContaining(GATED));
		expect((await plain.refreshModelCatalog()).models.filter((model) => catalogUnavailableReason(model))).toEqual([]);
		expect(plain.getUnavailableModels()).toEqual([]);

		const remove = plain.addUnavailableReasonSource((model) =>
			model.id === "claude-opus-5-5" ? GATE_REASON : undefined,
		);
		expect(plain.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5-5" })).toBe(GATE_REASON);
		remove();
		expect(plain.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
	});

	it("stay listed in the catalog with the reason, and out of what is picked automatically", async () => {
		const registry = gated();
		const catalog = await registry.refreshModelCatalog();
		for (const id of GATED) {
			const entry = catalog.models.find((model) => model.provider === "anthropic" && model.id === id);
			expect(entry?.unavailableReason).toBe(GATE_REASON);
		}
		const others = catalog.models.filter((model) => !GATED.includes(model.id) || model.provider !== "anthropic");
		expect(others.every((model) => model.unavailableReason === undefined)).toBe(true);
		expect(catalog.models).toHaveLength(registry.getAll().length);
		expect(registry.find("anthropic", "claude-opus-5-5")).not.toHaveProperty("unavailableReason");
		expect(catalog.configuredProviders).toContain("anthropic");

		expect(anthropicIds(registry.getUnavailableModels()).sort()).toEqual([...GATED].sort());
		expect(describeUnavailableModel({ provider: "anthropic", id: "claude-opus-5-5" }, GATE_REASON)).toBe(
			`anthropic/claude-opus-5-5 ${GATE_REASON}.`,
		);
	});

	it("are named under the model list with the reason", async () => {
		const printed = async (registry: ModelRegistry) => {
			const lines: string[] = [];
			const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
				lines.push(args.join(" "));
			});
			try {
				await listModels(registry, "anthropic opus");
			} finally {
				log.mockRestore();
			}
			return lines.join("\n");
		};
		const output = await printed(gated());
		expect(output).toContain("claude-opus-5 ");
		expect(output).toContain(`Unavailable:\n  anthropic/claude-opus-5-5 ${GATE_REASON}.`);
		const keyed = await printed(withKey());
		expect(keyed).not.toContain("Unavailable");
		expect(keyed).toContain("claude-opus-5-5");
	});

	it("are not recommended when choosing a first model", async () => {
		const catalog = await gated().refreshModelCatalog();
		const recommended = anthropicIds(getRecommendedModels(new Set(["anthropic"]), catalog.models));
		expect(recommended.length).toBeGreaterThan(0);
		for (const id of GATED) expect(recommended).not.toContain(id);
	});

	it("are listed on the panel's Models page as unavailable, with the reason, and never offered as a tier", async () => {
		const services = {
			authStorage: AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } }),
			settingsManager: SettingsManager.inMemory(),
		};
		const registry = gated(services.authStorage);
		const view = await readModels({ ...services, modelRegistry: registry }, []);
		for (const id of GATED) {
			expect(view.models.find((model) => model.id === id)).toMatchObject({
				provider: "anthropic",
				available: false,
				unavailableReason: GATE_REASON,
			});
		}
		expect(view.models.find((model) => model.id === "claude-opus-5")).toMatchObject({ available: true });
		expect(view.models.find((model) => model.id === "claude-opus-5")).not.toHaveProperty("unavailableReason");
		for (const tier of Object.values(view.tiers)) expect(GATED.map((id) => `anthropic/${id}`)).not.toContain(tier);
		await expect(
			setTiers({ ...services, modelRegistry: registry }, { strong: "anthropic/claude-opus-5-5" }),
		).rejects.toThrow("is not a model this machine can use");

		const keyedView = await readModels({ ...services, modelRegistry: withKey() }, []);
		expect(keyedView.models.find((model) => model.id === "claude-opus-5-5")).toMatchObject({ available: true });
		expect(keyedView.models.some((model) => model.unavailableReason)).toBe(false);
	});

	it("are skipped by the model team instead of failing, pinned or not", async () => {
		const settings = SettingsManager.inMemory();
		const health = ModelHealth.inMemory();
		const decider = await chooseTeamModel("decider", { registry: gated(), settings, health });
		expect(decider?.model.id).toBe("claude-fable-5");

		settings.setModelTiers({ strong: "anthropic/claude-opus-5-5" });
		const strong = await chooseTeamModel("strong", { registry: gated(), settings, health });
		expect(strong).toMatchObject({ source: "auto", model: { id: "claude-sonnet-5" } });

		const keyed = await chooseTeamModel("decider", { registry: withKey(), settings, health });
		expect(keyed?.model.id).toBe("claude-fable-5-1");
		expect(await chooseTeamModel("strong", { registry: withKey(), settings, health })).toMatchObject({
			source: "pinned",
			model: { id: "claude-opus-5-5" },
		});
	});

	it("are not restored as the default model, and the fallback says why", async () => {
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: false,
			defaultProvider: "anthropic",
			defaultModelId: "claude-opus-5-5",
			modelRegistry: gated(),
		});
		expect(result.model?.provider).toBe("anthropic");
		expect(result.model?.id).not.toBe("claude-opus-5-5");
		expect(result.fallbackMessage).toContain(`The default model anthropic/claude-opus-5-5 ${GATE_REASON}.`);
		expect(result.fallbackMessage).toContain(`Using anthropic/${result.model?.id}.`);

		const keyed = await findInitialModel({
			scopedModels: [],
			isContinuing: false,
			defaultProvider: "anthropic",
			defaultModelId: "claude-opus-5-5",
			modelRegistry: withKey(),
		});
		expect(keyed).toMatchObject({ model: { id: "claude-opus-5-5" }, fallbackMessage: undefined });
	});

	it("are refused by name for a queue run, with the reason", async () => {
		await expect(
			resolveDefaultModel(SettingsManager.inMemory(), gated(), "anthropic/claude-opus-5-5"),
		).rejects.toThrow(`anthropic/claude-opus-5-5 ${GATE_REASON}.`);
		await expect(
			resolveDefaultModel(SettingsManager.inMemory(), withKey(), "anthropic/claude-opus-5-5"),
		).resolves.toMatchObject({ id: "claude-opus-5-5" });
	});
});
