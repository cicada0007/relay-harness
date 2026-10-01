import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import {
	ANTHROPIC_SIGN_IN_REMOVED,
	ANTHROPIC_SIGN_IN_REMOVED_FILE,
	ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
} from "../src/core/anthropic-subscription.js";
import { ANTHROPIC_SIGN_IN_REPLACED_NOTICE } from "../src/core/claude-plan/migrate.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";

// Built so this file does not carry a token-shaped literal.
const SUBSCRIPTION_TOKEN = ["sk", "ant", "oat01", "test"].join("-");

function host(apiKey: string | undefined) {
	return {
		anthropicSubscriptionTokenWarningShown: false,
		modelRegistry: { getApiKeyForProvider: vi.fn().mockResolvedValue(apiKey) },
		showWarning: vi.fn(),
	};
}

const warn = (self: unknown, model: { provider: string }) =>
	(InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionToken.call(self, model);

describe("InteractiveMode.maybeWarnAboutAnthropicSubscriptionToken", () => {
	test("says, once, that a Claude subscription token is not an API key", async () => {
		const self: any = host(SUBSCRIPTION_TOKEN);

		await warn(self, { provider: "anthropic" });
		await warn(self, { provider: "anthropic" });

		expect(self.showWarning).toHaveBeenCalledTimes(1);
		expect(self.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_REMOVED);
		expect(self.modelRegistry.getApiKeyForProvider).toHaveBeenCalledTimes(1);
	});

	test("says nothing for an Anthropic API key", async () => {
		const self: any = host("test-anthropic-key");
		await warn(self, { provider: "anthropic" });
		expect(self.showWarning).not.toHaveBeenCalled();
	});

	test("does not look up keys for other providers", async () => {
		const self: any = host(SUBSCRIPTION_TOKEN);
		await warn(self, { provider: "openai" });
		expect(self.showWarning).not.toHaveBeenCalled();
		expect(self.modelRegistry.getApiKeyForProvider).not.toHaveBeenCalled();
	});
});

describe("InteractiveMode.continueOnClaudePlanAfterSignInRemoval", () => {
	let agentDir: string;
	let previous: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-removed-notice-"));
		previous = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
	});

	afterEach(() => {
		if (previous === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previous;
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	const host = (answer: boolean): any => ({
		settingsManager: { getClaudeExecutable: () => undefined },
		showExtensionConfirm: vi.fn(async () => answer),
		showWarning: vi.fn(),
		moveSavedChoicesToClaudePlan: vi.fn(async () => {}),
	});
	const start = (self: unknown) =>
		(InteractiveMode as any).prototype.continueOnClaudePlanAfterSignInRemoval.call(self) as Promise<void>;

	test("asks a machine whose sign-in the migration deleted once, across starts; a no shows the notice", async () => {
		writeFileSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), '{"removedAt":"x","noticeShown":false}\n');
		const first = host(false);
		await start(first);
		await start(first);
		expect(first.showExtensionConfirm).toHaveBeenCalledTimes(1);
		expect(first.showWarning).toHaveBeenCalledTimes(1);
		// The Claude plan route is on by default, so the notice leads with it.
		expect(first.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_REPLACED_NOTICE);

		const nextStart = host(true);
		await start(nextStart);
		expect(nextStart.showExtensionConfirm).not.toHaveBeenCalled();
		expect(nextStart.showWarning).not.toHaveBeenCalled();
	});

	test("with the route opted out, tells the old one-line fix once, without asking", async () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "0");
		writeFileSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), '{"removedAt":"x","noticeShown":false}\n');
		const self = host(true);
		await start(self);
		expect(self.showExtensionConfirm).not.toHaveBeenCalled();
		expect(self.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN);
	});

	test("says nothing to a machine that never had the sign-in", async () => {
		const self = host(true);
		await start(self);
		expect(self.showWarning).not.toHaveBeenCalled();
		expect(self.showExtensionConfirm).not.toHaveBeenCalled();
	});
});
