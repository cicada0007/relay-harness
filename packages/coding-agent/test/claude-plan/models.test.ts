import { describe, expect, it } from "vitest";
import { signInRefusesModel } from "../../src/core/anthropic-subscription.js";
import {
	compareClaudeCodeVersions,
	isModelRunnableByClaudeCode,
	MIN_CLAUDE_CODE_VERSION,
	minClaudeCodeVersionFor,
	parseClaudeCodeVersion,
} from "../../src/core/claude-plan/models.js";
import {
	CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
	CLAUDE_AGENT_SDK_VERSION,
} from "../../src/core/claude-plan/runtime-lock.generated.js";

describe("Claude Code minimum versions", () => {
	it("has the known entries", () => {
		expect(MIN_CLAUDE_CODE_VERSION).toEqual({
			"claude-fable-5-1": "2.1.251",
			"claude-opus-5-5": "2.1.280",
			"claude-sonnet-5-5": "2.1.284",
		});
	});

	// The CI check: the pinned SDK's bundled Claude Code runs every model the table lists.
	it(`pinned SDK ${CLAUDE_AGENT_SDK_VERSION} bundles a Claude Code that runs every listed model`, () => {
		for (const [model, minimum] of Object.entries(MIN_CLAUDE_CODE_VERSION)) {
			expect(
				isModelRunnableByClaudeCode(model, CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION),
				`${model} needs ${minimum}, the pin bundles ${CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION}`,
			).toBe(true);
		}
	});

	it("decides runnability by version, for dated ids too", () => {
		expect(isModelRunnableByClaudeCode("claude-opus-5-5", "2.1.279")).toBe(false);
		expect(isModelRunnableByClaudeCode("claude-opus-5-5", "2.1.280")).toBe(true);
		expect(isModelRunnableByClaudeCode("claude-sonnet-5-5-20260901", "2.1.283")).toBe(false);
		expect(isModelRunnableByClaudeCode("claude-sonnet-5-5-20260901", "2.1.284")).toBe(true);
		expect(isModelRunnableByClaudeCode("claude-fable-5-1", "2.2.0")).toBe(true);
		expect(isModelRunnableByClaudeCode("claude-opus-4-8", "1.0.0")).toBe(true);
		expect(minClaudeCodeVersionFor("claude-opus-5-5-20260901")).toBe("2.1.280");
		expect(minClaudeCodeVersionFor("claude-haiku-4-5")).toBeUndefined();
	});

	it("compares numerically, not lexically", () => {
		expect(compareClaudeCodeVersions("2.1.100", "2.1.99")).toBeGreaterThan(0);
		expect(compareClaudeCodeVersions("2.1.286", "2.1.286")).toBe(0);
		expect(compareClaudeCodeVersions("2.0.999", "2.1.0")).toBeLessThan(0);
	});

	it("keeps the retired sign-in's refusals", () => {
		expect(signInRefusesModel("claude-opus-5-5")).toBe(true);
		expect(signInRefusesModel("claude-fable-5-1")).toBe(true);
		expect(signInRefusesModel("claude-opus-4-8")).toBe(false);
	});
});

describe("parseClaudeCodeVersion", () => {
	it.each([
		["2.1.286 (Claude Code)\n", "2.1.286"],
		["2.1.286", "2.1.286"],
		["  v2.1.300 (Claude Code)", "2.1.300"],
		["2.2.0-beta.1 (Claude Code)", "2.2.0"],
		["Claude Code 2.1.286", undefined],
		["", undefined],
		["error: unknown option", undefined],
		["2.1", undefined],
	])("%j -> %j", (output, expected) => {
		expect(parseClaudeCodeVersion(output)).toBe(expected);
	});
});
