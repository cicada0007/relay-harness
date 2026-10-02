import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, getModel } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_SIGN_IN_REMOVED_FILE } from "../src/core/anthropic-subscription.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { CLAUDE_PLAN_CREDENTIAL } from "../src/core/claude-plan/auth.js";
import { forgetClaudePlanExecutable, rememberClaudePlanExecutable } from "../src/core/claude-plan/provider.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { ModelHealth } from "../src/core/model-team.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { type Settings, SettingsManager } from "../src/core/settings-manager.js";
import { chooseStartupModel } from "../src/core/startup-model.js";
import { cacheRelayPlan } from "./utilities.js";

/*
 * The founder's machine on 2 Oct 2026: signed in to the Claude plan route and to OpenAI Codex, no Anthropic credential
 * since Relay's old Claude sign-in was removed, on Pro (the router is in the plan). Every new session since 1 Oct had
 * started on a model he did not choose (Fable 5.1, GPT-6 Astra, Opus 4.7) instead of the one he last picked.
 */
describe("the model a session starts on", () => {
	let agentDir: string;

	beforeEach(() => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		agentDir = join(tmpdir(), `relay-startup-model-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "models.json"), "{}");
		writeFileSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), '{"removedAt":"x","noticeShown":true}\n');
		cacheRelayPlan(agentDir, "pro");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		forgetClaudePlanExecutable();
		rmSync(agentDir, { recursive: true, force: true });
	});

	const founderRegistry = (options: { plan?: boolean; codex?: boolean } = {}) => {
		const auth = AuthStorage.inMemory(options.plan === false ? {} : { "claude-plan": CLAUDE_PLAN_CREDENTIAL });
		if (options.codex !== false) auth.setRuntimeApiKey("openai-codex", "test-key");
		return ModelRegistry.inMemory(auth);
	};
	const settings = (overrides: Partial<Settings> = {}) =>
		SettingsManager.inMemory({
			recentModels: ["anthropic/claude-opus-5", "anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5"],
			...overrides,
		});

	const start = (options: {
		settingsManager: SettingsManager;
		registry?: ModelRegistry;
		sessionManager?: SessionManager;
		rlmDepth?: number;
	}) =>
		createAgentSession({
			cwd: agentDir,
			agentDir,
			modelRegistry: options.registry ?? founderRegistry(),
			settingsManager: options.settingsManager,
			sessionManager: options.sessionManager ?? SessionManager.inMemory(),
			...(options.rlmDepth ? { rlmDepth: options.rlmDepth } : {}),
		});

	const assistant = (provider: string, model: string): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: provider === "claude-plan" ? "claude-agent-sdk" : "openai-codex-responses",
		provider,
		model,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});

	describe("a fresh session (relay, or one the daemon creates)", () => {
		it("starts on the model the person last chose, silently, even on Pro where the planner could choose", async () => {
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "claude-plan", defaultModel: "claude-sonnet-5-5" }),
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("claude-plan/claude-sonnet-5-5");
			expect(session.teamRole).toBeUndefined();
			expect(modelFallbackMessage).toBeUndefined();
			session.dispose();
		});

		it("moves off a saved Claude-plan model the runtime cannot run to Sonnet 5.5, and says so in one line", async () => {
			rememberClaudePlanExecutable({ claudeCodeVersion: "2.1.250" });
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "claude-plan", defaultModel: "claude-fable-5-1" }),
				registry: founderRegistry(),
			});
			// 2.1.250 runs neither Fable 5.1 (2.1.251) nor Sonnet 5.5 (2.1.284): the best Claude-plan model it can run.
			expect(session.model?.provider).toBe("claude-plan");
			expect(session.model?.id).not.toBe("claude-fable-5-1");
			expect(modelFallbackMessage).toMatch(
				/^Your default model claude-plan\/claude-fable-5-1 needs Claude Code 2\.1\.251 or newer.*\. Using claude-plan\/claude-/,
			);
			expect(modelFallbackMessage?.split("\n")).toHaveLength(1);
			session.dispose();
		});

		it("moves off a saved Claude-plan model a provider refused recently to Sonnet 5.5, never to another provider", async () => {
			ModelHealth.create(agentDir).markRefused(
				"claude-plan/claude-fable-5-1",
				"model not available",
				Date.now() + 60_000,
			);
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "claude-plan", defaultModel: "claude-fable-5-1" }),
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("claude-plan/claude-sonnet-5-5");
			expect(modelFallbackMessage).toBe(
				"Your default model claude-plan/claude-fable-5-1 was refused recently (model not available). Using claude-plan/claude-sonnet-5-5.",
			);
			session.dispose();
		});

		it("runs a saved Anthropic model with no Anthropic credential on the Claude plan, same model, and says so", async () => {
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-7" }),
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("claude-plan/claude-opus-4-7");
			expect(modelFallbackMessage).toBe(
				"Your default model anthropic/claude-opus-4-7 has no anthropic credential here. Using claude-plan/claude-opus-4-7, on your Claude plan.",
			);
			session.dispose();
		});

		it("without the Claude plan, an uncredentialed default falls to the most recent model that can run, with one line", async () => {
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({
					defaultProvider: "anthropic",
					defaultModel: "claude-opus-4-7",
					recentModels: ["anthropic/claude-opus-4-7", "openai-codex/gpt-5.6-sol", "openai-codex/gpt-5.5"],
				}),
				registry: founderRegistry({ plan: false }),
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("openai-codex/gpt-5.6-sol");
			expect(modelFallbackMessage).toBe(
				"Your default model anthropic/claude-opus-4-7 has no anthropic credential here. Using openai-codex/gpt-5.6-sol.",
			);
			session.dispose();
		});

		it("with no saved default lets the planner choose (D-60), and never picks a model without a credential", async () => {
			const { session } = await start({ settingsManager: settings() });
			expect(session.teamRole).toBe("decider");
			expect(session.model?.provider).toBe("claude-plan");
			session.dispose();

			cacheRelayPlan(agentDir, "free");
			const free = await start({ settingsManager: settings() });
			// No router: the Claude plan's usual model, ready to move to the planner if the plan changes.
			expect(`${free.session.model?.provider}/${free.session.model?.id}`).toBe("claude-plan/claude-opus-5");
			expect(free.session.teamRole).toBeUndefined();
			free.session.dispose();
		});

		it("a subagent with no model of its own starts on the saved default too", async () => {
			const { session } = await start({
				settingsManager: settings({ defaultProvider: "claude-plan", defaultModel: "claude-sonnet-5-5" }),
				rlmDepth: 1,
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("claude-plan/claude-sonnet-5-5");
			session.dispose();
		});
	});

	describe("-c / resume, and the sessions an update restart brings back", () => {
		it("keeps the session's own model, not the saved default", async () => {
			const sessionManager = SessionManager.inMemory(agentDir);
			sessionManager.appendModelChange("openai-codex", "gpt-5.5");
			sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			sessionManager.appendMessage(assistant("openai-codex", "gpt-5.5"));
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "claude-plan", defaultModel: "claude-sonnet-5-5" }),
				sessionManager,
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("openai-codex/gpt-5.5");
			expect(modelFallbackMessage).toBeUndefined();
			session.dispose();
		});

		it("keeps a draft's model too: a session with a model change and no messages yet", async () => {
			const sessionManager = SessionManager.inMemory(agentDir);
			sessionManager.appendModelChange("openai-codex", "gpt-5.5");
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "claude-plan", defaultModel: "claude-sonnet-5-5" }),
				sessionManager,
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("openai-codex/gpt-5.5");
			expect(session.teamRole).toBeUndefined();
			expect(modelFallbackMessage).toBeUndefined();
			session.dispose();
		});

		it("restores an Anthropic session with no Anthropic credential on the Claude plan, same model", async () => {
			const sessionManager = SessionManager.inMemory(agentDir);
			sessionManager.appendModelChange("anthropic", "claude-opus-5");
			sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "openai-codex", defaultModel: "gpt-5.5" }),
				sessionManager,
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("claude-plan/claude-opus-5");
			expect(modelFallbackMessage).toBe(
				"This session's model anthropic/claude-opus-5 has no anthropic credential here. Using claude-plan/claude-opus-5, on your Claude plan.",
			);
			session.dispose();
		});

		it("a session whose model can no longer run moves to the same provider's best model, with one line", async () => {
			const sessionManager = SessionManager.inMemory(agentDir);
			sessionManager.appendModelChange("claude-plan", "claude-retired-9");
			sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			const { session, modelFallbackMessage } = await start({
				settingsManager: settings({ defaultProvider: "openai-codex", defaultModel: "gpt-5.5" }),
				sessionManager,
			});
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("claude-plan/claude-sonnet-5-5");
			expect(modelFallbackMessage).toBe(
				"This session's model claude-plan/claude-retired-9 is not in the model list any more. Using claude-plan/claude-sonnet-5-5.",
			);
			session.dispose();
		});
	});

	describe("the choice the terminal makes before the daemon answers (relay's own startup)", () => {
		it("matches the daemon's: the saved default, then a same-provider fallback with one line", async () => {
			const registry = founderRegistry();
			const health = ModelHealth.inMemory();
			const base = { registry, health, plannerAllowed: true, routerInPlan: () => true };

			const kept = await chooseStartupModel({
				...base,
				settings: settings({ defaultProvider: "claude-plan", defaultModel: "claude-sonnet-5-5" }),
			});
			expect(kept).toEqual({ model: registry.find("claude-plan", "claude-sonnet-5-5") });

			const moved = await chooseStartupModel({
				...base,
				settings: settings({ defaultProvider: "openai-codex", defaultModel: "gpt-0-retired" }),
			});
			// A saved id this build's catalogue lacks still starts, on its provider's template (catalogue churn).
			expect(`${moved.model?.provider}/${moved.model?.id}`).toBe("openai-codex/gpt-0-retired");

			const noCredential = await chooseStartupModel({
				...base,
				registry: founderRegistry({ codex: false }),
				settings: settings({ defaultProvider: "openai-codex", defaultModel: "gpt-5.5" }),
			});
			expect(`${noCredential.model?.provider}/${noCredential.model?.id}`).toBe("claude-plan/claude-opus-5");
			expect(noCredential.fallbackMessage).toBe(
				"Your default model openai-codex/gpt-5.5 has no openai-codex credential here. Using claude-plan/claude-opus-5.",
			);
		});

		it("keeps a model a person passes in", async () => {
			const model = getModel("openai-codex", "gpt-5.5");
			const { session } = await createAgentSession({
				cwd: agentDir,
				agentDir,
				model,
				modelRegistry: founderRegistry(),
				settingsManager: settings({ defaultProvider: "claude-plan", defaultModel: "claude-sonnet-5-5" }),
				sessionManager: SessionManager.inMemory(),
			});
			expect(session.model).toBe(model);
			session.dispose();
		});
	});
});
