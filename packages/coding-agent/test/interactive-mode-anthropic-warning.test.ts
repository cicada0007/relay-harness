import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { ANTHROPIC_SIGN_IN_RETIRING_NOTICE } from "../src/core/anthropic-subscription.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";

function createSettingsManager(warnings: { anthropicExtraUsage?: boolean } = {}) {
	return {
		getWarnings: vi.fn().mockReturnValue(warnings),
	};
}

describe("InteractiveMode.maybeWarnAboutAnthropicSubscriptionAuth", () => {
	test("warns once when Anthropic subscription auth is detected", async () => {
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsManager: createSettingsManager(),
			modelRegistry: {
				authStorage: {
					get: vi.fn().mockReturnValue(undefined),
				},
				getApiKeyForProvider: vi.fn().mockResolvedValue("sk-ant-oat01-test"),
			},
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});
		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});

		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
		expect(fakeThis.modelRegistry.getApiKeyForProvider).toHaveBeenCalledTimes(1);
	});

	test("warns when Anthropic OAuth is stored even if token refresh lookup would fail", async () => {
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsManager: createSettingsManager(),
			modelRegistry: {
				authStorage: {
					get: vi.fn().mockReturnValue({ type: "oauth" }),
				},
				getApiKeyForProvider: vi.fn().mockResolvedValue(undefined),
			},
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});

		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
		expect(fakeThis.modelRegistry.getApiKeyForProvider).not.toHaveBeenCalled();
	});

	test("does not warn for non-Anthropic models", async () => {
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsManager: createSettingsManager(),
			modelRegistry: {
				authStorage: {
					get: vi.fn(),
				},
				getApiKeyForProvider: vi.fn(),
			},
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "openai",
		});

		expect(fakeThis.showWarning).not.toHaveBeenCalled();
		expect(fakeThis.modelRegistry.getApiKeyForProvider).not.toHaveBeenCalled();
	});

	test("does not warn when Anthropic extra usage warning is disabled", async () => {
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsManager: createSettingsManager({ anthropicExtraUsage: false }),
			modelRegistry: {
				authStorage: {
					get: vi.fn(),
				},
				getApiKeyForProvider: vi.fn(),
			},
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});

		expect(fakeThis.showWarning).not.toHaveBeenCalled();
		expect(fakeThis.modelRegistry.authStorage.get).not.toHaveBeenCalled();
		expect(fakeThis.modelRegistry.getApiKeyForProvider).not.toHaveBeenCalled();
	});
});

describe("InteractiveMode.showAnthropicSignInRetiringNotice", () => {
	let agentDir: string;
	let previous: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-retiring-"));
		previous = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
	});

	afterEach(() => {
		if (previous === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previous;
		rmSync(agentDir, { recursive: true, force: true });
	});

	function host(stored: unknown) {
		return {
			modelRegistry: { authStorage: { get: vi.fn().mockReturnValue(stored) } },
			showWarning: vi.fn(),
		};
	}

	test("tells a machine with the Claude sign-in stored once, across starts", () => {
		const signedIn = { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 };
		const first: any = host(signedIn);
		(InteractiveMode as any).prototype.showAnthropicSignInRetiringNotice.call(first);
		(InteractiveMode as any).prototype.showAnthropicSignInRetiringNotice.call(first);
		expect(first.showWarning).toHaveBeenCalledTimes(1);
		expect(first.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_RETIRING_NOTICE);

		const nextStart: any = host(signedIn);
		(InteractiveMode as any).prototype.showAnthropicSignInRetiringNotice.call(nextStart);
		expect(nextStart.showWarning).not.toHaveBeenCalled();
	});

	test("says nothing to a machine without the sign-in", () => {
		const withKey: any = host({ type: "api_key", key: "test-anthropic-key" });
		(InteractiveMode as any).prototype.showAnthropicSignInRetiringNotice.call(withKey);
		expect(withKey.showWarning).not.toHaveBeenCalled();
	});
});
