/**
 * 0.6.102: the Claude Pro/Max sign-in is being retired. Models Anthropic serves a Claude sign-in only from a newer
 * Claude Code are unavailable on that sign-in, with the reason, and the model team skips them; with an Anthropic API
 * key they are available. A machine that still has the sign-in is told once.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listModels } from "../src/cli/list-models.js";
import {
	ANTHROPIC_SIGN_IN_MODEL_REASON,
	ANTHROPIC_SIGN_IN_RETIRING_NOTICE,
	signInRefusesModel,
	takeAnthropicSignInRetiringNotice,
} from "../src/core/anthropic-subscription.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { catalogUnavailableReason, describeUnavailableModel, ModelRegistry } from "../src/core/model-registry.js";
import { findInitialModel } from "../src/core/model-resolver.js";
import { chooseTeamModel, ModelHealth } from "../src/core/model-team.js";
import { resolveDefaultModel } from "../src/core/queue/models.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { getRecommendedModels } from "../src/modes/interactive/onboarding-steps.js";
import { readModels, setTiers } from "../src/panel/models-view.js";

const SIGN_IN = {
	type: "oauth" as const,
	access: "test-access",
	refresh: "test-refresh",
	expires: Date.now() + 3_600_000,
};
const GATED = ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5"];

function signedIn(): ModelRegistry {
	return ModelRegistry.inMemory(AuthStorage.inMemory({ anthropic: SIGN_IN }));
}

function withKey(): ModelRegistry {
	return ModelRegistry.inMemory(AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-anthropic-key" } }));
}

function anthropicIds(models: ReadonlyArray<{ provider: string; id: string }>): string[] {
	return models.filter((model) => model.provider === "anthropic").map((model) => model.id);
}

describe("models a Claude Pro/Max sign-in cannot run", () => {
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const name of ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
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

	it("are the models with a newer minimum Claude Code, dated ids included", () => {
		for (const id of GATED) expect(signInRefusesModel(id)).toBe(true);
		expect(signInRefusesModel("claude-opus-5-5-20260901")).toBe(true);
		for (const id of ["claude-fable-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5", "claude-opus-4-7"]) {
			expect(signInRefusesModel(id)).toBe(false);
		}
	});

	it("are unavailable on a stored sign-in, with the reason, and the others stay", async () => {
		const registry = signedIn();
		const opus55 = registry.find("anthropic", "claude-opus-5-5");
		expect(opus55).toBeDefined();
		for (const id of GATED) {
			expect(registry.getUnavailableReason({ provider: "anthropic", id })).toBe(ANTHROPIC_SIGN_IN_MODEL_REASON);
		}
		expect(ANTHROPIC_SIGN_IN_MODEL_REASON).toBe(
			"needs an Anthropic API key, Bedrock or OpenRouter (Claude plan sign-in returns in a later release)",
		);
		// The same model through another provider is not the sign-in's to refuse.
		expect(registry.getUnavailableReason({ provider: "openrouter", id: "claude-opus-5-5" })).toBeUndefined();

		const available = anthropicIds(registry.getAvailable());
		for (const id of GATED) expect(available).not.toContain(id);
		expect(available).toEqual(expect.arrayContaining(["claude-fable-5", "claude-opus-5", "claude-haiku-4-5"]));
		expect(anthropicIds(await registry.getExecutableModels())).not.toContain("claude-opus-5-5");
		expect(await registry.canUseModel(opus55!)).toBe(false);
		expect(registry.hasConfiguredAuth(opus55!)).toBe(true);
	});

	it("are available with an Anthropic API key, or a key for the run", async () => {
		for (const registry of [withKey(), signedIn()]) {
			if (registry.authStorage.get("anthropic")?.type === "oauth") {
				registry.authStorage.setRuntimeApiKey("anthropic", "test-run-key");
			}
			for (const id of GATED) {
				expect(registry.getUnavailableReason({ provider: "anthropic", id })).toBeUndefined();
			}
			const available = anthropicIds(registry.getAvailable());
			expect(available).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-fable-5-1"]));
			expect(await registry.canUseModel(registry.find("anthropic", "claude-opus-5-5")!)).toBe(true);
			const catalog = await registry.refreshModelCatalog();
			expect(anthropicIds(catalog.models)).toContain("claude-opus-5-5");
			expect(catalog.models.filter((model) => catalogUnavailableReason(model))).toEqual([]);
			expect(registry.getUnavailableModels()).toEqual([]);
		}
	});

	it("stay listed in the catalog with the reason, and out of what is picked automatically", async () => {
		const registry = signedIn();
		const catalog = await registry.refreshModelCatalog();
		for (const id of GATED) {
			const entry = catalog.models.find((model) => model.provider === "anthropic" && model.id === id);
			expect(entry?.unavailableReason).toBe(ANTHROPIC_SIGN_IN_MODEL_REASON);
		}
		// Everything else is listed as it was, without a reason, and the registry's own models are not touched.
		const others = catalog.models.filter((model) => !GATED.includes(model.id) || model.provider !== "anthropic");
		expect(others.every((model) => model.unavailableReason === undefined)).toBe(true);
		expect(catalog.models).toHaveLength(registry.getAll().length);
		expect(registry.find("anthropic", "claude-opus-5-5")).not.toHaveProperty("unavailableReason");
		expect(catalog.configuredProviders).toContain("anthropic");

		expect(anthropicIds(registry.getUnavailableModels()).sort()).toEqual([...GATED].sort());
		for (const id of GATED) expect(anthropicIds(registry.getAvailable())).not.toContain(id);
		expect(
			describeUnavailableModel({ provider: "anthropic", id: "claude-opus-5-5" }, ANTHROPIC_SIGN_IN_MODEL_REASON),
		).toBe(`anthropic/claude-opus-5-5 ${ANTHROPIC_SIGN_IN_MODEL_REASON}.`);
	});

	it("are named under the model list with the reason, and not with an API key", async () => {
		const printed = (registry: ModelRegistry) => {
			const lines: string[] = [];
			const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
				lines.push(args.join(" "));
			});
			return listModels(registry, "anthropic opus").then(
				() => {
					log.mockRestore();
					return lines.join("\n");
				},
				(error: unknown) => {
					log.mockRestore();
					throw error;
				},
			);
		};
		const output = await printed(signedIn());
		expect(output).toContain("claude-opus-5 ");
		expect(output).toContain(`Unavailable:\n  anthropic/claude-opus-5-5 ${ANTHROPIC_SIGN_IN_MODEL_REASON}.`);
		const keyed = await printed(withKey());
		expect(keyed).not.toContain("Unavailable");
		expect(keyed).toContain("claude-opus-5-5");
	});

	it("are not recommended when choosing a first model", async () => {
		const registry = signedIn();
		const catalog = await registry.refreshModelCatalog();
		const recommended = anthropicIds(getRecommendedModels(new Set(["anthropic"]), catalog.models));
		expect(recommended.length).toBeGreaterThan(0);
		for (const id of GATED) expect(recommended).not.toContain(id);
	});

	it("are listed on the panel's Models page as unavailable, with the reason, and never offered as a tier", async () => {
		const services = {
			authStorage: AuthStorage.inMemory({ anthropic: SIGN_IN }),
			settingsManager: SettingsManager.inMemory(),
		};
		const registry = ModelRegistry.inMemory(services.authStorage);
		const view = await readModels({ ...services, modelRegistry: registry }, []);
		for (const id of GATED) {
			expect(view.models.find((model) => model.id === id)).toMatchObject({
				provider: "anthropic",
				available: false,
				unavailableReason: ANTHROPIC_SIGN_IN_MODEL_REASON,
			});
		}
		expect(view.models.find((model) => model.id === "claude-opus-5")).toMatchObject({ available: true });
		expect(view.models.find((model) => model.id === "claude-opus-5")).not.toHaveProperty("unavailableReason");
		for (const tier of Object.values(view.tiers)) expect(GATED.map((id) => `anthropic/${id}`)).not.toContain(tier);
		await expect(
			setTiers({ ...services, modelRegistry: registry }, { strong: "anthropic/claude-opus-5-5" }),
		).rejects.toThrow("is not a model this machine can use");

		const keyed = ModelRegistry.inMemory(AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } }));
		const keyedView = await readModels({ ...services, modelRegistry: keyed }, []);
		expect(keyedView.models.find((model) => model.id === "claude-opus-5-5")).toMatchObject({ available: true });
		expect(keyedView.models.some((model) => model.unavailableReason)).toBe(false);
	});

	it("follow the credential in use from the environment: a subscription token, not an API key", () => {
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		process.env.ANTHROPIC_OAUTH_TOKEN = "test-oauth-token";
		expect(registry.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5-5" })).toBe(
			ANTHROPIC_SIGN_IN_MODEL_REASON,
		);
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
		process.env.ANTHROPIC_API_KEY = "test-api-key";
		expect(registry.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
		expect(anthropicIds(registry.getAvailable())).toContain("claude-opus-5-5");
	});

	it("are skipped by the model team instead of failing, pinned or not", async () => {
		const settings = SettingsManager.inMemory();
		const health = ModelHealth.inMemory();
		const decider = await chooseTeamModel("decider", { registry: signedIn(), settings, health });
		expect(decider?.model.id).toBe("claude-fable-5");

		settings.setModelTiers({ strong: "anthropic/claude-opus-5-5" });
		const strong = await chooseTeamModel("strong", { registry: signedIn(), settings, health });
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
			modelRegistry: signedIn(),
		});
		expect(result.model?.provider).toBe("anthropic");
		expect(result.model?.id).not.toBe("claude-opus-5-5");
		expect(result.fallbackMessage).toContain(
			`The default model anthropic/claude-opus-5-5 ${ANTHROPIC_SIGN_IN_MODEL_REASON}.`,
		);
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
			resolveDefaultModel(SettingsManager.inMemory(), signedIn(), "anthropic/claude-opus-5-5"),
		).rejects.toThrow(`anthropic/claude-opus-5-5 ${ANTHROPIC_SIGN_IN_MODEL_REASON}.`);
		await expect(
			resolveDefaultModel(SettingsManager.inMemory(), withKey(), "anthropic/claude-opus-5-5"),
		).resolves.toMatchObject({ id: "claude-opus-5-5" });
	});
});

describe("the retirement notice", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-retiring-notice-"));
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("is shown once to a machine with the sign-in stored, and recorded under the agent folder", () => {
		expect(ANTHROPIC_SIGN_IN_RETIRING_NOTICE).toBe(
			"Relay's Claude Pro/Max sign-in is being retired. It keeps working for current models for now. Fable 5.1, Opus 5.5 and Sonnet 5.5 need an Anthropic API key, Bedrock or OpenRouter.",
		);
		expect(takeAnthropicSignInRetiringNotice(SIGN_IN, agentDir)).toBe(ANTHROPIC_SIGN_IN_RETIRING_NOTICE);
		expect(existsSync(join(agentDir, "anthropic-sign-in-retiring-notice.json"))).toBe(true);
		expect(takeAnthropicSignInRetiringNotice(SIGN_IN, agentDir)).toBeUndefined();
	});

	it("is not shown without a stored sign-in, and is not used up by asking", () => {
		expect(takeAnthropicSignInRetiringNotice(undefined, agentDir)).toBeUndefined();
		expect(
			takeAnthropicSignInRetiringNotice({ type: "api_key", key: "test-anthropic-key" }, agentDir),
		).toBeUndefined();
		expect(existsSync(join(agentDir, "anthropic-sign-in-retiring-notice.json"))).toBe(false);
		expect(takeAnthropicSignInRetiringNotice(SIGN_IN, agentDir)).toBe(ANTHROPIC_SIGN_IN_RETIRING_NOTICE);
	});
});
