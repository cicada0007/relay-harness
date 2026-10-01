/**
 * The feature suites' world: one scratch Relay install (agent dir, project, sessions, a scratch HOME and Claude config
 * dir), the loopback mock Messages API every mode talks to, and the model a session runs on in each mode:
 *
 * - "fake": claude-plan through Relay's production stream (stream.ts, per-session configureClaudePlanSession, the
 *   conversation registry, lineage, locks, overhead), with Claude Code emulated in process (emulated-claude-code.ts).
 * - "real": the same, with the real Claude Code binary of the SDK in CLAUDE_PLAN_SDK_DIR, sandboxed to loopback, with
 *   a refusing proxy, a scratch HOME and CLAUDE_CONFIG_DIR and a fake key (as the S5 spike ran it).
 * - "anthropic": the same scenario on Relay's own loop: the anthropic provider with an API key, against the same mock.
 *
 * Only the SDK runtime's install and load are swapped (runtime-seam.ts): everything from the provider stream down to
 * the SDK `query()` options is Relay's production code.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AssistantMessage, type Model, Type } from "@relay/ai";
import { ENV_AGENT_DIR } from "../../../src/config.js";
import type { AgentSession } from "../../../src/core/agent-session.js";
import { AuthStorage } from "../../../src/core/auth-storage.js";
import type { ClaudeAgentSdkModule, ClaudeRuntime } from "../../../src/core/claude-plan/port.js";
import { spawnClaudeProcessGroup } from "../../../src/core/claude-plan/process-tree.js";
import { getClaudePlanConversationRegistry } from "../../../src/core/claude-plan/registry.js";
import {
	configureClaudePlanSession,
	configureClaudePlanStream,
	forgetClaudePlanSession,
} from "../../../src/core/claude-plan/stream.js";
import type { ToolDefinition } from "../../../src/core/extensions/index.js";
import { ModelRegistry } from "../../../src/core/model-registry.js";
import { type CreateAgentSessionOptions, createAgentSession } from "../../../src/core/sdk.js";
import { SessionManager } from "../../../src/core/session-manager.js";
import { type Settings, SettingsManager } from "../../../src/core/settings-manager.js";
import {
	type CapturedRequest,
	type MockMessagesServer,
	type MockResponse,
	startMockMessagesServer,
} from "../fakes/mock-messages-server.js";
import { LOOPBACK_ONLY_PROFILE, startRefusingProxy } from "../spike/spike-lib.js";
import { EmulatedClaudeCode } from "./emulated-claude-code.js";
import { setFeatureRuntime } from "./runtime-seam.js";

export type FeatureMode = "fake" | "real" | "anthropic";

export const SDK_DIR = process.env.CLAUDE_PLAN_SDK_DIR;
export const MODEL_ID = "claude-sonnet-5-5";
const SANDBOX = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

export interface World {
	mode: FeatureMode;
	mock: MockMessagesServer;
	root: string;
	agentDir: string;
	cwd: string;
	sessionsDir: string;
	home: string;
	configDir: string;
	stderr: string[];
	/** Egress attempts the refusing proxy saw (real mode). */
	egress(): unknown[];
	/**
	 * Scripts the model. Requests that offer tools (Relay's turns) take `turns` in order; requests without tools (the
	 * one-shot path: compaction summaries, the Decider, refine plans) take `oneShots`. Past the end, `fallback` answers,
	 * else the request is recorded as unscripted and refused with a 400 nobody retries twice.
	 */
	script(script: ModelScript): void;
	/** Requests no scripted reply answered. */
	unscripted(): CapturedRequest[];
	/** The Messages requests of Relay's turns (with tools), and of the one-shot path (without). */
	turnRequests(): CapturedRequest[];
	oneShotRequests(): CapturedRequest[];
	/** The model spec Relay's queue resolves (`provider/id`). */
	modelSpec: string;
	/** The fake mode's emulated Claude Code (undefined in other modes). */
	emulator: EmulatedClaudeCode | undefined;
	/** A fresh model registry (a new Relay process re-reads auth and the catalogue). */
	modelRegistry(): ModelRegistry;
	model(registry: ModelRegistry): Model<any>;
	/** A session as Relay creates one, configured for the Claude plan as main.ts does. */
	session(options?: SessionOptions): Promise<AgentSession>;
	/** A new Relay process: every conversation of this one is closed, as on exit. */
	restartProcess(): Promise<void>;
	/** kill -9 of the Claude Code child of a session (fake mode: the emulated process dies the same way). */
	killClaudeCode(sessionId: string): Promise<void>;
	dispose(): Promise<void>;
}

export interface ModelScript {
	turns?: MockResponse[];
	oneShots?: MockResponse[];
	fallback?: MockResponse;
}

function offersTools(request: CapturedRequest): boolean {
	const tools = (request.body as { tools?: unknown[] } | undefined)?.tools;
	return Array.isArray(tools) && tools.length > 0;
}

export interface SessionOptions extends Partial<CreateAgentSessionOptions> {
	settings?: Partial<Settings>;
	/** Reopen this session file (a resume in a new process). */
	sessionFile?: string;
	inMemory?: boolean;
}

/** A Relay-side tool the scenarios hand the model; records each run. */
export function recordingTool(
	name: string,
	run: (
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
	) => Promise<AgentToolResultLike> | AgentToolResultLike,
): ToolDefinition & { runs: Array<Record<string, unknown>> } {
	const runs: Array<Record<string, unknown>> = [];
	return {
		name,
		label: name,
		description: `Test tool ${name}.`,
		parameters: Type.Object({ code: Type.String() }, { additionalProperties: false }),
		runs,
		execute: async (_id, params, signal) => {
			runs.push(params as Record<string, unknown>);
			const result = await run(params as Record<string, unknown>, signal);
			return { content: result.content, details: {} };
		},
	} as ToolDefinition & { runs: Array<Record<string, unknown>> };
}

export interface AgentToolResultLike {
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
}

export async function createWorld(mode: FeatureMode): Promise<World> {
	const root = mkdtempSync(join(tmpdir(), `cpf-${mode[0]}-`));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const sessionsDir = join(root, "sessions");
	const home = join(root, "home");
	const configDir = join(home, ".claude");
	const tmp = join(root, "tmp");
	for (const dir of [agentDir, cwd, sessionsDir, home, configDir, tmp]) mkdirSync(dir, { recursive: true });
	process.env[ENV_AGENT_DIR] = agentDir;
	process.env.RELAY_CLAUDE_PLAN = mode === "anthropic" ? "0" : "1";
	const mock = await startMockMessagesServer();
	// What a Relay process started here reads: the Claude-plan marker (no secret), or an Anthropic API key, and for
	// the anthropic loop the mock as the provider's base URL. Queue tasks build their sessions from these files.
	writeFileSync(
		join(agentDir, "auth.json"),
		JSON.stringify(
			mode === "anthropic"
				? { anthropic: { type: "api_key", key: "fake-key" } }
				: { "claude-plan": { type: "external", source: "claude-code" } },
		),
		{ mode: 0o600 },
	);
	if (mode === "anthropic") {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: mock.url } } }));
	}
	const unscripted: CapturedRequest[] = [];
	const proxy = mode === "real" ? await startRefusingProxy() : undefined;
	const stderr: string[] = [];
	// The parent environment Relay builds the child's allowlisted environment from: never the test process's own.
	const parentEnv: NodeJS.ProcessEnv = {
		PATH: "/usr/bin:/bin",
		HOME: home,
		CLAUDE_CONFIG_DIR: configDir,
		TMPDIR: tmp,
		RELAY_CLAUDE_PLAN: "1",
		...(proxy ? { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url, NO_PROXY: "127.0.0.1,localhost" } : {}),
	};

	let emulator: EmulatedClaudeCode | undefined;
	if (mode === "fake") {
		emulator = new EmulatedClaudeCode({ baseUrl: mock.url });
		const runtime: ClaudeRuntime = emulator;
		setFeatureRuntime({ kind: "emulated", runtime });
	} else if (mode === "real") {
		if (!SDK_DIR) throw new Error("real mode needs CLAUDE_PLAN_SDK_DIR");
		const sdkEntry = join(SDK_DIR, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs");
		const sdk = (await import(pathToFileURL(sdkEntry).href)) as ClaudeAgentSdkModule;
		// Every query Relay starts (live and one-shot) runs the real binary sandboxed to loopback, against the mock.
		const query: ClaudeAgentSdkModule["query"] = (params) => {
			// The SDK runs the binary it ships; stream.ts's resolved path is the seam's placeholder.
			const { pathToClaudeCodeExecutable: _placeholder, ...options } = params.options ?? {};
			const inner = options.spawnClaudeCodeProcess;
			return sdk.query({
				...params,
				options: {
					...options,
					env: {
						...options.env,
						HOME: home,
						CLAUDE_CONFIG_DIR: configDir,
						TMPDIR: tmp,
						ANTHROPIC_BASE_URL: mock.url,
						ANTHROPIC_API_KEY: "fake-key",
						HTTPS_PROXY: proxy!.url,
						HTTP_PROXY: proxy!.url,
						NO_PROXY: "127.0.0.1,localhost",
					},
					spawnClaudeCodeProcess: (spawnOptions) => {
						const sandboxed = SANDBOX
							? {
									...spawnOptions,
									command: "/usr/bin/sandbox-exec",
									args: ["-p", LOOPBACK_ONLY_PROFILE, spawnOptions.command, ...spawnOptions.args],
								}
							: spawnOptions;
						return inner ? inner(sandboxed) : spawnClaudeProcessGroup(sandboxed, (data) => stderr.push(data));
					},
				},
			});
		};
		setFeatureRuntime({ kind: "real", sdk: { ...sdk, query }, sdkDir: SDK_DIR });
	} else {
		setFeatureRuntime(undefined);
	}

	const configuredSessions = new Set<string>();
	const streamConfig = {
		agentDir,
		env: parentEnv,
		stderr: (data: string) => stderr.push(data),
	};
	if (mode !== "anthropic") configureClaudePlanStream(streamConfig);

	const world: World = {
		mode,
		mock,
		modelSpec: `${mode === "anthropic" ? "anthropic" : "claude-plan"}/${MODEL_ID}`,
		script(script) {
			const turns = [...(script.turns ?? [])];
			const oneShots = [...(script.oneShots ?? [])];
			mock.setResponder((request) => {
				const next = offersTools(request) ? turns.shift() : oneShots.shift();
				if (next) return next;
				if (script.fallback) return script.fallback;
				unscripted.push(request);
				return { error: { status: 400, type: "invalid_request_error", message: "mock: no scripted reply left" } };
			});
		},
		unscripted: () => [...unscripted],
		turnRequests: () => mock.messageRequests().filter(offersTools),
		oneShotRequests: () => mock.messageRequests().filter((request) => !offersTools(request)),
		root,
		agentDir,
		cwd,
		sessionsDir,
		home,
		configDir,
		stderr,
		emulator,
		egress: () => proxy?.attempts ?? [],
		modelRegistry() {
			const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
			const registry = ModelRegistry.inMemory(authStorage);
			if (mode === "anthropic") registry.registerProvider("anthropic", { baseUrl: mock.url });
			return registry;
		},
		model(registry) {
			const model = registry.find(mode === "anthropic" ? "anthropic" : "claude-plan", MODEL_ID);
			if (!model) throw new Error(`no ${mode} model ${MODEL_ID}`);
			return model;
		},
		async session(options = {}) {
			const registry = options.modelRegistry ?? world.modelRegistry();
			const { settings, sessionFile, inMemory, ...rest } = options;
			const sessionManager =
				rest.sessionManager ??
				(inMemory
					? SessionManager.inMemory()
					: sessionFile
						? SessionManager.open(sessionFile, sessionsDir)
						: SessionManager.create(cwd, sessionsDir));
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				authStorage: registry.authStorage,
				modelRegistry: registry,
				model: world.model(registry),
				sessionManager,
				settingsManager: SettingsManager.inMemory(settings ?? {}),
				noTools: "builtin",
				...rest,
			});
			if (mode !== "anthropic") {
				configureClaudePlanSession(session.sessionId, streamConfig);
				configuredSessions.add(session.sessionId);
			}
			return session;
		},
		async restartProcess() {
			await getClaudePlanConversationRegistry().closeAll();
			for (const id of configuredSessions) forgetClaudePlanSession(id);
			configuredSessions.clear();
			if (mode !== "anthropic") configureClaudePlanStream(streamConfig);
		},
		async killClaudeCode(sessionId) {
			const conversation = getClaudePlanConversationRegistry().get(sessionId);
			if (!conversation) throw new Error(`no live Claude Code conversation for ${sessionId}`);
			const pid = conversation.pid;
			if (!pid) throw new Error("the conversation has no pid");
			process.kill(pid, "SIGKILL");
		},
		async dispose() {
			await getClaudePlanConversationRegistry().closeAll();
			for (const id of configuredSessions) forgetClaudePlanSession(id);
			configureClaudePlanStream({});
			setFeatureRuntime(undefined);
			await mock.close();
			await proxy?.close();
			delete process.env[ENV_AGENT_DIR];
			delete process.env.RELAY_CLAUDE_PLAN;
			rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
		},
	};
	return world;
}

/**
 * A Messages API request as "role: blocks" lines, one per turn, with Claude Code's own additions (the environment
 * block, reminders) left out.
 */
export function requestShape(request: CapturedRequest | undefined): string[] {
	const body = (request?.body ?? {}) as { messages?: Array<{ role: string; content: unknown }> };
	const lines: string[] = [];
	for (const message of body.messages ?? []) {
		const blocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: (message.content as Array<Record<string, unknown>>);
		const parts = blocks
			.filter((block) => !isClaudeCodeAddition(block))
			.map((block) => {
				switch (block.type) {
					case "text":
						return `text(${String(block.text).split("\n")[0].slice(0, 70)})`;
					case "tool_use":
						return `tool_use(${block.id})`;
					case "tool_result":
						return `tool_result(${block.tool_use_id}${block.is_error ? ",error" : ""})`;
					case "image":
						return "image";
					default:
						return String(block.type);
				}
			});
		if (parts.length === 0) continue;
		// Consecutive messages of one role are one turn to the model (Claude Code merges them, the API joins them).
		const previous = lines.at(-1);
		if (previous?.startsWith(`${message.role}: `)) lines[lines.length - 1] = `${previous} + ${parts.join(" + ")}`;
		else lines.push(`${message.role}: ${parts.join(" + ")}`);
	}
	return lines;
}

/**
 * Text Claude Code adds to a request on its own: the environment block, reminders, the PostToolBatch stop line, and
 * the path of the file it keeps a tool's image in. The scenarios assert these where they matter; comparisons with
 * Relay's own loop leave them out.
 */
export function isClaudeCodeAddition(block: Record<string, unknown>): boolean {
	if (block.type !== "text") return false;
	const text = String(block.text);
	return (
		text.startsWith("<system-reminder>") ||
		text.startsWith("# Environment") ||
		/^<total_tokens>/.test(text) ||
		text.includes("You have been invoked in the following environment") ||
		text.startsWith("PostToolBatch hook stopped continuation: ") ||
		text.startsWith("[Image: source: ")
	);
}

export function assistantsOf(session: AgentSession): AssistantMessage[] {
	return session.messages.filter((message) => message.role === "assistant") as AssistantMessage[];
}

export function textOf(message: AssistantMessage | undefined): string {
	return (message?.content ?? [])
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
}
