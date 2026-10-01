/**
 * S12: Relay's feature flows end to end on the Claude plan route, with no paid calls. Every scenario (scenarios.ts)
 * runs through a real AgentSession, queue runner or supervisor, in up to three modes from the one definition:
 *
 * - fake: Claude Code emulated in process behind Relay's production stream (every CI run);
 * - real: the real Claude Code binary of the SDK in CLAUDE_PLAN_SDK_DIR, sandboxed to loopback (skipped without it);
 * - anthropic: the same scenario on Relay's own anthropic loop with an API key, which the Claude-plan modes' turn
 *   counts and checkpoints must match (scenarios.ts says where a scenario cannot be compared fairly, and why).
 *
 * All three talk to the same loopback mock Messages API (fakes/mock-messages-server.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Checkpoints, scenarios } from "./scenarios.js";
import { createWorld, type FeatureMode, SDK_DIR, type World } from "./world.js";

// Only where the SDK runtime comes from is swapped (runtime-seam.ts); the factories read the seam through globalThis.
vi.mock("../../../src/core/claude-plan/runtime.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, (...args: unknown[]) => unknown>>();
	const seam = () =>
		(globalThis as Record<symbol, Record<string, unknown> | undefined>)[
			Symbol.for("relay.claude-plan.feature-suites.runtime")
		];
	return {
		...actual,
		getInstalledClaudeAgentSdkRuntime: async (...args: unknown[]) =>
			seam() ? seam()!.installed : actual.getInstalledClaudeAgentSdkRuntime(...args),
		resolveClaudeCodeExecutable: async (...args: unknown[]) =>
			seam() ? seam()!.executable : actual.resolveClaudeCodeExecutable(...args),
		loadClaudeAgentSdk: async (...args: unknown[]) => (seam() ? seam()!.sdk : actual.loadClaudeAgentSdk(...args)),
	};
});
vi.mock("../../../src/core/claude-plan/port.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, (...args: unknown[]) => unknown>>();
	const seam = () =>
		(globalThis as Record<symbol, { createRuntime: (...args: unknown[]) => unknown } | undefined>)[
			Symbol.for("relay.claude-plan.feature-suites.runtime")
		];
	return {
		...actual,
		createClaudeRuntime: (sdk: unknown) =>
			seam() ? seam()!.createRuntime(sdk, actual.createClaudeRuntime) : actual.createClaudeRuntime(sdk),
	};
});

const AVAILABLE: FeatureMode[] = SDK_DIR ? ["anthropic", "fake", "real"] : ["anthropic", "fake"];

for (const scenario of scenarios) {
	describe(scenario.name, () => {
		const results = new Map<FeatureMode, Checkpoints>();
		let world: World | undefined;

		afterEach(async () => {
			await world?.dispose();
			world = undefined;
		});

		for (const mode of scenario.modes ?? (["anthropic", "fake", "real"] as FeatureMode[])) {
			it.skipIf(!AVAILABLE.includes(mode))(mode, { timeout: mode === "real" ? 120_000 : 60_000 }, async () => {
				world = await createWorld(mode);
				try {
					results.set(mode, await scenario.run(world));
				} catch (error) {
					if (world.stderr.length > 0)
						console.error(`${mode} stderr tail:\n${world.stderr.join("").slice(-3000)}`);
					throw error;
				}
				expect(world.unscripted().map((request) => JSON.stringify(request.body).slice(0, 300))).toEqual([]);
				expect(world.mock.unknownRequests().map((request) => `${request.method} ${request.path}`)).toEqual([]);
				expect(JSON.stringify(world.mock.messageRequests())).not.toContain("You are Claude Code");
				expect(world.egress()).toEqual([]);
			});
		}

		const compare = scenario.compare;
		if (Array.isArray(compare)) {
			it("matches the same scenario on the local anthropic loop", () => {
				const reference = results.get("anthropic");
				const others = [...results.entries()].filter(([mode]) => mode !== "anthropic");
				if (!reference || others.length === 0) return;
				for (const [mode, checkpoints] of others) {
					for (const key of compare) {
						expect(checkpoints[key], `${mode}: ${key}`).toEqual(reference[key]);
					}
				}
			});
		}
	});
}
