import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { ModelHealth } from "../src/core/model-team.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { cacheRelayPlan } from "./utilities.js";

describe("a new session plans on a top model (D-60)", () => {
	let tempDir: string;
	let registry: ModelRegistry;

	beforeEach(() => {
		tempDir = join(tmpdir(), `relay-team-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		/* The team choosing a model for a new session is the router, and the
		   router is part of Pro (D-63). These cases are about WHICH model it
		   picks, so the machine is on a plan that lets it pick; the case at the
		   end of the file is the one about not having it. */
		cacheRelayPlan(tempDir, "pro");
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "test-key");
		registry = ModelRegistry.inMemory(auth);
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	const start = (options: Partial<Parameters<typeof createAgentSession>[0]> = {}) =>
		createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry: registry,
			settingsManager: SettingsManager.inMemory({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5" }),
			sessionManager: SessionManager.inMemory(),
			...options,
		});

	it("with no saved default, starts on the best top model and marks it as the team's choice", async () => {
		const { session } = await start({ settingsManager: SettingsManager.inMemory({}) });
		expect(session.model?.id).toBe("claude-fable-5-1");
		expect(session.teamRole).toBe("decider");
		session.dispose();
	});

	it("starts on the saved default, the model the person last chose, not the planner's", async () => {
		const { session, modelFallbackMessage } = await start();
		expect(session.model?.id).toBe("claude-haiku-4-5");
		expect(session.teamRole).toBeUndefined();
		expect(modelFallbackMessage).toBeUndefined();
		session.dispose();
	});

	it("skips a top model a provider refused recently", async () => {
		ModelHealth.create(tempDir).markRefused("anthropic/claude-fable-5-1", "not supported", Date.now() + 60_000);
		const { session } = await start({ settingsManager: SettingsManager.inMemory({}) });
		expect(session.model?.id).toBe("claude-fable-5");
		session.dispose();
	});

	it("keeps a model chosen for the session, a child's depth and the setting that turns planning off", async () => {
		const chosen = await start({ model: getModel("anthropic", "claude-sonnet-5") });
		expect(chosen.session.model?.id).toBe("claude-sonnet-5");
		expect(chosen.session.teamRole).toBeUndefined();
		chosen.session.dispose();

		const child = await start({ rlmDepth: 1 });
		expect(child.session.model?.id).toBe("claude-haiku-4-5");
		expect(child.session.teamRole).toBeUndefined();
		child.session.dispose();

		const off = await start({
			settingsManager: SettingsManager.inMemory({
				defaultProvider: "anthropic",
				defaultModel: "claude-haiku-4-5",
				models: { autoPlanner: false },
			}),
		});
		expect(off.session.model?.id).toBe("claude-haiku-4-5");
		expect(off.session.teamRole).toBeUndefined();
		off.session.dispose();
	});

	it("STARTS ON THE SAVED DEFAULT WITHOUT THE ROUTER, which is what Free and a signed-out machine are (D-63)", async () => {
		/* A plan the team picks for you is the router. Without it a session
		   starts on the model in settings — the answer this gave before the
		   model team existed — and nothing else about the session changes. */
		cacheRelayPlan(tempDir, "free");

		const { session } = await start();

		expect(session.model?.id).toBe("claude-haiku-4-5");
		expect(session.teamRole).toBeUndefined();
		session.dispose();
	});

	it("falls back to the saved default when no top model can run", async () => {
		writeFileSync(join(tempDir, "models.json"), "{}");
		const onlyHaiku = Object.create(registry) as ModelRegistry;
		onlyHaiku.getExecutableModels = async () =>
			registry.getAvailable().filter((model) => model.id === "claude-haiku-4-5");
		const { session } = await start({ modelRegistry: onlyHaiku });
		expect(session.model?.id).toBe("claude-haiku-4-5");
		expect(session.teamRole).toBeUndefined();
		session.dispose();
	});
});
