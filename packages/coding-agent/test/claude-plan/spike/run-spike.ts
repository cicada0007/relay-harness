/**
 * S5 spike: runs the REAL Claude Code binary (bundled with
 * @anthropic-ai/claude-agent-sdk 0.3.286, CLI 2.1.286) through the real SDK
 * against the loopback mock Messages API, and records what it does.
 *
 * Not part of CI. No paid calls: ANTHROPIC_BASE_URL is the mock, the key is
 * fake, HOME and CLAUDE_CONFIG_DIR are scratch dirs, and on macOS the CLI runs
 * under sandbox-exec with all non-loopback egress denied (plus a refusing
 * proxy that records attempts).
 *
 * Rerun (from packages/coding-agent, Node 22):
 *   mkdir -p $SCRATCH/s5-sdk && cd $SCRATCH/s5-sdk && echo '{"private":true}' > package.json
 *   npm install --ignore-scripts @anthropic-ai/claude-agent-sdk@0.3.286 zod@^4 @anthropic-ai/sdk @modelcontextprotocol/sdk@^1.29.0
 *   cd <repo>/packages/coding-agent
 *   CLAUDE_PLAN_SDK_DIR=$SCRATCH/s5-sdk SPIKE_OUT=$SCRATCH/spike-out npx tsx test/claude-plan/spike/run-spike.ts [--record] [--only=name,name]
 *
 * SPIKE_PARK_MS sets how long the long-park experiment holds a handler (default 15000).
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	type ClaudeAgentSdkModule,
	type ClaudePlanToolServer,
	type ConversationOptions,
	type ConversationPort,
	createClaudeRuntime,
	type McpCallToolResult,
	type SdkMessage,
	type SdkUserMessage,
	type ToolCallContext,
} from "../../../src/core/claude-plan/port.js";
import { createFakeClaudeSpawn, loadFixture } from "../fakes/fake-cli.js";
import { buildStreamEvents, type ScriptedReply } from "../fakes/frames.js";
import { type CapturedRequest, type MockResponse, startMockMessagesServer } from "../fakes/mock-messages-server.js";
import {
	createRecordingSpawn,
	type Deferred,
	deferred,
	ensureDir,
	LOOPBACK_ONLY_PROFILE,
	listTree,
	rssKiB,
	type SpawnRecorder,
	sleep,
	startRefusingProxy,
} from "./spike-lib.js";

const SDK_DIR = process.env.CLAUDE_PLAN_SDK_DIR;
const OUT = resolve(process.env.SPIKE_OUT ?? "spike-out");
const RECORD = process.argv.includes("--record");
const ONLY = process.argv
	.find((arg) => arg.startsWith("--only="))
	?.slice(7)
	.split(",");
const PARK_MS = Number(process.env.SPIKE_PARK_MS ?? 15000);
const SANDBOX = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const MODEL = "claude-sonnet-5-5";
const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url));

if (!SDK_DIR) {
	console.error("Set CLAUDE_PLAN_SDK_DIR to a directory with node_modules/@anthropic-ai/claude-agent-sdk");
	process.exit(2);
}

const results: Record<string, unknown> = {};

// The SDK is installed outside the repo and loaded at runtime, exactly as the
// claude-plan loader will; a static import is impossible here.
const sdk = (await import(
	pathToFileURL(join(SDK_DIR, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")).href
)) as ClaudeAgentSdkModule;
const runtime = createClaudeRuntime(sdk);

const mock = await startMockMessagesServer();
const proxy = await startRefusingProxy();

interface Ctx {
	name: string;
	dir: string;
	home: string;
	config: string;
	cwd: string;
	recorder: SpawnRecorder;
}

function newCtx(name: string, options: { sharedDir?: string } = {}): Ctx {
	const dir = options.sharedDir ?? join(OUT, name);
	if (!options.sharedDir) rmSync(dir, { recursive: true, force: true });
	mock.clearQueue();
	return {
		name,
		dir,
		home: ensureDir(join(dir, "home")),
		config: ensureDir(join(dir, "home/.claude")),
		cwd: ensureDir(join(dir, "workspace")),
		recorder: createRecordingSpawn(SANDBOX),
	};
}

function cliEnv(ctx: Ctx, extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string | undefined> = {
		PATH: "/usr/bin:/bin",
		HOME: ctx.home,
		CLAUDE_CONFIG_DIR: ctx.config,
		TMPDIR: ensureDir(join(ctx.dir, "tmp")),
		ANTHROPIC_BASE_URL: mock.url,
		ANTHROPIC_API_KEY: "fake-key",
		HTTPS_PROXY: proxy.url,
		HTTP_PROXY: proxy.url,
		NO_PROXY: "127.0.0.1,localhost",
		CLAUDE_AGENT_SDK_CLIENT_APP: "relay-spike/0.0.0",
		CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
		ENABLE_TOOL_SEARCH: "false",
		DISABLE_COMPACT: "1",
		CLAUDE_CODE_MAX_RETRIES: "0",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
		CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000",
		...extra,
	};
	return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

interface Timed {
	at: number;
	message: SdkMessage;
}

/** Drains a port in the background so experiments can wait on conditions. */
class Pump {
	readonly seen: Timed[] = [];
	ended = false;
	error: string | undefined;
	private waiters: Array<() => void> = [];

	constructor(messages: AsyncIterable<SdkMessage>) {
		void (async () => {
			try {
				for await (const message of messages) {
					this.seen.push({ at: Date.now(), message });
					this.notify();
				}
			} catch (error) {
				this.error = error instanceof Error ? error.message : String(error);
			}
			this.ended = true;
			this.notify();
		})();
	}

	private notify() {
		for (const waiter of this.waiters.splice(0)) waiter();
	}

	async waitFor(predicate: (message: SdkMessage) => boolean, timeoutMs = 60000, from = 0): Promise<Timed | undefined> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const hit = this.seen.slice(from).find((t) => predicate(t.message));
			if (hit) return hit;
			if (this.ended || Date.now() > deadline) return undefined;
			await new Promise<void>((resolve) => {
				this.waiters.push(resolve);
				setTimeout(resolve, 200);
			});
		}
	}

	results(): SdkMessage[] {
		return this.seen.map((t) => t.message).filter((m) => m.type === "result");
	}
}

function user(text: string, extra: Partial<SdkUserMessage> = {}): SdkUserMessage {
	return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, ...extra };
}

const isResult = (m: SdkMessage) => m.type === "result";

function summarize(m: SdkMessage): string {
	if (m.type === "stream_event") return `stream_event:${(m.event as { type: string }).type}`;
	if (m.type === "assistant") {
		const block = m.message.content[0] as { type: string } | undefined;
		return `assistant:${block?.type ?? "empty"}${m.error ? `!${m.error}` : ""}${m.aborted ? "(aborted)" : ""}`;
	}
	if (m.type === "user") {
		const content = m.message.content;
		const kinds = typeof content === "string" ? "text" : content.map((b) => String(b.type)).join("+");
		return `user:${kinds}`;
	}
	if (m.type === "result") return `result:${m.subtype}/${String(m.terminal_reason)}/is_error=${m.is_error}`;
	if (m.type === "system") return `system:${m.subtype}`;
	return m.type;
}

function bodyOf(request: CapturedRequest): Record<string, any> {
	return (request.body ?? {}) as Record<string, any>;
}

function requestSummary(request: CapturedRequest) {
	const body = bodyOf(request);
	return {
		method: request.method,
		url: request.url,
		userAgent: request.headers["user-agent"],
		anthropicBeta: request.headers["anthropic-beta"],
		xApp: request.headers["x-app"],
		model: body.model,
		maxTokens: body.max_tokens,
		thinking: body.thinking,
		outputConfig: body.output_config,
		contextManagement: body.context_management,
		toolNames: Array.isArray(body.tools) ? body.tools.map((t: { name: string }) => t.name) : undefined,
		system: body.system,
		messages: body.messages,
		metadataKeys: body.metadata?.user_id ? Object.keys(JSON.parse(body.metadata.user_id)) : undefined,
	};
}

function mentionsClaudeCode(request: CapturedRequest): boolean {
	return JSON.stringify(request.body).includes("You are Claude Code");
}

function toolServer(
	handlers: Record<string, (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<McpCallToolResult>>,
	log: Array<Record<string, unknown>>,
): ClaudePlanToolServer {
	const schemas: Record<string, { description: string; schema: Record<string, unknown>; readOnly?: boolean }> = {
		ipython: {
			description: "Run a Python cell in Relay's kernel.",
			schema: {
				type: "object",
				properties: { code: { type: "string", description: "Python source" } },
				required: ["code"],
				additionalProperties: false,
			},
		},
		ask_decider: {
			description: "Ask the decider model a question.",
			schema: {
				type: "object",
				properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } } },
				required: ["question"],
			},
		},
		read_note: {
			description: "Read a note (read-only).",
			schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			readOnly: true,
		},
	};
	return {
		name: "relay",
		alwaysLoad: true,
		tools: Object.entries(schemas).map(([name, spec]) => ({
			name,
			description: spec.description,
			inputSchema: spec.schema,
			...(spec.readOnly ? { annotations: { readOnlyHint: true } } : {}),
			handler: async (args, ctx) => {
				const entry: Record<string, unknown> = {
					tool: name,
					args,
					toolUseId: ctx.toolUseId,
					meta: ctx.meta,
					at: Date.now(),
				};
				log.push(entry);
				const handler = handlers[name];
				const result = handler ? await handler(args, ctx) : { content: [{ type: "text" as const, text: "ok" }] };
				entry.resolvedAt = Date.now();
				return result;
			},
		})),
	};
}

function conversation(ctx: Ctx, options: Partial<ConversationOptions> & { env?: Record<string, string> } = {}) {
	const stderr: string[] = [];
	const port = runtime.startConversation({
		model: MODEL,
		systemPrompt: "You are Relay's spike agent. RELAY-SYSTEM-PROMPT-MARKER.",
		cwd: ctx.cwd,
		env: options.env ?? cliEnv(ctx),
		spawnClaudeCodeProcess: ctx.recorder.spawn,
		stderr: (data) => stderr.push(data),
		...options,
	});
	return { port, pump: new Pump(port.messages), stderr };
}

async function closeAndWait(port: ConversationPort, ctx: Ctx, ms = 4000) {
	port.close();
	const deadline = Date.now() + ms;
	while (Date.now() < deadline && ctx.recorder.children.some((c) => c.exitCode === null && c.signalCode === null)) {
		await sleep(100);
	}
	return ctx.recorder.children.map((c) => ({ exitCode: c.exitCode, signal: c.signalCode }));
}

function requestsSince(index: number): CapturedRequest[] {
	return mock.requests.slice(index);
}

function textReply(text: string, extra: Partial<ScriptedReply> = {}): ScriptedReply {
	return { content: [{ type: "text", text }], ...extra };
}

function sanitizeFrames(ctx: Ctx, frames: unknown): unknown {
	let text = JSON.stringify(frames);
	for (const [from, to] of [
		[ctx.cwd, "/workspace"],
		[ctx.config, "/home/.claude"],
		[ctx.home, "/home"],
		[ctx.dir, "/scratch"],
		[OUT, "/scratch"],
		[mock.url, "http://127.0.0.1:0"],
	] as const) {
		text = text.split(from).join(to);
	}
	text = text.replace(/"messaging_socket_path":"[^"]*"/g, '"messaging_socket_path":"/tmp/cc-socks/0.sock"');
	return JSON.parse(text);
}

function saveFixture(name: string, ctx: Ctx) {
	if (!RECORD) return;
	ensureDir(FIXTURES);
	const lines = (sanitizeFrames(ctx, ctx.recorder.frames) as Array<{ dir: string; frame: unknown }>).map((f) =>
		JSON.stringify({ dir: f.dir, frame: f.frame }),
	);
	writeFileSync(join(FIXTURES, name), `${lines.join("\n")}\n`);
}

function networkLines(debugFile: string): string[] {
	if (!existsSync(debugFile)) return ["(no debug file)"];
	return readFileSync(debugFile, "utf8")
		.split("\n")
		.filter((line) =>
			/fetch|http|ECONN|network|401|403|telemetry|bootstrap|growthbook|statsig|datadog|egress|proxy/i.test(line),
		)
		.map((line) => line.slice(0, 300));
}

type Experiment = () => Promise<unknown>;
const experiments: Record<string, Experiment> = {};

// --- 1. Egress and request shape on a one-shot run -------------------------------------------------
async function oneShot(ctx: Ctx, env: Record<string, string>, prompt = "ping", debugFile?: string) {
	const start = mock.requests.length;
	const attemptsBefore = proxy.attempts.length;
	mock.enqueue(textReply("pong"));
	const stderr: string[] = [];
	const messages: SdkMessage[] = [];
	const t0 = Date.now();
	let error: string | undefined;
	try {
		for await (const m of runtime.runOnce({
			model: MODEL,
			systemPrompt: "You are Relay's spike agent. RELAY-SYSTEM-PROMPT-MARKER.",
			cwd: ctx.cwd,
			env,
			prompt,
			spawnClaudeCodeProcess: ctx.recorder.spawn,
			stderr: (d) => stderr.push(d),
			...(debugFile ? { debugFile } : {}),
		})) {
			messages.push(m);
		}
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
	}
	await sleep(1500);
	return {
		elapsedMs: Date.now() - t0,
		error,
		messages: messages.map(summarize),
		init: messages.find((m) => m.type === "system" && m.subtype === "init"),
		result: messages.find(isResult),
		requests: requestsSince(start).map(requestSummary),
		egressAttempts: proxy.attempts.slice(attemptsBefore),
		stderrTail: stderr.join("").slice(-3000),
		filesAfter: listTree(ctx.dir).filter((f) => !f.startsWith("tmp/")),
	};
}

experiments.egress_default_traffic = async () => {
	const ctx = newCtx("egress_default_traffic");
	const debugFile = join(ctx.dir, "debug.log");
	const env = cliEnv(ctx, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined });
	const out = await oneShot(ctx, env, "ping", debugFile);
	return { ...out, sandboxed: SANDBOX, debugNetworkLines: networkLines(debugFile) };
};

experiments.egress_nonessential_disabled = async () => {
	const ctx = newCtx("egress_nonessential_disabled");
	const debugFile = join(ctx.dir, "debug.log");
	const out = await oneShot(ctx, cliEnv(ctx), "ping", debugFile);
	saveFixture("one-shot-text.jsonl", ctx);
	const first = out.requests.find((r) => r.url.startsWith("/v1/messages"));
	return {
		...out,
		sandboxed: SANDBOX,
		youAreClaudeCodeAnywhere: mock.requests.some(mentionsClaudeCode),
		debugNetworkLines: networkLines(debugFile),
		firstMessagesRequest: first,
	};
};

experiments.minimal_env = async () => {
	const variants: Record<string, (ctx: Ctx) => Record<string, string>> = {
		only_home_config_base_key: (ctx) => ({
			HOME: ctx.home,
			CLAUDE_CONFIG_DIR: ctx.config,
			ANTHROPIC_BASE_URL: mock.url,
			ANTHROPIC_API_KEY: "fake-key",
		}),
		no_config_dir: (ctx) => ({ HOME: ctx.home, ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: "fake-key" }),
		no_api_key: (ctx) => ({ HOME: ctx.home, CLAUDE_CONFIG_DIR: ctx.config, ANTHROPIC_BASE_URL: mock.url }),
		plan_allowlist_without_proxy: (ctx) => {
			const env = cliEnv(ctx);
			delete env.HTTPS_PROXY;
			delete env.HTTP_PROXY;
			delete env.NO_PROXY;
			return env;
		},
	};
	const out: Record<string, unknown> = {};
	for (const [name, build] of Object.entries(variants)) {
		const ctx = newCtx(`minimal_env_${name}`);
		const r = await oneShot(ctx, build(ctx));
		out[name] = {
			error: r.error,
			messages: r.messages,
			result: r.result,
			requestCount: r.requests.length,
			requests: r.requests.map((q) => `${q.method} ${q.url} ${q.userAgent}`),
			stderrTail: r.stderrTail.slice(-800),
			filesAfter: r.filesAfter,
			apiKeySource: (r.init as Record<string, unknown> | undefined)?.apiKeySource,
		};
	}
	return out;
};

// --- 2. Live conversation: parked tool handler, D-18 ordering, toolUseId, NO_PREFIX --------------
experiments.tool_roundtrip = async () => {
	const ctx = newCtx("tool_roundtrip");
	const log: Array<Record<string, unknown>> = [];
	const release: Deferred<void> = deferred();
	const handlerCalled: Deferred<number> = deferred();
	const start = mock.requests.length;
	const reply1: ScriptedReply = {
		id: "msg_spike_tool_1",
		content: [
			{ type: "thinking", thinking: "I should run a cell.", signature: "sig_spike_abc123" },
			{ type: "text", text: "Running it." },
			{ type: "tool_use", id: "toolu_spike_001", name: "ipython", input: { code: "1 + 1" } },
		],
		usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 },
	};
	mock.enqueue(
		reply1,
		textReply("The answer is 2.", { id: "msg_spike_tool_2" }),
		textReply("Second turn.", { id: "msg_spike_tool_3" }),
	);
	const tools = toolServer(
		{
			ipython: async () => {
				handlerCalled.resolve(Date.now());
				await release.promise;
				return { content: [{ type: "text", text: "2" }] };
			},
		},
		log,
	);
	const { port, pump, stderr } = conversation(ctx, { tools, thinking: { type: "adaptive", display: "summarized" } });
	const firstUserUuid = randomUUID();
	port.send(user("Compute 1 + 1.", { uuid: firstUserUuid }));
	const calledAt = await Promise.race([handlerCalled.promise, sleep(60000).then(() => undefined)]);
	const messageStop = pump.seen.find(
		(t) => t.message.type === "stream_event" && (t.message.event as { type: string }).type === "message_stop",
	);
	const toolUseFrame = pump.seen.find(
		(t) => t.message.type === "assistant" && (t.message.message.content[0] as { type: string })?.type === "tool_use",
	);
	const framesBeforeRelease = pump.seen.map((t) => summarize(t.message));
	const parkedAt = Date.now();
	await sleep(3000);
	const requestsWhileParked = requestsSince(start).length;
	release.resolve();
	const firstResult = await pump.waitFor(isResult, 30000);
	const afterFirst = pump.seen.length;
	port.send(user("And again?"));
	const secondResult = await pump.waitFor(isResult, 30000, afterFirst);
	const rss = ctx.recorder.children[0]?.pid ? await rssKiB(ctx.recorder.children[0].pid) : undefined;
	const exits = await closeAndWait(port, ctx);
	saveFixture("tool-roundtrip.jsonl", ctx);
	const reqs = requestsSince(start).filter((r) => r.path === "/v1/messages");
	const finalMessageStop = pump.seen.find(
		(t) => t.message.type === "stream_event" && (t.message.event as { type: string }).type === "message_stop",
	);
	const streamEvents = pump.seen
		.filter((t) => t.message.type === "stream_event")
		.map((t) => (t.message as { event: unknown }).event);
	const firstRequestEvents = streamEvents.slice(
		0,
		streamEvents.findIndex((e) => (e as { type: string }).type === "message_stop") + 1,
	);
	const expectedEvents = buildStreamEvents(reply1, MODEL);
	if (RECORD) {
		writeFileSync(
			join(FIXTURES, "stream-events-tool-turn.json"),
			`${JSON.stringify(firstRequestEvents, null, "\t")}\n`,
		);
	}
	const rawJsonSchemaSent = bodyOf(reqs[0]).tools?.find((t: { name: string }) => t.name === "ipython");
	return {
		handlerLog: log,
		toolUseIdMatches: log[0]?.toolUseId === "toolu_spike_001",
		timing: {
			messageStopSeenByHostAt: messageStop?.at,
			assistantToolUseFrameAt: toolUseFrame?.at,
			handlerCalledAt: calledAt,
			messageStopBeforeHandler: messageStop && calledAt ? messageStop.at <= calledAt : undefined,
			messageStopFinallySeenAt: finalMessageStop?.at,
			messageStopArrivedWhileParked: finalMessageStop
				? finalMessageStop.at < (log[0]?.resolvedAt as number)
				: undefined,
			parkedForMs: Date.now() - parkedAt,
		},
		requestsWhileParked,
		framesBeforeRelease,
		allFrames: pump.seen.map((t) => summarize(t.message)),
		streamEventsMatchSse: JSON.stringify(firstRequestEvents) === JSON.stringify(expectedEvents),
		firstStreamEventKeys: pump.seen.find((t) => t.message.type === "stream_event")?.message,
		assistantFrames: pump.seen.filter((t) => t.message.type === "assistant").map((t) => t.message),
		userEchoFrames: pump.seen.filter((t) => t.message.type === "user").map((t) => t.message),
		firstResult: firstResult?.message,
		secondResult: secondResult?.message,
		requests: reqs.map(requestSummary),
		toolSchemaAsSent: rawJsonSchemaSent,
		youAreClaudeCode: reqs.some(mentionsClaudeCode),
		childRssKiB: rss,
		exits,
		stderrTail: stderr.join("").slice(-2000),
		pumpError: pump.error,
	};
};

// --- 2b. Which allowedTools spelling permits a NO_PREFIX tool under dontAsk ---------------------
experiments.allowed_tools_forms = async () => {
	const out: Record<string, unknown> = {};
	for (const form of [["ipython"], ["mcp__relay__ipython"], ["mcp__relay"], ["mcp__relay__*"]]) {
		const ctx = newCtx(`allowed_${form[0].replace(/\W/g, "_")}`);
		const log: Array<Record<string, unknown>> = [];
		mock.enqueue(
			{ content: [{ type: "tool_use", id: "toolu_allow_1", name: "ipython", input: { code: "1" } }] },
			textReply("ok"),
		);
		const { port, pump } = conversation(ctx, { tools: toolServer({}, log), allowedTools: form });
		port.send(user("go"));
		await pump.waitFor(isResult, 30000);
		await closeAndWait(port, ctx);
		out[form.join(",")] = {
			handlerCalled: log.length > 0,
			denied: pump.seen.some((t) => t.message.type === "system" && t.message.subtype === "permission_denied"),
		};
	}
	return out;
};

// --- 3. Parallel tool calls: sequential or concurrent? -------------------------------------------
experiments.parallel_tools = async () => {
	const ctx = newCtx("parallel_tools");
	const log: Array<Record<string, unknown>> = [];
	const start = mock.requests.length;
	mock.enqueue(
		{
			content: [
				{ type: "tool_use", id: "toolu_par_1", name: "ipython", input: { code: "a = 1" } },
				{ type: "tool_use", id: "toolu_par_2", name: "ipython", input: { code: "b = 2" } },
				{ type: "tool_use", id: "toolu_par_3", name: "ask_decider", input: { question: "ok?" } },
			],
		},
		textReply("done non-readonly"),
		{
			content: [
				{ type: "tool_use", id: "toolu_ro_1", name: "read_note", input: { key: "x" } },
				{ type: "tool_use", id: "toolu_ro_2", name: "read_note", input: { key: "y" } },
			],
		},
		textReply("done readonly"),
	);
	const slow = async (args: Record<string, unknown>) => {
		await sleep(1500);
		return { content: [{ type: "text" as const, text: `ran ${JSON.stringify(args)}` }] };
	};
	const tools = toolServer({ ipython: slow, ask_decider: slow, read_note: slow }, log);
	const { port, pump } = conversation(ctx, { tools });
	port.send(user("Run three things."));
	await pump.waitFor(isResult, 60000);
	const mark = pump.seen.length;
	port.send(user("Read two notes."));
	await pump.waitFor(isResult, 60000, mark);
	await closeAndWait(port, ctx);
	const reqs = requestsSince(start).filter((r) => r.path === "/v1/messages");
	const overlaps = (a: Record<string, unknown>, b: Record<string, unknown>) =>
		(b.at as number) < (a.resolvedAt as number);
	return {
		calls: log.map((e) => ({ tool: e.tool, toolUseId: e.toolUseId, at: e.at, resolvedAt: e.resolvedAt })),
		nonReadOnlyConcurrent: log.length >= 3 ? overlaps(log[0], log[1]) || overlaps(log[1], log[2]) : undefined,
		readOnlyConcurrent: log.length >= 5 ? overlaps(log[3], log[4]) : undefined,
		order: log.map((e) => e.toolUseId),
		toolResultMessage: bodyOf(reqs[1] ?? reqs[0]).messages?.slice(-1),
		frames: pump.seen.map((t) => summarize(t.message)),
	};
};

// --- 4. Steering while a handler is parked ---------------------------------------------------------
async function steerExperiment(name: string, extra: Partial<SdkUserMessage>) {
	const ctx = newCtx(name);
	const log: Array<Record<string, unknown>> = [];
	const release: Deferred<void> = deferred();
	const called: Deferred<void> = deferred();
	const start = mock.requests.length;
	mock.enqueue(
		{ content: [{ type: "tool_use", id: "toolu_steer_1", name: "ipython", input: { code: "slow()" } }] },
		textReply("after steer"),
		textReply("extra turn"),
	);
	const tools = toolServer(
		{
			ipython: async () => {
				called.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "cell output" }] };
			},
		},
		log,
	);
	const { port, pump } = conversation(ctx, { tools });
	port.send(user("Start the slow cell."));
	await called.promise;
	const steerUuid = randomUUID();
	port.send(user("STEER: stop and summarise.", { uuid: steerUuid, ...extra }));
	await sleep(1500);
	const requestsBeforeRelease = requestsSince(start).filter((r) => r.path === "/v1/messages").length;
	release.resolve();
	await pump.waitFor(isResult, 30000);
	await sleep(4000);
	await closeAndWait(port, ctx);
	const reqs = requestsSince(start).filter((r) => r.path === "/v1/messages");
	return {
		requestsBeforeRelease,
		requestCount: reqs.length,
		secondRequestTail: bodyOf(reqs[1] ?? {}).messages?.slice(-2),
		thirdRequestTail: reqs[2] ? bodyOf(reqs[2]).messages?.slice(-3) : undefined,
		steerInSecondRequest: reqs[1] ? JSON.stringify(bodyOf(reqs[1]).messages).includes("STEER") : false,
		results: pump.results(),
		frames: pump.seen.map((t) => summarize(t.message)),
	};
}

experiments.steer_priority_next = () => steerExperiment("steer_priority_next", { priority: "next" });
experiments.steer_no_priority = () => steerExperiment("steer_no_priority", {});
experiments.steer_priority_now = () => steerExperiment("steer_priority_now", { priority: "now" });

// --- 5. Interrupt while parked and while streaming ----------------------------------------------
experiments.interrupt_while_parked = async () => {
	const ctx = newCtx("interrupt_while_parked");
	const log: Array<Record<string, unknown>> = [];
	const release: Deferred<void> = deferred();
	const called: Deferred<void> = deferred();
	const start = mock.requests.length;
	mock.enqueue(
		{ content: [{ type: "tool_use", id: "toolu_int_1", name: "ipython", input: { code: "forever()" } }] },
		textReply("after interrupt"),
		textReply("spare"),
	);
	const tools = toolServer(
		{
			ipython: async () => {
				called.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "late result" }] };
			},
		},
		log,
	);
	const { port, pump } = conversation(ctx, { tools });
	port.send(user("Run forever."));
	await called.promise;
	const mark = pump.seen.length;
	const interruptedAt = Date.now();
	let interruptError: string | undefined;
	try {
		await port.interrupt();
	} catch (e) {
		interruptError = String(e);
	}
	const interruptReturnedMs = Date.now() - interruptedAt;
	const resultAfterInterrupt = await pump.waitFor(isResult, 15000, mark);
	const framesAfterInterrupt = pump.seen.slice(mark).map((t) => summarize(t.message));
	const mark2 = pump.seen.length;
	port.send(user("What happened?"));
	const nextResult = await pump.waitFor(isResult, 30000, mark2);
	const handlerSettledBeforeRelease = log[0]?.resolvedAt !== undefined;
	release.resolve();
	await sleep(1500);
	const framesAfterLateRelease = pump.seen.slice(mark2).map((t) => summarize(t.message));
	await closeAndWait(port, ctx);
	const reqs = requestsSince(start).filter((r) => r.path === "/v1/messages");
	return {
		interruptError,
		interruptReturnedMs,
		resultAfterInterrupt: resultAfterInterrupt?.message,
		framesAfterInterrupt,
		handlerSettledBeforeRelease,
		nextResult: nextResult?.message,
		framesAfterLateRelease,
		requestCount: reqs.length,
		danglingToolUseInNextRequest: reqs[1] ? bodyOf(reqs[1]).messages : undefined,
	};
};

experiments.interrupt_while_streaming = async () => {
	const ctx = newCtx("interrupt_while_streaming");
	const hold: Deferred<void> = deferred();
	const start = mock.requests.length;
	const held: MockResponse = {
		reply: { content: [{ type: "text", text: "partial answer that never finishes" }], chunkSize: 8 },
		holdBeforeStop: hold.promise,
	};
	mock.enqueue(held, textReply("recovered"));
	const { port, pump } = conversation(ctx);
	port.send(user("Write a lot."));
	await pump.waitFor(
		(m) => m.type === "stream_event" && (m.event as { type: string }).type === "content_block_stop",
		30000,
	);
	const mark = pump.seen.length;
	await port.interrupt();
	const result = await pump.waitFor(isResult, 15000, mark);
	hold.resolve();
	const framesAfterInterrupt = pump.seen.slice(mark).map((t) => summarize(t.message));
	const mark2 = pump.seen.length;
	port.send(user("Continue."));
	const next = await pump.waitFor(isResult, 30000, mark2);
	await closeAndWait(port, ctx);
	const reqs = requestsSince(start).filter((r) => r.path === "/v1/messages");
	return {
		result: result?.message,
		framesAfterInterrupt,
		abortedAssistant: pump.seen.find((t) => t.message.type === "assistant" && t.message.aborted)?.message,
		next: next?.message,
		nextRequestMessages: reqs[1] ? bodyOf(reqs[1]).messages : undefined,
	};
};

// --- 6. PostToolBatch {continue:false} ------------------------------------------------------------
experiments.post_tool_batch_stop = async () => {
	const ctx = newCtx("post_tool_batch_stop");
	const log: Array<Record<string, unknown>> = [];
	const hookInputs: unknown[] = [];
	const start = mock.requests.length;
	mock.enqueue(
		{ content: [{ type: "tool_use", id: "toolu_ptb_1", name: "ipython", input: { code: "x" } }] },
		textReply("model continued after tool (should not happen if stop works)"),
		textReply("fresh prompt answered"),
	);
	const tools = toolServer({}, log);
	const { port, pump } = conversation(ctx, {
		tools,
		hooks: {
			PostToolBatch: [
				{
					hooks: [
						async (input) => {
							hookInputs.push(input);
							return { continue: false, stopReason: "relay-steer" };
						},
					],
				},
			],
		},
	});
	port.send(user("Run x."));
	const result = await pump.waitFor(isResult, 30000);
	await sleep(1500);
	const requestsAfterStop = requestsSince(start).filter((r) => r.path === "/v1/messages").length;
	const mark = pump.seen.length;
	port.send(user("STEER fresh prompt"));
	const next = await pump.waitFor(isResult, 30000, mark);
	await closeAndWait(port, ctx);
	const reqs = requestsSince(start).filter((r) => r.path === "/v1/messages");
	return {
		hookFired: hookInputs.length,
		hookInput: hookInputs[0],
		result: result?.message,
		requestsAfterStop,
		next: next?.message,
		nextRequestTail: reqs[requestsAfterStop] ? bodyOf(reqs[requestsAfterStop]).messages?.slice(-2) : undefined,
		frames: pump.seen.map((t) => summarize(t.message)),
	};
};

// --- 7. Thinking, effort, setModel, applyFlagSettings ---------------------------------------------
experiments.thinking_effort = async () => {
	const ctx = newCtx("thinking_effort");
	const start = mock.requests.length;
	mock.enqueue(
		{
			content: [
				{ type: "thinking", thinking: "Considering the question carefully.", signature: "EqQBCkYIBxgCKkA_sig_" },
				{ type: "text", text: "Answer." },
			],
			chunkSize: 10,
		},
		textReply("after setModel"),
		textReply("after effort"),
	);
	const { port, pump } = conversation(ctx, { thinking: { type: "adaptive", display: "summarized" }, effort: "high" });
	port.send(user("Think."));
	await pump.waitFor(isResult, 30000);
	let mark = pump.seen.length;
	let setModelError: string | undefined;
	try {
		await port.setModel("claude-opus-5-5");
	} catch (e) {
		setModelError = String(e);
	}
	port.send(user("Next."));
	await pump.waitFor(isResult, 30000, mark);
	mark = pump.seen.length;
	let effortError: string | undefined;
	try {
		await port.applyFlagSettings({ effortLevel: "low" });
	} catch (e) {
		effortError = String(e);
	}
	port.send(user("Low effort now."));
	await pump.waitFor(isResult, 30000, mark);
	await closeAndWait(port, ctx);

	const ctx2 = newCtx("thinking_disabled");
	const start2 = mock.requests.length;
	mock.enqueue(textReply("no thinking"));
	const c2 = conversation(ctx2, { thinking: { type: "disabled" } });
	c2.port.send(user("Hi."));
	await c2.pump.waitFor(isResult, 30000);
	await closeAndWait(c2.port, ctx2);

	const reqs = requestsSince(start)
		.filter((r) => r.path === "/v1/messages")
		.slice(0, 3);
	return {
		requests: reqs.map((r) => ({
			model: bodyOf(r).model,
			thinking: bodyOf(r).thinking,
			output_config: bodyOf(r).output_config,
		})),
		setModelError,
		effortError,
		thinkingAssistantFrame: pump.seen.find(
			(t) =>
				t.message.type === "assistant" && (t.message.message.content[0] as { type: string }).type === "thinking",
		)?.message,
		thinkingStreamDeltas: pump.seen
			.filter(
				(t) =>
					t.message.type === "stream_event" &&
					(t.message.event as { type: string }).type === "content_block_delta",
			)
			.map((t) => (t.message as { event: { delta: unknown } }).event.delta)
			.slice(0, 6),
		secondTurnSentThinkingBack: JSON.stringify(bodyOf(reqs[1] ?? {}).messages ?? []).includes("EqQBCkYIBxgCKkA_sig_"),
		disabledRequest: requestsSince(start2)
			.filter((r) => r.path === "/v1/messages")
			.map((r) => ({ thinking: bodyOf(r).thinking, output_config: bodyOf(r).output_config })),
	};
};

// --- 8. Resume, resumeSessionAt, resumeDropsTurn, dangling tool_use --------------------------------
experiments.resume = async () => {
	const ctx = newCtx("resume");
	const sessionId = randomUUID();
	const start = mock.requests.length;
	mock.enqueue(textReply("first answer"), textReply("second answer"));
	const a = conversation(ctx, { sessionId, persistSession: true });
	const u1 = randomUUID();
	a.port.send(user("FIRST question", { uuid: u1 }));
	await a.pump.waitFor(isResult, 30000);
	const assistant1 = a.pump.seen.find((t) => t.message.type === "assistant")?.message as { uuid: string } | undefined;
	const mark = a.pump.seen.length;
	const u2 = randomUUID();
	a.port.send(user("SECOND question", { uuid: u2 }));
	await a.pump.waitFor(isResult, 30000, mark);
	await closeAndWait(a.port, ctx);
	const transcripts = listTree(ctx.config).filter((f) => f.includes("projects/"));

	// resumeSessionAt the first assistant message, declaring the second turn as the one dropped.
	mock.enqueue(textReply("rewound answer"));
	const startC = mock.requests.length;
	const c = conversation(ctx, {
		resume: sessionId,
		resumeSessionAt: assistant1?.uuid,
		resumeDropsTurn: u2,
		persistSession: true,
	});
	c.port.send(user("REWOUND question"));
	const cResult = await c.pump.waitFor(isResult, 30000);
	await closeAndWait(c.port, ctx);
	const cRequest = requestsSince(startC).find((r) => r.path === "/v1/messages");

	// Plain resume after the rewind: which branch comes back?
	mock.enqueue(textReply("third answer"));
	const startB = mock.requests.length;
	const b = conversation(ctx, { resume: sessionId, persistSession: true });
	b.port.send(user("THIRD question"));
	const bResult = await b.pump.waitFor(isResult, 30000);
	await closeAndWait(b.port, ctx);
	const bRequest = requestsSince(startB).find((r) => r.path === "/v1/messages");

	// resumeDropsTurn that does not cover everything past the fork point is refused.
	mock.enqueue(textReply("should not be requested"));
	const startF = mock.requests.length;
	const f = conversation(ctx, {
		resume: sessionId,
		resumeSessionAt: assistant1?.uuid,
		resumeDropsTurn: u2,
		persistSession: true,
	});
	f.port.send(user("REFUSED question"));
	const fResult = await f.pump.waitFor(isResult, 30000);
	await closeAndWait(f.port, ctx);
	const fRequests = requestsSince(startF).filter((r) => r.path === "/v1/messages").length;

	// Dangling tool_use: close while a handler is parked, then resume.
	const ctxD = newCtx("resume_dangling");
	const sessionD = randomUUID();
	const called: Deferred<void> = deferred();
	mock.enqueue({ content: [{ type: "tool_use", id: "toolu_dangle_1", name: "ipython", input: { code: "hang()" } }] });
	const d = conversation(ctxD, {
		sessionId: sessionD,
		persistSession: true,
		tools: toolServer(
			{
				ipython: async () => {
					called.resolve();
					await new Promise(() => {});
					return { content: [] };
				},
			},
			[],
		),
	});
	d.port.send(user("Start hanging cell."));
	await called.promise;
	await sleep(500);
	const dExits = await closeAndWait(d.port, ctxD);
	mock.enqueue(textReply("resumed after crash"));
	const startE = mock.requests.length;
	const e = conversation(ctxD, { resume: sessionD, persistSession: true, tools: toolServer({}, []) });
	e.port.send(user("Resume after crash."));
	const eResult = await e.pump.waitFor(isResult, 30000);
	await closeAndWait(e.port, ctxD);
	const eRequest = requestsSince(startE).find((r) => r.path === "/v1/messages");
	return {
		sessionId,
		transcripts,
		initSessionIds: [a, c, b].map(
			(x) => (x.pump.seen.find((t) => t.message.type === "system")?.message as { session_id?: string })?.session_id,
		),
		plainResume: { result: bResult?.message, requestMessages: bRequest ? bodyOf(bRequest).messages : undefined },
		refusedDropsTurn: { result: fResult?.message, requests: fRequests },
		assistantFrameUuidIsTranscriptUuid: transcriptUuids(ctx).includes(assistant1?.uuid ?? "-"),
		clientUserUuidIsTranscriptUuid: transcriptUuids(ctx).includes(u2),
		resumeAt: {
			resumeSessionAt: assistant1?.uuid,
			result: cResult?.message,
			requestMessages: cRequest ? bodyOf(cRequest).messages : undefined,
			frames: c.pump.seen.map((t) => summarize(t.message)),
		},
		dangling: {
			exits: dExits,
			result: eResult?.message,
			requestMessages: eRequest ? bodyOf(eRequest).messages : undefined,
			frames: e.pump.seen.map((t) => summarize(t.message)),
		},
		requestCount: requestsSince(start).length,
	};
};

function transcriptUuids(ctx: Ctx): string[] {
	const out: string[] = [];
	for (const file of listTree(ctx.config).filter((f) => f.includes("projects/") && f.includes(".jsonl"))) {
		const path = join(ctx.config, file.replace(/ \(\d+ B\)$/, ""));
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const entry = JSON.parse(line) as { uuid?: string };
			if (entry.uuid) out.push(entry.uuid);
		}
	}
	return out;
}

// --- 9. Error frames -----------------------------------------------------------------------------
experiments.errors = async () => {
	const cases: Record<string, MockResponse> = {
		prompt_too_long: {
			error: {
				status: 400,
				type: "invalid_request_error",
				message: "prompt is too long: 1000500 tokens > 1000000 maximum",
			},
		},
		invalid_request_generic: {
			error: { status: 400, type: "invalid_request_error", message: "spike: some third-party request rejection" },
		},
		unauthorized: { error: { status: 401, type: "authentication_error", message: "invalid x-api-key" } },
		rate_limited: {
			error: { status: 429, type: "rate_limit_error", message: "rate limited", headers: { "retry-after": "1" } },
		},
		overloaded: { error: { status: 529, type: "overloaded_error", message: "Overloaded" } },
		model_not_found: { error: { status: 404, type: "not_found_error", message: "model: claude-nope" } },
	};
	const out: Record<string, unknown> = {};
	for (const [name, response] of Object.entries(cases)) {
		const ctx = newCtx(`error_${name}`);
		mock.enqueue(response, textReply("recovered"));
		const { port, pump } = conversation(ctx);
		port.send(user("Trigger."));
		const result = await pump.waitFor(isResult, 45000);
		const mark = pump.seen.length;
		port.send(user("Again."));
		const second = await pump.waitFor(isResult, 30000, mark);
		await closeAndWait(port, ctx);
		out[name] = {
			frames: pump.seen.map((t) => summarize(t.message)),
			assistantError: pump.seen.find((t) => t.message.type === "assistant")?.message,
			apiRetry: pump.seen.filter((t) => t.message.type === "system" && t.message.subtype === "api_retry").length,
			result: result?.message,
			conversationUsableAfter: (second?.message as { is_error?: boolean } | undefined)?.is_error === false,
		};
	}
	return out;
};

// --- 10. The model calls a tool Relay does not host ----------------------------------------------
experiments.unknown_tool = async () => {
	const ctx = newCtx("unknown_tool");
	const start = mock.requests.length;
	mock.enqueue(
		{ content: [{ type: "tool_use", id: "toolu_unknown_1", name: "Bash", input: { command: "ls" } }] },
		textReply("ok, no Bash"),
	);
	const { port, pump } = conversation(ctx, { tools: toolServer({}, []) });
	port.send(user("Use Bash."));
	const result = await pump.waitFor(isResult, 30000);
	await closeAndWait(port, ctx);
	const reqs = requestsSince(start).filter((r) => r.path === "/v1/messages");
	return {
		requestCount: reqs.length,
		toolResultSent: reqs[1] ? bodyOf(reqs[1]).messages?.slice(-1) : undefined,
		result: result?.message,
		frames: pump.seen.map((t) => summarize(t.message)),
		userFrames: pump.seen.filter((t) => t.message.type === "user").map((t) => t.message),
	};
};

// --- 11. Long park ------------------------------------------------------------------------------
experiments.long_park = async () => {
	const ctx = newCtx("long_park");
	const release: Deferred<void> = deferred();
	const called: Deferred<number> = deferred();
	mock.enqueue(
		{ content: [{ type: "tool_use", id: "toolu_long_1", name: "ipython", input: { code: "wait()" } }] },
		textReply("after long park"),
	);
	const { port, pump, stderr } = conversation(ctx, {
		tools: {
			...toolServer(
				{
					ipython: async () => {
						called.resolve(Date.now());
						await release.promise;
						return { content: [{ type: "text", text: "finished" }] };
					},
				},
				[],
			),
		},
	});
	port.send(user("Wait a long time."));
	const calledAt = await called.promise;
	const rssSamples: Array<number | undefined> = [];
	while (Date.now() - calledAt < PARK_MS) {
		await sleep(Math.min(30000, PARK_MS));
		const pid = ctx.recorder.children[0]?.pid;
		rssSamples.push(pid ? await rssKiB(pid) : undefined);
	}
	const stillAlive = ctx.recorder.children[0]?.exitCode === null;
	const framesDuringPark = pump.seen.filter((t) => t.at > calledAt).map((t) => summarize(t.message));
	release.resolve();
	const result = await pump.waitFor(isResult, 30000);
	await closeAndWait(port, ctx);
	return {
		parkMs: PARK_MS,
		stillAlive,
		framesDuringPark,
		result: result?.message,
		rssSamplesKiB: rssSamples,
		stderrTail: stderr.join("").slice(-1500),
	};
};

// --- 12. auth status when logged out --------------------------------------------------------------
experiments.auth_status_logged_out = async () => {
	const ctx = newCtx("auth_status");
	const binary = join(
		SDK_DIR,
		`node_modules/@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`,
	);
	const run = (args: string[]) =>
		new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
			const command = SANDBOX ? "/usr/bin/sandbox-exec" : binary;
			const fullArgs = SANDBOX ? ["-p", LOOPBACK_ONLY_PROFILE, binary, ...args] : args;
			const child = spawn(command, fullArgs, {
				env: { PATH: "/usr/bin:/bin", HOME: ctx.home, TMPDIR: ensureDir(join(ctx.dir, "tmp")) },
				cwd: ctx.cwd,
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (c: Buffer) => {
				stdout += c.toString();
			});
			child.stderr.on("data", (c: Buffer) => {
				stderr += c.toString();
			});
			child.on("close", (code) => done({ code, stdout, stderr: stderr.slice(-1000) }));
		});
	const json = await run(["auth", "status", "--json"]);
	const text = await run(["auth", "status"]);
	return { json, text, filesAfter: listTree(ctx.dir).filter((f) => !f.startsWith("tmp/")) };
};

// --- 13. Fake child process (layer b) through the real SDK ------------------------------------------
experiments.fake_cli_replay = async () => {
	const frames = loadFixture(join(FIXTURES, "tool-roundtrip.jsonl"));
	const fake = createFakeClaudeSpawn(frames);
	const log: Array<Record<string, unknown>> = [];
	const port = runtime.startConversation({
		model: MODEL,
		systemPrompt: "fake",
		cwd: OUT,
		env: { CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1" },
		tools: toolServer({}, log),
		spawnClaudeCodeProcess: fake.spawn,
	});
	const pump = new Pump(port.messages);
	port.send(user("Compute 1 + 1."));
	const first = await pump.waitFor(isResult, 20000);
	const mark = pump.seen.length;
	port.send(user("And again?"));
	const second = await pump.waitFor(isResult, 20000, mark);
	port.close();
	await sleep(500);
	return {
		results: [first?.message, second?.message].map((m) => (m ? summarize(m) : undefined)),
		handlerCalls: log.map((e) => ({ tool: e.tool, toolUseId: e.toolUseId, args: e.args })),
		frames: pump.seen.map((t) => summarize(t.message)),
		pumpError: pump.error,
		fakeErrors: fake.errors,
	};
};

// ---------------------------------------------------------------------------------------------
ensureDir(OUT);
const order = Object.keys(experiments).filter((name) => (ONLY ? ONLY.includes(name) : name !== "long_park"));
for (const name of order) {
	const t0 = Date.now();
	process.stdout.write(`${name} ... `);
	try {
		results[name] = await Promise.race([
			experiments[name](),
			sleep(Math.max(240000, PARK_MS + 120000)).then(() => ({ timeout: true })),
		]);
		console.log(`done in ${Date.now() - t0} ms`);
	} catch (error) {
		results[name] = { crashed: error instanceof Error ? `${error.message}\n${error.stack}` : String(error) };
		console.log(`CRASHED: ${String(error)}`);
	}
	writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 1));
}
results.allRequests = mock.requests.map((r) => ({ method: r.method, url: r.url, ua: r.headers["user-agent"] }));
results.unknownRequests = mock.unknownRequests().map((r) => `${r.method} ${r.url}`);
results.allEgressAttempts = proxy.attempts;
results.youAreClaudeCodeInAnyRequest = mock.requests.some(mentionsClaudeCode);
results.ccSocksDir = existsSync("/tmp/cc-socks") ? readdirSync("/tmp/cc-socks").length : "absent";
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 1));
await mock.close();
await proxy.close();
console.log(`results: ${join(OUT, "results.json")}`);
process.exit(0);
