/**
 * The `claude-agent-sdk` api's stream function. A call with no tools takes the one-shot path (oneshot.ts); a call with
 * tools takes the live conversation path (conversation.ts, S8).
 *
 * The provider credential is the "<authenticated>" sentinel (S6): it is ignored here and never reaches the binary,
 * which signs in with the person's own Claude Code login. `options.apiKey` and `options.headers` are not read.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@relay/ai";
import { createAssistantMessageEventStream, formatStreamFailureMessage, recordStreamFailure } from "@relay/ai";
import { getAgentDir, VERSION } from "../../config.js";
import { buildClaudePlanEnv } from "./env.js";
import type { ClaudePlanLoadedRuntime, ClaudePlanStreamDeps, StreamClaudePlanLive } from "./live.js";
import { emptyClaudePlanOutput, streamClaudePlanOneShot } from "./oneshot.js";
import { type ClaudeAgentSdkModule, createClaudeRuntime } from "./port.js";
import {
	ClaudePlanRuntimeError,
	ensureClaudeAgentSdkRuntime,
	getInstalledClaudeAgentSdkRuntime,
	loadClaudeAgentSdk,
	type RuntimeInstallRequest,
	resolveClaudeCodeExecutable,
} from "./runtime.js";

export type ClaudePlanStreamFn = (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/** A stream that fails at once with `error`, in the provider-stream protocol. */
export function claudePlanFailedStream(model: Model<Api>, error: unknown): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const output = emptyClaudePlanOutput(model);
	output.stopReason = "error";
	output.errorMessage = formatStreamFailureMessage(error);
	recordStreamFailure(model, output, error);
	stream.push({ type: "error", reason: "error", error: output });
	stream.end();
	return stream;
}

/** Stands in for conversation.ts's `streamClaudePlanLive` until S8 lands. */
export const streamClaudePlanLiveUnavailable: StreamClaudePlanLive = (model) =>
	claudePlanFailedStream(
		model,
		new ClaudePlanRuntimeError("not_implemented", "live conversations are not available yet"),
	);

/** Whether a call takes the one-shot path: it offers the model no tools. */
export function isClaudePlanOneShot(context: Context): boolean {
	return (context.tools?.length ?? 0) === 0;
}

/** The provider stream function over `deps`: no tools, one-shot; tools, the live path. */
export function createClaudePlanStreamFn(
	deps: ClaudePlanStreamDeps,
	live: StreamClaudePlanLive = streamClaudePlanLiveUnavailable,
): ClaudePlanStreamFn {
	return (model, context, options) => {
		try {
			return isClaudePlanOneShot(context)
				? streamClaudePlanOneShot(model, context, options, deps)
				: live(model, context, options, deps);
		} catch (error) {
			return claudePlanFailedStream(model, error);
		}
	};
}

/** The fixed folder Claude Code runs in. Same path as S6's claudePlanWorkspaceDir() (auth.ts). */
export function claudePlanStreamWorkspaceDir(agentDir: string = getAgentDir()): string {
	return join(agentDir, "claude-plan", "workspace");
}

export interface ClaudePlanStreamConfig {
	agentDir?: string;
	/** The kill switch (RELAY_CLAUDE_PLAN) and the parent environment for the child's allowlist. Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	/** The `claude.executable` setting. */
	executableOverride?: string;
	/** The `npmCommand` setting, for installing the runtime. */
	npmCommand?: readonly string[];
	/**
	 * Asked before the SDK runtime is downloaded when it is missing (a `claude.executable` sign-in does not install
	 * it). Without it a missing runtime fails the call and nothing is installed.
	 */
	consent?: (request: RuntimeInstallRequest) => boolean | Promise<boolean>;
	stderr?: (data: string) => void;
}

/**
 * The real dependencies: the installed (or, with consent, freshly installed) SDK runtime, the binary resolved once per
 * process (`claude.executable` or the runtime's own, checked), the allowlisted environment and the fixed workspace.
 */
export function createDefaultClaudePlanStreamDeps(config: ClaudePlanStreamConfig = {}): ClaudePlanStreamDeps {
	const parentEnv = (): NodeJS.ProcessEnv => config.env ?? process.env;
	const buildEnv = (options: { maxOutputTokens?: number }) =>
		buildClaudePlanEnv({
			relayVersion: VERSION,
			parentEnv: parentEnv(),
			...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
		});
	let pending: Promise<ClaudePlanLoadedRuntime> | undefined;

	const load = async (signal: AbortSignal | undefined): Promise<ClaudePlanLoadedRuntime> => {
		const env = parentEnv();
		let runtime = await getInstalledClaudeAgentSdkRuntime({ agentDir: config.agentDir, env });
		if (!runtime) {
			if (!config.consent) {
				throw new ClaudePlanRuntimeError(
					"not_installed",
					"The Claude Agent SDK runtime is not installed. Sign in to the Claude plan with /login to install it.",
				);
			}
			runtime = await ensureClaudeAgentSdkRuntime({
				agentDir: config.agentDir,
				env,
				consent: config.consent,
				...(config.npmCommand ? { npmCommand: config.npmCommand } : {}),
				...(signal ? { signal } : {}),
			});
		}
		const executable = await resolveClaudeCodeExecutable(runtime, {
			env,
			probeEnv: buildEnv({}),
			...(config.executableOverride !== undefined ? { override: config.executableOverride } : {}),
		});
		const sdk = await loadClaudeAgentSdk(runtime, { env });
		// Always the checked binary: the runtime's own, or the `claude.executable` override.
		const query: ClaudeAgentSdkModule["query"] = (params) =>
			(sdk.query as unknown as ClaudeAgentSdkModule["query"])({
				...params,
				options: { ...params.options, pathToClaudeCodeExecutable: executable.path },
			});
		return { runtime: createClaudeRuntime({ query }), executable };
	};

	return {
		loadRuntime(signal) {
			if (!pending) {
				pending = load(signal);
				// A failed load (route off, consent refused, a bad binary) is tried again on the next call.
				pending.catch(() => {
					pending = undefined;
				});
			}
			return pending;
		},
		workspaceDir() {
			const dir = claudePlanStreamWorkspaceDir(config.agentDir);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			return dir;
		},
		buildEnv,
		...(config.stderr ? { stderr: config.stderr } : {}),
	};
}

let configuredStreamFn: ClaudePlanStreamFn | undefined;

/**
 * Sets the settings the provider stream runs with (the `claude.executable` override, npmCommand, install consent),
 * dropping the binary resolved so far. Call it where settings are known, and again when they change.
 */
export function configureClaudePlanStream(config: ClaudePlanStreamConfig, live?: StreamClaudePlanLive): void {
	configuredStreamFn = createClaudePlanStreamFn(createDefaultClaudePlanStreamDeps(config), live);
}

/**
 * The `claude-agent-sdk` api's stream function, for registerApiProvider's `stream` and `streamSimple`. Uses the last
 * {@link configureClaudePlanStream} settings, or the defaults (installed runtime only, no override).
 */
export const streamClaudePlan: ClaudePlanStreamFn = (model, context, options) => {
	configuredStreamFn ??= createClaudePlanStreamFn(createDefaultClaudePlanStreamDeps());
	return configuredStreamFn(model, context, options);
};
