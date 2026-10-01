/**
 * The one thing the feature suites swap in Relay's Claude-plan code: where the SDK runtime comes from. stream.ts's
 * production loader installs the SDK under the agent dir (with consent), resolves and probes its binary, and imports
 * it. The suites instead hand it the emulated Claude Code (fake mode) or the scratch SDK install in
 * CLAUDE_PLAN_SDK_DIR (real mode); everything after that (createDefaultClaudePlanStreamDeps, the live and one-shot
 * paths, port.ts's query options) runs unchanged.
 *
 * The test file mocks runtime.js and port.js with factories that read this seam through globalThis, so they need no
 * import of their own (vi.mock factories run before the file's imports are bound).
 */
import { join } from "node:path";
import type { ClaudeAgentSdkModule, ClaudeRuntime } from "../../../src/core/claude-plan/port.js";
import type { ClaudeAgentSdkRuntime, ClaudeCodeExecutable } from "../../../src/core/claude-plan/runtime.js";
import { EMULATED_CLAUDE_CODE_VERSION } from "./emulated-claude-code.js";

export const FEATURE_RUNTIME_KEY = Symbol.for("relay.claude-plan.feature-suites.runtime");

export interface FeatureRuntimeSeam {
	installed: ClaudeAgentSdkRuntime;
	executable: ClaudeCodeExecutable;
	sdk: ClaudeAgentSdkModule;
	/** port.ts's createClaudeRuntime, given stream.ts's query wrapper and the real implementation. */
	createRuntime(
		sdk: Pick<ClaudeAgentSdkModule, "query">,
		actual: (sdk: Pick<ClaudeAgentSdkModule, "query">) => ClaudeRuntime,
	): ClaudeRuntime;
}

export type FeatureRuntime =
	| { kind: "emulated"; runtime: ClaudeRuntime }
	| { kind: "real"; sdk: ClaudeAgentSdkModule; sdkDir: string };

function notCalled(): never {
	throw new Error("The emulated Claude Code has no SDK module.");
}

export function setFeatureRuntime(runtime: FeatureRuntime | undefined): void {
	const global = globalThis as Record<symbol, unknown>;
	if (!runtime) {
		delete global[FEATURE_RUNTIME_KEY];
		return;
	}
	const installDir = runtime.kind === "real" ? runtime.sdkDir : "/emulated";
	// Real mode drops this path from the query options, so the SDK runs the binary it ships (world.ts).
	const binaryPath = join(installDir, "claude");
	const seam: FeatureRuntimeSeam = {
		installed: {
			installDir,
			sdkVersion: "0.3.286",
			claudeCodeVersion: EMULATED_CLAUDE_CODE_VERSION,
			platform: `${process.platform}-${process.arch}`,
			binaryPath,
			sdkEntryPath: join(installDir, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"),
		},
		executable: { path: binaryPath, claudeCodeVersion: EMULATED_CLAUDE_CODE_VERSION, source: "bundled" },
		sdk:
			runtime.kind === "real"
				? runtime.sdk
				: {
						query: notCalled,
						createSdkMcpServer: notCalled,
						deleteSession: notCalled,
						AbortError: Error,
					},
		createRuntime: (sdk, actual) => (runtime.kind === "real" ? actual(sdk) : runtime.runtime),
	};
	global[FEATURE_RUNTIME_KEY] = seam;
}
