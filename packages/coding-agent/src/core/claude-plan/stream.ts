/**
 * The `claude-agent-sdk` api's stream function. A call with no tools takes the one-shot path (oneshot.ts); a call with
 * tools takes the live conversation path (conversation.ts, S8).
 *
 * The provider credential is the "<authenticated>" sentinel (S6): it is ignored here and never reaches the binary,
 * which signs in with the person's own Claude Code login. `options.apiKey` and `options.headers` are not read.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@relay/ai";
import { createAssistantMessageEventStream, formatStreamFailureMessage, recordStreamFailure } from "@relay/ai";
import { VERSION } from "../../config.js";
import { getModelCatalogCachePath } from "../model-catalog-cache.js";
import {
	CLAUDE_PLAN_INSTALLED_LINE,
	claudePlanInstallLine,
	claudePlanWorkspaceDir,
	describeClaudePlanFailure,
} from "./auth.js";
import { type ClaudePlanLiveDeps, streamClaudePlanLive } from "./conversation.js";
import { emitClaudePlanConversationEvent } from "./conversation-events.js";
import { buildClaudePlanEnv } from "./env.js";
import type { ClaudePlanLoadedRuntime, ClaudePlanStreamDeps, StreamClaudePlanLive } from "./live.js";
import { emptyClaudePlanOutput, streamClaudePlanOneShot } from "./oneshot.js";
import { attachClaudePlanOverhead, ClaudePlanOverheadAccumulator, tapClaudePlanOverhead } from "./overhead.js";
import { type ClaudeAgentSdkModule, createClaudeRuntime } from "./port.js";
import { claudePlanSwitch, rememberClaudePlanExecutable } from "./provider.js";
import {
	ClaudePlanRuntimeError,
	ensureClaudeAgentSdkRuntime,
	getInstalledClaudeAgentSdkRuntime,
	loadClaudeAgentSdk,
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

/** Whether a call takes the one-shot path: it offers the model no tools. */
export function isClaudePlanOneShot(context: Context): boolean {
	return (context.tools?.length ?? 0) === 0;
}

/** The live conversations' unattached overhead, per Relay session id (overhead.ts). */
const conversationOverhead = new Map<string, ClaudePlanOverheadAccumulator>();

function conversationOverheadFor(sessionId: string): ClaudePlanOverheadAccumulator {
	let accumulator = conversationOverhead.get(sessionId);
	if (!accumulator) {
		accumulator = new ClaudePlanOverheadAccumulator();
		conversationOverhead.set(sessionId, accumulator);
	}
	return accumulator;
}

/**
 * The provider stream function over `deps`: no tools, one-shot; tools, the live path. Every query's frames are metered,
 * and what Claude Code used beyond the streamed requests is attached to the call's message (overhead.ts).
 */
export function createClaudePlanStreamFn(
	deps: ClaudePlanStreamDeps,
	live: StreamClaudePlanLive = streamClaudePlanLive,
): ClaudePlanStreamFn {
	return (model, context, options) => {
		try {
			const oneShot = isClaudePlanOneShot(context);
			const callOverhead = new ClaudePlanOverheadAccumulator();
			const sessionId = options?.sessionId;
			const sinks = {
				conversation: sessionId ? conversationOverheadFor(sessionId) : callOverhead,
				oneShot: callOverhead,
			};
			const metered: ClaudePlanStreamDeps = {
				...deps,
				loadRuntime: async (signal) => {
					const loaded = await deps.loadRuntime(signal);
					return { ...loaded, runtime: tapClaudePlanOverhead(loaded.runtime, sinks) };
				},
			};
			const stream = oneShot
				? streamClaudePlanOneShot(model, context, options, metered)
				: live(model, context, options, metered);
			return attachClaudePlanOverhead(stream, model, oneShot ? sinks.oneShot : sinks.conversation);
		} catch (error) {
			return claudePlanFailedStream(model, error);
		}
	};
}

export interface ClaudePlanStreamConfig {
	agentDir?: string;
	/** The local opt-out (RELAY_CLAUDE_PLAN=0) and the parent environment for the child's allowlist. Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	/** The `claude.executable` setting. */
	executableOverride?: string;
	/** The `npmCommand` setting, for installing the runtime. */
	npmCommand?: readonly string[];
	/**
	 * Told when Claude is downloaded for a call because it is missing: "start" with the one line ("Getting Claude ready
	 * (one-time, about 165 MB)…"), "done" with the tick. Nothing asks first (the founder's decision, 2 Oct 2026); the
	 * opt-out RELAY_CLAUDE_PLAN=0 and the remote switch still stop any download. Defaults to the start line on stderr,
	 * for runs without a screen (`relay -p`, the daemon, a queue).
	 */
	onInstall?: ClaudePlanInstallListener;
	stderr?: (data: string) => void;
	/** Test seam for the runtime install. */
	ensureRuntime?: typeof ensureClaudeAgentSdkRuntime;
}

export type ClaudePlanInstallListener = (event: { phase: "start" | "done"; line: string }) => void;

/** The default for a run without a screen: the one line, on stderr. */
export const claudePlanInstallToStderr: ClaudePlanInstallListener = (event) => {
	if (event.phase === "start") process.stderr.write(`${event.line}\n`);
};

/**
 * The real dependencies: the installed (or, when missing, freshly installed) SDK runtime, the binary resolved once per
 * process (`claude.executable` or the runtime's own, checked), the allowlisted environment and the fixed workspace.
 */
export function createDefaultClaudePlanStreamDeps(
	config: ClaudePlanStreamConfig = {},
): ClaudePlanStreamDeps & Pick<ClaudePlanLiveDeps, "lockDir" | "onConversationEvent"> {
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
			// The remote switch too, not only the local opt-out the install checks itself: neither ever downloads.
			const routeSwitch = claudePlanSwitch({ env, catalogPath: getModelCatalogCachePath(config.agentDir) });
			if (!routeSwitch.active) throw new ClaudePlanRuntimeError("disabled", routeSwitch.message);
			const tell = config.onInstall ?? claudePlanInstallToStderr;
			let installing = false;
			try {
				runtime = await (config.ensureRuntime ?? ensureClaudeAgentSdkRuntime)({
					agentDir: config.agentDir,
					env,
					consent: (request) => {
						installing = true;
						tell({ phase: "start", line: claudePlanInstallLine(request) });
						return true;
					},
					...(config.npmCommand ? { npmCommand: config.npmCommand } : {}),
					...(signal ? { signal } : {}),
				});
			} catch (error) {
				// What happened in plain words and the one thing to do, with npm's own lines after it.
				if (error instanceof ClaudePlanRuntimeError && error.code !== "disabled") {
					throw new ClaudePlanRuntimeError(error.code, describeClaudePlanFailure(error), { cause: error });
				}
				throw error;
			}
			if (installing) tell({ phase: "done", line: CLAUDE_PLAN_INSTALLED_LINE });
		}
		const executable = await resolveClaudeCodeExecutable(runtime, {
			env,
			probeEnv: buildEnv({}),
			...(config.executableOverride !== undefined ? { override: config.executableOverride } : {}),
		});
		// The model list greys out what this binary is too old for (provider.ts claudePlanUnavailableReason).
		rememberClaudePlanExecutable(executable);
		const sdk = await loadClaudeAgentSdk(runtime, { env });
		// Always the checked binary: the runtime's own, or the `claude.executable` override.
		const query: ClaudeAgentSdkModule["query"] = (params) =>
			(sdk.query as unknown as ClaudeAgentSdkModule["query"])({
				...params,
				options: { ...params.options, pathToClaudeCodeExecutable: executable.path },
			});
		return { runtime: createClaudeRuntime({ query }), executable, sdkVersion: runtime.sdkVersion };
	};

	return {
		loadRuntime(signal) {
			if (!pending) {
				pending = load(signal);
				// A failed load (route off, a failed download, a bad binary) is tried again on the next call.
				pending.catch(() => {
					pending = undefined;
				});
			}
			return pending;
		},
		workspaceDir() {
			const dir = claudePlanWorkspaceDir(config.agentDir);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			return dir;
		},
		buildEnv,
		// The live path's S9 pieces (conversation.ts): per-transcript locks under <agentDir>/claude-plan/locks, and
		// start/resume/reseed events to the process-wide listeners AgentSession records as claude_plan_conversation
		// entries. hasTranscript is left to conversation.ts's default, claudeTranscriptHasEntry on the Claude config dir
		// of the environment built for that very call, so the check always reads where the child writes.
		lockDir: join(dirname(claudePlanWorkspaceDir(config.agentDir)), "locks"),
		onConversationEvent: emitClaudePlanConversationEvent,
		...(config.stderr ? { stderr: config.stderr } : {}),
	};
}

/** The process default: sessions configured with {@link configureClaudePlanSession} use their own. */
let defaultStreamFn: ClaudePlanStreamFn | undefined;
const sessionStreamFns = new Map<string, ClaudePlanStreamFn>();

/**
 * Sets the process default the provider stream runs with (the `claude.executable` override, npmCommand, where the
 * one-time download is said), dropping the binary resolved so far. Calls from a session nothing configured (a queue
 * Decider call, an inline subagent) use this default.
 */
export function configureClaudePlanStream(config: ClaudePlanStreamConfig, live?: StreamClaudePlanLive): void {
	defaultStreamFn = createClaudePlanStreamFn(createDefaultClaudePlanStreamDeps(config), live);
}

/**
 * The settings one Relay session's calls run with, keyed by its session id (the `options.sessionId` of each call; a
 * side question's `<id>#side` uses its parent's). A daemon worker hosts interactive and headless sessions in one
 * process, so each says the one-time download where its person sees it. Forget it when the session is disposed.
 */
export function configureClaudePlanSession(
	sessionId: string,
	config: ClaudePlanStreamConfig,
	live?: StreamClaudePlanLive,
): void {
	sessionStreamFns.set(sessionId, createClaudePlanStreamFn(createDefaultClaudePlanStreamDeps(config), live));
}

/** Drops a disposed session's settings and unattached overhead. */
export function forgetClaudePlanSession(sessionId: string): void {
	for (const id of [sessionId, `${sessionId}#side`]) {
		sessionStreamFns.delete(id);
		conversationOverhead.delete(id);
	}
}

function streamFnFor(sessionId: string | undefined): ClaudePlanStreamFn {
	if (sessionId !== undefined) {
		const own = sessionStreamFns.get(sessionId) ?? sessionStreamFns.get(sessionId.replace(/#side$/, ""));
		if (own) return own;
	}
	defaultStreamFn ??= createClaudePlanStreamFn(createDefaultClaudePlanStreamDeps());
	return defaultStreamFn;
}

/**
 * The `claude-agent-sdk` api's stream function, for registerApiProvider's `stream` and `streamSimple`. Uses the calling
 * session's {@link configureClaudePlanSession} settings, else the {@link configureClaudePlanStream} default, else the
 * defaults (no override; a missing runtime is installed with the line on stderr).
 */
export const streamClaudePlan: ClaudePlanStreamFn = (model, context, options) =>
	streamFnFor(options?.sessionId)(model, context, options);
