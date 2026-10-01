import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { ANTHROPIC_SIGN_IN_REMOVED, ANTHROPIC_SIGN_IN_REMOVED_FILE } from "../src/core/anthropic-subscription.js";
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

describe("InteractiveMode.showAnthropicSignInRemovedNotice", () => {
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
		rmSync(agentDir, { recursive: true, force: true });
	});

	const show = (self: unknown) => (InteractiveMode as any).prototype.showAnthropicSignInRemovedNotice.call(self);

	test("tells a machine whose sign-in the migration deleted once, across starts", () => {
		writeFileSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), '{"removedAt":"x","noticeShown":false}\n');
		const first: any = { showWarning: vi.fn() };
		show(first);
		show(first);
		expect(first.showWarning).toHaveBeenCalledTimes(1);
		// The Claude plan route is on by default, so the notice leads with it.
		expect(first.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_REPLACED_NOTICE);

		const nextStart: any = { showWarning: vi.fn() };
		show(nextStart);
		expect(nextStart.showWarning).not.toHaveBeenCalled();
	});

	test("says nothing to a machine that never had the sign-in", () => {
		const self: any = { showWarning: vi.fn() };
		show(self);
		expect(self.showWarning).not.toHaveBeenCalled();
	});
});
