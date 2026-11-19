import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, getModels, type KnownProvider, relayRosterEntry } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { CLAUDE_PLAN_CREDENTIAL } from "../src/core/claude-plan/auth.js";
import { forgetClaudePlanExecutable, rememberClaudePlanExecutable } from "../src/core/claude-plan/provider.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import {
	CLAUDE_CODE_VERSION_HOLD_MS,
	chooseTeamModel,
	DEFAULT_REFUSAL_HOLD_MS,
	describeCandidates,
	ModelHealth,
	modelRefusal,
	shortModelName,
	TEAM_CANDIDATES,
	teamRoleFromName,
} from "../src/core/model-team.js";
import { SettingsManager } from "../src/core/settings-manager.js";

const NOW = 1_789_600_000_000;

function failure(errorMessage: string, details: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-fable-5-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		diagnostics: [{ type: "provider_stream_failure", timestamp: NOW, details }],
		timestamp: NOW,
	};
}

describe("the model team", () => {
	let dir: string;
	let registry: ModelRegistry;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "model-team-"));
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "test-key");
		registry = ModelRegistry.inMemory(auth);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("names every role by its own name and the words a planner would use", () => {
		expect(teamRoleFromName("planner")).toBe("decider");
		expect(teamRoleFromName("Decider")).toBe("decider");
		expect(teamRoleFromName("worker")).toBe("strong");
		expect(teamRoleFromName(" light ")).toBe("fast");
		expect(teamRoleFromName("frontier")).toBeUndefined();
		expect(teamRoleFromName(3)).toBeUndefined();
	});

	it("puts the top models on the decider tier and the lighter ones on the worker tiers", () => {
		// Opus 5.5 right after Fable, Sonnet 5.5 first among the workers (founder's order, 0.6.102).
		expect(TEAM_CANDIDATES.decider).toEqual([
			"anthropic/claude-fable-5-1",
			"anthropic/claude-fable-5",
			"anthropic/claude-opus-5-5",
			"openai-codex/gpt-6-astra",
			"openai/gpt-6-astra",
			"anthropic/claude-opus-5",
			"openai-codex/gpt-5.5",
			// D-117: Relay models last, used only when nothing of the person's own can run.
			"relay/kimi-k3.1",
			"relay/glm-5",
		]);
		expect(TEAM_CANDIDATES.strong).toEqual([
			"anthropic/claude-sonnet-5-5",
			"anthropic/claude-sonnet-5",
			"anthropic/claude-opus-4-7",
			"openai-codex/gpt-5.6-sol",
			"openai-codex/gpt-5.6-terra",
			// D-119: GLM-4.7 writes, MiniMax M2.5 after it.
			"relay/glm-4.7",
			"relay/minimax-m2.5",
		]);
		expect(describeCandidates("decider")).toBe(
			"Fable 5.1, then Fable 5, Opus 5.5, GPT-6 Astra, Opus 5, GPT-5.5, Kimi K3.1, GLM-5",
		);
		expect(describeCandidates("strong")).toBe(
			"Sonnet 5.5, then Sonnet 5, Opus 4.7, GPT-5.6 Sol, GPT-5.6 Terra, GLM-4.7, MiniMax M2.5",
		);
		expect(shortModelName("anthropic/claude-fable-5-1")).toBe("Fable 5.1");
		expect(shortModelName("openai-codex/gpt-5.5")).toBe("GPT-5.5");
	});

	it("names only models the bundled catalogue or Relay's roster has", () => {
		for (const name of Object.values(TEAM_CANDIDATES).flat()) {
			if (name.startsWith("relay/")) {
				expect(relayRosterEntry(name)?.on, name).toBe(true);
				continue;
			}
			const slash = name.indexOf("/");
			expect(
				getModels(name.slice(0, slash) as KnownProvider).some((model) => model.id === name.slice(slash + 1)),
				name,
			).toBe(true);
		}
	});

	it("chooses the first candidate a sign-in can run, a pinned tier first, and skips refused and excluded models", async () => {
		const settings = SettingsManager.inMemory();
		const health = ModelHealth.inMemory();
		const pick = async (role: "decider" | "strong" | "fast", exclude?: string[]) =>
			(await chooseTeamModel(role, { registry, settings, health, now: NOW, exclude }))?.model.id;

		expect(await pick("decider")).toBe("claude-fable-5-1");
		expect(await pick("strong")).toBe("claude-sonnet-5-5");
		expect(await pick("fast")).toBe("claude-haiku-4-5");
		// Only Anthropic is signed in, so an OpenAI candidate is never chosen.
		expect(
			await pick("strong", [
				"anthropic/claude-sonnet-5-5",
				"anthropic/claude-sonnet-5",
				"anthropic/claude-opus-4-7",
			]),
		).toBeUndefined();
		// A refused Sonnet 5.5 (a sign-in whose client version the provider does not accept for it) falls back to Sonnet 5.
		expect(await pick("strong", ["anthropic/claude-sonnet-5-5"])).toBe("claude-sonnet-5");

		health.markRefused(
			"anthropic/claude-fable-5-1",
			"Claude Code 2.1.75 does not support this model",
			NOW + 1000,
			NOW,
		);
		expect(await pick("decider")).toBe("claude-fable-5");
		expect(await pick("decider", ["anthropic/claude-fable-5"])).toBe("claude-opus-5-5");
		expect(await pick("decider", ["anthropic/claude-fable-5", "anthropic/claude-opus-5-5"])).toBe("claude-opus-5");

		settings.setModelTiers({ strong: "anthropic/claude-opus-5" });
		const pinned = await chooseTeamModel("strong", { registry, settings, health, now: NOW });
		expect(pinned).toMatchObject({ source: "pinned", model: { id: "claude-opus-5" } });
		settings.setModelTiers({ strong: "anthropic/claude-fable-5-1" });
		expect(await pick("strong")).toBe("claude-sonnet-5-5");

		const signedOut = ModelRegistry.inMemory(AuthStorage.inMemory());
		expect(await chooseTeamModel("decider", { registry: signedOut, settings, health, now: NOW })).toBeUndefined();
	});

	it("keeps refusals on disk for every session on the machine, and forgets expired ones", () => {
		const first = ModelHealth.create(dir);
		first.markRefused("anthropic/claude-fable-5-1", "not supported", NOW + 60_000, NOW);
		first.markRefused("openai-codex/gpt-5.5", "allowance spent", NOW + 1, NOW);

		const second = ModelHealth.create(dir);
		expect(second.refusal("anthropic/claude-fable-5-1", NOW)).toBe("not supported");
		expect(second.refusal("anthropic/claude-fable-5-1", NOW + 60_000)).toBeUndefined();
		second.markRefused("anthropic/claude-opus-5", "gone", NOW + 5000, NOW + 10);
		const saved = JSON.parse(readFileSync(join(dir, "model-health.json"), "utf8"));
		expect(Object.keys(saved.models).sort()).toEqual(["anthropic/claude-fable-5-1", "anthropic/claude-opus-5"]);
	});

	it("tells a refused model from a failure that retrying or waiting fixes", () => {
		const unsupported = modelRefusal(
			failure(
				"Provider rejected the request (invalid_request_error, 400): Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required.",
				{ kind: "invalid_request", status: 400, providerErrorType: "invalid_request_error" },
			),
			NOW,
		);
		expect(unsupported).toEqual({
			until: NOW + DEFAULT_REFUSAL_HOLD_MS,
			reason: expect.stringContaining("does not support this model"),
		});

		expect(
			modelRefusal(failure("model: claude-fable-9 not found", { kind: "invalid_request", status: 404 }), NOW),
		).toMatchObject({ until: NOW + DEFAULT_REFUSAL_HOLD_MS });
		expect(
			modelRefusal(failure("The usage limit has been reached", { kind: "quota", retryAt: NOW + 3_600_000 }), NOW),
		).toMatchObject({ until: NOW + 3_600_000 });
		expect(
			modelRefusal(
				failure("Your plan does not include this", { kind: "quota", providerErrorType: "usage_not_included" }),
				NOW,
			),
		).toMatchObject({ until: NOW + DEFAULT_REFUSAL_HOLD_MS });

		// A malformed request, a rate limit and an overloaded provider are not the model's fault.
		expect(
			modelRefusal(
				failure("messages: text content blocks must be non-empty", { kind: "invalid_request", status: 400 }),
				NOW,
			),
		).toBeUndefined();
		expect(modelRefusal(failure("Rate limited", { kind: "rate_limit", status: 429 }), NOW)).toBeUndefined();
		expect(modelRefusal(failure("Overloaded", { kind: "overloaded", status: 529 }), NOW)).toBeUndefined();
		expect(modelRefusal({ ...failure("x", {}), stopReason: "stop" }, NOW)).toBeUndefined();
	});

	describe("on the Claude plan route", () => {
		afterEach(() => {
			vi.unstubAllEnvs();
			forgetClaudePlanExecutable();
		});

		const planRegistry = (anthropicKey: boolean, signedIn = true) => {
			const auth = AuthStorage.inMemory(signedIn ? { "claude-plan": CLAUDE_PLAN_CREDENTIAL } : {});
			if (anthropicKey) auth.setRuntimeApiKey("anthropic", "test-key");
			return ModelRegistry.inMemory(auth);
		};
		const pick = async (
			registry: ModelRegistry,
			role: "decider" | "strong" | "fast",
			health = ModelHealth.inMemory(),
		) => (await chooseTeamModel(role, { registry, settings: SettingsManager.inMemory(), health, now: NOW }))?.model;

		it("runs an anthropic candidate through the Claude plan when no Anthropic credential can, by default", async () => {
			vi.stubEnv("RELAY_CLAUDE_PLAN", undefined);
			const plan = planRegistry(false);
			expect(await pick(plan, "decider")).toMatchObject({ provider: "claude-plan", id: "claude-fable-5-1" });
			expect(await pick(plan, "strong")).toMatchObject({ provider: "claude-plan", id: "claude-sonnet-5-5" });

			// An Anthropic API key keeps its own models: the route is only the fallback.
			expect(await pick(planRegistry(true), "strong")).toMatchObject({
				provider: "anthropic",
				id: "claude-sonnet-5-5",
			});
			// Not signed in to the route: nothing to alias to.
			expect(await pick(planRegistry(false, false), "strong")).toBeUndefined();

			// A binary too old for Sonnet 5.5 (needs 2.1.284) moves the role to the next candidate it can run.
			rememberClaudePlanExecutable({ claudeCodeVersion: "2.1.282" });
			expect(await pick(planRegistry(false), "strong")).toMatchObject({
				provider: "claude-plan",
				id: "claude-sonnet-5",
			});
		});

		it("with the opt-out RELAY_CLAUDE_PLAN=0 never aliases", async () => {
			vi.stubEnv("RELAY_CLAUDE_PLAN", "0");
			expect(await pick(planRegistry(false), "strong")).toBeUndefined();
			expect(await pick(planRegistry(true), "strong")).toMatchObject({ provider: "anthropic" });
		});

		it("holds a model refused as needing a newer Claude Code until the binary changes", async () => {
			vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
			let version = "2.1.286";
			const options = { claudeCodeVersion: () => version };
			const refused: AssistantMessage = {
				...failure(
					"Claude Code 2.1.286 is below the minimum version for this model. Update Relay to get a newer Claude Code.",
					{
						kind: "invalid_request",
						status: 400,
						providerErrorType: "claude_code_version_too_old",
					},
				),
				api: "claude-agent-sdk",
				provider: "claude-plan",
				model: "claude-sonnet-5-5",
			};
			const refusal = modelRefusal(refused, NOW, () => version);
			expect(refusal).toEqual({
				until: NOW + CLAUDE_CODE_VERSION_HOLD_MS,
				reason: expect.stringContaining("below the minimum version"),
				claudeCodeVersion: "2.1.286",
			});

			ModelHealth.create(dir, options).hold("claude-plan/claude-sonnet-5-5", refusal!, NOW);
			const saved = JSON.parse(readFileSync(join(dir, "model-health.json"), "utf8"));
			expect(saved.models["claude-plan/claude-sonnet-5-5"]).toMatchObject({ claudeCodeVersion: "2.1.286" });

			const health = ModelHealth.create(dir, options);
			expect(health.refusal("claude-plan/claude-sonnet-5-5", NOW)).toContain("below the minimum version");
			expect(await pick(planRegistry(false), "strong", health)).toMatchObject({ id: "claude-sonnet-5" });

			// A Relay update (or claude.executable) brings another Claude Code: the hold lifts, and is dropped on the next save.
			version = "2.1.290";
			expect(health.refusal("claude-plan/claude-sonnet-5-5", NOW)).toBeUndefined();
			expect(await pick(planRegistry(false), "strong", health)).toMatchObject({ id: "claude-sonnet-5-5" });
			health.markRefused("anthropic/claude-opus-5", "gone", NOW + 5000, NOW);
			const after = JSON.parse(readFileSync(join(dir, "model-health.json"), "utf8"));
			expect(Object.keys(after.models)).toEqual(["anthropic/claude-opus-5"]);

			// The same refusal from another provider is not a version hold, and a session lock is no refusal at all.
			expect(modelRefusal({ ...refused, provider: "anthropic" }, NOW)?.claudeCodeVersion).toBeUndefined();
			expect(
				modelRefusal(
					{
						...refused,
						errorMessage: "model unavailable: the session is open in another Relay process",
						diagnostics: [
							{
								type: "provider_stream_failure",
								timestamp: NOW,
								details: { kind: "unknown", providerErrorType: "claude_plan_session_locked" },
							},
						],
					},
					NOW,
				),
			).toBeUndefined();
		});
	});
});
