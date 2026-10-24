/**
 * 0.6.103's one-time migration off Relay's removed Claude Pro/Max sign-in, on a scratch agent folder: only the stored
 * `anthropic` sign-in is deleted, auth.json stays 0600, the version-refusal holds on anthropic/* are lifted, and the
 * notice is shown once.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ANTHROPIC_SIGN_IN_REMOVED_FILE,
	ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
} from "../../src/core/anthropic-subscription.js";
import { AuthStorage } from "../../src/core/auth-storage.js";
import {
	ANTHROPIC_SIGN_IN_REPLACED_NOTICE,
	adoptClaudePlanModels,
	anthropicSignInRemovedNotice,
	CLAUDE_PLAN_REMAP_ASKED_FILE,
	describeClaudePlanSwitchRemap,
	migrateRemovedAnthropicSignIn,
	takeAnthropicSignInRemovedNotice,
} from "../../src/core/claude-plan/migrate.js";
import { CLAUDE_PLAN_PROVIDER } from "../../src/core/claude-plan/provider.js";
import { claudePlanModelLabel, modelNameWithProvider, pickClaudePlanModel } from "../../src/core/claude-plan/remap.js";
import { CLAUDE_PLAN_FLAG_ENV } from "../../src/core/claude-plan/runtime.js";
import { ModelHealth } from "../../src/core/model-team.js";
import { SettingsManager } from "../../src/core/settings-manager.js";

const SIGN_IN = { type: "oauth", access: "test-access", refresh: "test-refresh", expires: 1 };
const OPENAI_KEY = { type: "api_key", key: "test-openai-key" };
const CODEX_SIGN_IN = { type: "oauth", access: "codex-access", refresh: "codex-refresh", expires: 2 };

describe("removing the stored Claude sign-in", () => {
	let agentDir: string;
	let authPath: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-migrate-"));
		authPath = join(agentDir, "auth.json");
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	function writeAuth(data: unknown, mode = 0o600): void {
		writeFileSync(authPath, JSON.stringify(data, null, 2), { mode });
	}

	function readAuth(): Record<string, unknown> {
		return JSON.parse(readFileSync(authPath, "utf8"));
	}

	it("deletes only the anthropic sign-in, keeps every other credential, and leaves the file 0600", () => {
		writeAuth({ anthropic: SIGN_IN, openai: OPENAI_KEY, "openai-codex": CODEX_SIGN_IN }, 0o644);

		const result = migrateRemovedAnthropicSignIn(agentDir, () => new Date("2026-10-01T00:00:00Z"));

		expect(result).toEqual({ removedSignIn: true, releasedHolds: [] });
		expect(readAuth()).toEqual({ openai: OPENAI_KEY, "openai-codex": CODEX_SIGN_IN });
		expect(statSync(authPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), "utf8"))).toEqual({
			removedAt: "2026-10-01T00:00:00.000Z",
			noticeShown: false,
		});
	});

	it("leaves an Anthropic API key alone, and says nothing", () => {
		const key = { type: "api_key", key: "test-anthropic-key" };
		writeAuth({ anthropic: key });
		const before = readFileSync(authPath, "utf8");

		expect(migrateRemovedAnthropicSignIn(agentDir)).toEqual({ removedSignIn: false, releasedHolds: [] });
		expect(readFileSync(authPath, "utf8")).toBe(before);
		expect(existsSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE))).toBe(false);
		expect(takeAnthropicSignInRemovedNotice(agentDir)).toBeUndefined();
	});

	it("does nothing the second time, and nothing without an auth.json", () => {
		expect(migrateRemovedAnthropicSignIn(agentDir)).toEqual({ removedSignIn: false, releasedHolds: [] });
		expect(existsSync(authPath)).toBe(false);

		writeAuth({ anthropic: SIGN_IN });
		expect(migrateRemovedAnthropicSignIn(agentDir).removedSignIn).toBe(true);
		expect(migrateRemovedAnthropicSignIn(agentDir).removedSignIn).toBe(false);
		expect(readAuth()).toEqual({});
	});

	it("leaves an auth.json it cannot read as it is", () => {
		writeFileSync(authPath, "{ not json", { mode: 0o600 });
		expect(migrateRemovedAnthropicSignIn(agentDir)).toEqual({ removedSignIn: false, releasedHolds: [] });
		expect(readFileSync(authPath, "utf8")).toBe("{ not json");
	});

	it("shows the notice once, after a sign-in was deleted", () => {
		writeAuth({ anthropic: SIGN_IN });
		expect(takeAnthropicSignInRemovedNotice(agentDir)).toBeUndefined();

		migrateRemovedAnthropicSignIn(agentDir);
		expect(takeAnthropicSignInRemovedNotice(agentDir, {})).toBe(ANTHROPIC_SIGN_IN_REPLACED_NOTICE);
		expect(takeAnthropicSignInRemovedNotice(agentDir)).toBeUndefined();
		// The record stays, so later runs that would have used the sign-in still get the fix.
		expect(existsSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE))).toBe(true);
	});

	it("lifts the holds Anthropic's version refusals left on anthropic/* models, and only those", () => {
		const until = Date.now() + 3_600_000;
		const health = ModelHealth.create(agentDir);
		health.markRefused(
			"anthropic/claude-fable-5-1",
			"Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required.",
			until,
		);
		health.markRefused("anthropic/claude-opus-5-5", "Claude Code 2.1.75 does not support this model", until);
		health.markRefused("anthropic/claude-opus-5", "model is overloaded, try later", until);
		health.markRefused(
			"openrouter/anthropic/claude-opus-5-5",
			"Claude Code 2.1.75 does not support this model",
			until,
		);

		const result = migrateRemovedAnthropicSignIn(agentDir);

		expect(result.releasedHolds.sort()).toEqual(["anthropic/claude-fable-5-1", "anthropic/claude-opus-5-5"]);
		const after = ModelHealth.create(agentDir);
		expect(after.refusal("anthropic/claude-fable-5-1")).toBeUndefined();
		expect(after.refusal("anthropic/claude-opus-5-5")).toBeUndefined();
		expect(after.refusal("anthropic/claude-opus-5")).toBe("model is overloaded, try later");
		expect(after.refusal("openrouter/anthropic/claude-opus-5-5")).toBeDefined();
		expect(statSync(join(agentDir, "model-health.json")).mode & 0o777).toBe(0o600);
		expect(migrateRemovedAnthropicSignIn(agentDir).releasedHolds).toEqual([]);
	});
});

describe("the removal notice and the Claude plan route", () => {
	const ON = { [CLAUDE_PLAN_FLAG_ENV]: "1" };
	const OFF = { [CLAUDE_PLAN_FLAG_ENV]: "0" };

	it("leads with the Claude plan route that replaces the sign-in, by default", () => {
		const scratch = mkdtempSync(join(tmpdir(), "relay-notice-"));
		try {
			const noCatalog = join(scratch, "missing.json");
			expect(anthropicSignInRemovedNotice({}, noCatalog)).toBe(
				"Relay's old Claude Pro/Max sign-in has been replaced. Sign in again with your Claude account: /connect, then Claude Pro/Max (or `relay login claude`). An Anthropic API key, Bedrock or OpenRouter also work.",
			);
			expect(anthropicSignInRemovedNotice(ON, noCatalog)).toBe(ANTHROPIC_SIGN_IN_REPLACED_NOTICE);
			expect(ANTHROPIC_SIGN_IN_REPLACED_NOTICE).not.toContain("\n");
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("leaves the Claude plan out when the route is opted out (RELAY_CLAUDE_PLAN=0) or switched off remotely", () => {
		const scratch = mkdtempSync(join(tmpdir(), "relay-notice-"));
		try {
			expect(anthropicSignInRemovedNotice(OFF, join(scratch, "missing.json"))).toBe(
				ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
			);
			const catalogPath = join(scratch, "catalog", "models.json");
			mkdirSync(join(scratch, "catalog"), { recursive: true });
			writeFileSync(
				catalogPath,
				JSON.stringify({
					version: 1,
					url: "https://example.invalid/models/catalog.v1.json",
					checkedAt: Date.now(),
					payload: { schemaVersion: 1, models: [], claudePlan: { enabled: false } },
				}),
			);
			expect(anthropicSignInRemovedNotice({}, catalogPath)).toBe(ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN);
			expect(ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN).not.toMatch(/Claude plan/);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	describe("after a Claude Pro/Max sign-in: the model switch, with no question", () => {
		let agentDir: string;

		beforeEach(() => {
			agentDir = mkdtempSync(join(tmpdir(), "relay-adopt-"));
		});

		afterEach(() => {
			rmSync(agentDir, { recursive: true, force: true });
		});

		const model = (provider: string, id: string, name = id): Model<Api> => ({ provider, id, name }) as Model<Api>;
		const PLAN = [
			model(CLAUDE_PLAN_PROVIDER, "claude-opus-5-5", "Claude Opus 5.5 (Claude plan)"),
			model(CLAUDE_PLAN_PROVIDER, "claude-sonnet-5-5", "Claude Sonnet 5.5 (Claude plan)"),
			model(CLAUDE_PLAN_PROVIDER, "claude-fable-5-1", "Claude Fable 5.1 (Claude plan)"),
		];
		const registry = (available: Model<Api>[], authStorage = AuthStorage.inMemory()) => ({
			getAvailable: () => available,
			authStorage,
		});

		it("moves saved anthropic/<id> picks Anthropic cannot run here, and keeps a default that now runs", () => {
			const settings = SettingsManager.inMemory({
				defaultProvider: "anthropic",
				defaultModel: "claude-opus-5-5",
				models: { tiers: { decider: "anthropic/claude-opus-5-5", fast: "openai/gpt-5.4-mini" } },
			});
			const adoption = adoptClaudePlanModels({ settings, registry: registry(PLAN), agentDir });
			expect(adoption).toEqual({
				moved: [
					"default model: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5",
					"models.tiers.decider: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5",
				],
			});
			expect(settings.getDefaultProvider()).toBe(CLAUDE_PLAN_PROVIDER);
			expect(settings.getDefaultModel()).toBe("claude-opus-5-5");
			expect(settings.getModelsSettings().tiers).toEqual({
				decider: "claude-plan/claude-opus-5-5",
				fast: "openai/gpt-5.4-mini",
			});
			// Recorded, so a later start does not move or ask again.
			expect(existsSync(join(agentDir, CLAUDE_PLAN_REMAP_ASKED_FILE))).toBe(true);
			expect(describeClaudePlanSwitchRemap(adoption.moved)).toBe(
				"Saved model choices now use your Claude plan: default model: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5; models.tiers.decider: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5",
			);
		});

		it("keeps an Anthropic API key's picks where they are", () => {
			const settings = SettingsManager.inMemory({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-5" });
			const withKey = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-anthropic-key" } });
			const adoption = adoptClaudePlanModels({
				settings,
				registry: registry([...PLAN, model("anthropic", "claude-opus-5-5")], withKey),
				agentDir,
			});
			expect(adoption).toEqual({ moved: [] });
			expect(settings.getDefaultProvider()).toBe("anthropic");
			expect(existsSync(join(agentDir, CLAUDE_PLAN_REMAP_ASKED_FILE))).toBe(false);
		});

		it("switches a missing or unrunnable default to Claude Sonnet 5.5, and leaves one that runs", () => {
			const fresh = SettingsManager.inMemory();
			const first = adoptClaudePlanModels({ settings: fresh, registry: registry(PLAN), agentDir });
			expect(first.defaultModel?.id).toBe("claude-sonnet-5-5");
			expect(claudePlanModelLabel(first.defaultModel!)).toBe("Claude Sonnet 5.5");
			expect(`${fresh.getDefaultProvider()}/${fresh.getDefaultModel()}`).toBe("claude-plan/claude-sonnet-5-5");

			const stale = SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-5.4" });
			expect(adoptClaudePlanModels({ settings: stale, registry: registry(PLAN), agentDir }).defaultModel?.id).toBe(
				"claude-sonnet-5-5",
			);

			const working = SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-5.4" });
			expect(
				adoptClaudePlanModels({
					settings: working,
					registry: registry([...PLAN, model("openai", "gpt-5.4")]),
					agentDir,
				}),
			).toEqual({ moved: [] });
			expect(working.getDefaultProvider()).toBe("openai");
		});

		it("falls back to the best runnable claude-plan model when Sonnet 5.5 cannot run", () => {
			const noSonnet = PLAN.filter((candidate) => candidate.id !== "claude-sonnet-5-5");
			expect(pickClaudePlanModel(noSonnet)?.id).toBe("claude-opus-5-5");
			expect(pickClaudePlanModel([model(CLAUDE_PLAN_PROVIDER, "claude-haiku-4-5")])?.id).toBe("claude-haiku-4-5");
			expect(pickClaudePlanModel([model("anthropic", "claude-sonnet-5-5")])).toBeUndefined();
			const settings = SettingsManager.inMemory();
			expect(adoptClaudePlanModels({ settings, registry: registry([]), agentDir })).toEqual({ moved: [] });
			expect(settings.getDefaultProvider()).toBeUndefined();
		});
	});
});

describe("a model's name with its provider (setup's summary)", () => {
	it("names the provider once: a claude-plan model's name already says its route", () => {
		expect(
			modelNameWithProvider({
				provider: CLAUDE_PLAN_PROVIDER,
				id: "claude-sonnet-5-5",
				name: "Claude Sonnet 5.5 (Claude plan)",
			}),
		).toBe("Claude Sonnet 5.5 (Claude plan)");
		expect(modelNameWithProvider({ provider: "openai", id: "gpt-5.4", name: "GPT-5.4" })).toBe("GPT-5.4 (openai)");
		expect(modelNameWithProvider({ provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" })).toBe(
			"Claude Sonnet 5.5 (anthropic)",
		);
		expect(modelNameWithProvider({ provider: "openai", id: "gpt-5.4" })).toBe("gpt-5.4 (openai)");
	});
});
