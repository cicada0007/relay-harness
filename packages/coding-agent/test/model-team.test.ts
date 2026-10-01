import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, getModels, type KnownProvider } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import {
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
		]);
		expect(TEAM_CANDIDATES.strong).toEqual([
			"anthropic/claude-sonnet-5-5",
			"anthropic/claude-sonnet-5",
			"anthropic/claude-opus-4-7",
			"openai-codex/gpt-5.6-sol",
			"openai-codex/gpt-5.6-terra",
		]);
		expect(describeCandidates("decider")).toBe("Fable 5.1, then Fable 5, Opus 5.5, GPT-6 Astra, Opus 5, GPT-5.5");
		expect(describeCandidates("strong")).toBe("Sonnet 5.5, then Sonnet 5, Opus 4.7, GPT-5.6 Sol, GPT-5.6 Terra");
		expect(shortModelName("anthropic/claude-fable-5-1")).toBe("Fable 5.1");
		expect(shortModelName("openai-codex/gpt-5.5")).toBe("GPT-5.5");
	});

	it("names only models the bundled catalogue has", () => {
		for (const name of Object.values(TEAM_CANDIDATES).flat()) {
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
});
