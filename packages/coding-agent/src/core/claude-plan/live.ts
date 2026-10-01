/**
 * The seam between the provider stream (stream.ts) and its two paths: the one-shot path (oneshot.ts, calls with no
 * tools) and the live conversation path (conversation.ts, calls with tools). Types (and one pure helper) only, so
 * either side, and side-question.ts, can import it without loading the runtime.
 */
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@relay/ai";
import type { ClaudeRuntime } from "./port.js";
import type { ClaudeCodeExecutable } from "./runtime.js";

/** The SDK port, ready to start Claude Code, and the binary it runs. */
export interface ClaudePlanLoadedRuntime {
	runtime: ClaudeRuntime;
	/** Undefined only for test runtimes. */
	executable?: ClaudeCodeExecutable;
	/** The installed @anthropic-ai/claude-agent-sdk version (recorded with each conversation start). */
	sdkVersion?: string;
}

/** What both paths need from the outside world; tests pass fakes. */
export interface ClaudePlanStreamDeps {
	/**
	 * The port and binary, installing the SDK runtime first when it is missing and consent was given. Rejects with a
	 * ClaudePlanRuntimeError when the route is off, the runtime is missing, or the binary fails its checks.
	 */
	loadRuntime(signal?: AbortSignal): Promise<ClaudePlanLoadedRuntime>;
	/** The fixed folder Claude Code runs in (S6's claudePlanWorkspaceDir()); created when missing. */
	workspaceDir(): string;
	/** The child's complete environment (env.ts), with its output-token ceiling. Never carries a credential. */
	buildEnv(options: { maxOutputTokens?: number }): Record<string, string>;
	/** Claude Code's stderr, for diagnostics. */
	stderr?: (data: string) => void;
}

/**
 * The live path: one long-lived Claude Code conversation per `options.sessionId`, Relay's tools hosted over MCP.
 * Implemented by conversation.ts (S8) as `streamClaudePlanLive`. Like every provider stream it never throws: failures
 * end the returned stream with an `error` event.
 */
export type StreamClaudePlanLive = (
	model: Model<Api>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	deps: ClaudePlanStreamDeps,
) => AssistantMessageEventStream;

/** The api the claude-plan provider registers (S6's CLAUDE_PLAN_API). */
const CLAUDE_AGENT_SDK_API = "claude-agent-sdk";

/**
 * The session id a side question runs under. On the Claude plan route the id keys the Claude Code conversation, so a
 * side question gets its own (`<parent>#side`) and never touches the parent's. Other providers key prompt caches on
 * it, which the side question's copy of the parent conversation should keep hitting, so they get the parent's.
 */
export function sideQuestionSessionId(parentSessionId: string | undefined, api: Api): string | undefined {
	if (parentSessionId === undefined || api !== CLAUDE_AGENT_SDK_API) return parentSessionId;
	return `${parentSessionId}#side`;
}
