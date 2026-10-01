/**
 * Lineage against the REAL Claude Code binary (the pinned SDK's) and its real persisted transcripts, driven through the
 * real SDK against the loopback mock Messages API. Skipped unless CLAUDE_PLAN_SDK_DIR points at a directory with
 * node_modules/@anthropic-ai/claude-agent-sdk (see docs/claude-plan-spike.md for the install line).
 *
 * No paid calls and no subscription: ANTHROPIC_BASE_URL is the mock with a fake key, HOME and CLAUDE_CONFIG_DIR are
 * scratch dirs, proxies point at a loopback proxy that refuses everything, and on macOS the binary runs under
 * sandbox-exec with all non-loopback egress denied (S5's approach).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AssistantMessage,
	type Context,
	type Message,
	type Model,
	type ToolResultMessage,
	Type,
	type UserMessage,
} from "@relay/ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteClaudePlanTranscripts } from "../../src/core/claude-plan/cleanup.js";
import { type ClaudePlanLiveDeps, streamClaudePlanLive } from "../../src/core/claude-plan/conversation.js";
import type { ClaudePlanConversationEvent } from "../../src/core/claude-plan/conversation-events.js";
import { buildClaudePlanEnv } from "../../src/core/claude-plan/env.js";
import { readClaudePlanState } from "../../src/core/claude-plan/lineage.js";
import { type ClaudeAgentSdkModule, createClaudeRuntime } from "../../src/core/claude-plan/port.js";
import { spawnClaudeProcessGroup } from "../../src/core/claude-plan/process-tree.js";
import { ClaudePlanConversationRegistry } from "../../src/core/claude-plan/registry.js";
import { claudeTranscriptHasEntry, findClaudeTranscript } from "../../src/core/claude-plan/transcripts.js";
import {
	type CapturedRequest,
	type MockMessagesServer,
	startMockMessagesServer,
} from "./fakes/mock-messages-server.js";
import { LOOPBACK_ONLY_PROFILE, startRefusingProxy } from "./spike/spike-lib.js";

const require = createRequire(import.meta.url);
const SDK_DIR = process.env.CLAUDE_PLAN_SDK_DIR;
const SANDBOX = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const SYSTEM = "You are Relay's agent (resume e2e). Run Python with the ipython tool.";

const MODEL: Model<any> = {
	id: "claude-sonnet-5-5",
	name: "Claude Sonnet 5.5 (Claude plan)",
	api: "claude-agent-sdk",
	provider: "claude-plan",
	baseUrl: "",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 1_000_000,
	maxTokens: 64_000,
};

const IPYTHON = {
	name: "ipython",
	description: "Run a Python cell in Relay's kernel.",
	parameters: Type.Object({ code: Type.String() }, { additionalProperties: false }),
};

const user = (content: string): UserMessage => ({ role: "user", content, timestamp: Date.now() });
const toolResult = (id: string, text: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "ipython",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: Date.now(),
});

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return condition();
}

/** The request's messages as "role: summary" lines. */
function shape(request: CapturedRequest | undefined): string[] {
	const body = (request?.body ?? {}) as { messages?: Array<{ role: string; content: unknown }> };
	return (body.messages ?? []).map((message) => {
		const content = message.content;
		if (typeof content === "string") return `${message.role}: ${content}`;
		return `${message.role}: ${(content as Array<Record<string, unknown>>)
			.map((block) =>
				block.type === "text"
					? `text(${String(block.text).split("\n")[0].slice(0, 60)})`
					: block.type === "tool_use"
						? `tool_use(${block.id})`
						: block.type === "tool_result"
							? `tool_result(${block.tool_use_id}:${JSON.stringify(block.content)})`
							: String(block.type),
			)
			.join(" + ")}`;
	});
}

describe.skipIf(!SDK_DIR)("claude-plan lineage with the real Claude Code binary (mock Messages API)", () => {
	let mock: MockMessagesServer;
	let proxy: Awaited<ReturnType<typeof startRefusingProxy>>;
	let scratch: string;
	let config: string;
	let lockDir: string;
	let sdk: ClaudeAgentSdkModule;
	const stderr: string[] = [];

	beforeAll(async () => {
		mock = await startMockMessagesServer();
		proxy = await startRefusingProxy();
		scratch = mkdtempSync(join(tmpdir(), "cp-resume-"));
		sdk = (await import(
			pathToFileURL(join(SDK_DIR!, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")).href
		)) as ClaudeAgentSdkModule;
	}, 60_000);

	afterAll(async () => {
		await mock?.close();
		await proxy?.close();
		if (scratch) rmSync(scratch, { recursive: true, force: true });
	});

	/** A fresh Relay process: its own registry, the same scratch Claude config dir and workspace. */
	function relayProcess(name: string) {
		const home = join(scratch, "home");
		config = join(home, ".claude");
		const tmp = join(scratch, "tmp");
		const workspace = join(scratch, "agent", "claude-plan", "workspace");
		lockDir = join(scratch, "agent", "claude-plan", "locks");
		for (const dir of [home, config, tmp, workspace]) mkdirSync(dir, { recursive: true });
		const childEnv = buildClaudePlanEnv({
			relayVersion: "0.0.0-e2e",
			parentEnv: {
				PATH: "/usr/bin:/bin",
				HOME: home,
				CLAUDE_CONFIG_DIR: config,
				TMPDIR: tmp,
				HTTPS_PROXY: proxy.url,
				HTTP_PROXY: proxy.url,
				NO_PROXY: "127.0.0.1,localhost",
			},
			maxOutputTokens: MODEL.maxTokens,
			testAnthropicBaseUrl: mock.url,
			testAnthropicApiKey: "fake-key",
		});
		childEnv.CLAUDE_CODE_MAX_RETRIES = "0";
		const runtime = createClaudeRuntime(sdk);
		const registry = new ClaudePlanConversationRegistry();
		const events: ClaudePlanConversationEvent[] = [];
		const deps: ClaudePlanLiveDeps = {
			loadRuntime: async () => ({ runtime, sdkVersion: "0.3.286" }),
			workspaceDir: () => workspace,
			buildEnv: () => childEnv,
			registry,
			onConversationEvent: (event) => events.push(event),
			stderr: (data) => stderr.push(data),
			spawnClaudeCodeProcess: (options) =>
				spawnClaudeProcessGroup(
					SANDBOX
						? {
								...options,
								command: "/usr/bin/sandbox-exec",
								args: ["-p", LOOPBACK_ONLY_PROFILE, options.command, ...options.args],
							}
						: options,
					(data) => stderr.push(data),
				),
		};
		const turn = async (context: Context): Promise<AssistantMessage> => {
			const stream = streamClaudePlanLive(MODEL, context, { sessionId: `relay-${name}` }, deps);
			for await (const _event of stream) {
				// drain
			}
			return stream.result();
		};
		return { registry, events, turn, sessionId: `relay-${name}` };
	}

	const context = (...messages: Message[]): Context => ({ systemPrompt: SYSTEM, tools: [IPYTHON], messages });

	it("resumes at the leaf after kill -9 with no duplicate tool_use, and losslessly after a crash with a tool open", async () => {
		const relay = relayProcess("kill");
		mock.enqueue(
			{ content: [{ type: "tool_use", id: "toolu_k1", name: "ipython", input: { code: "6*7" } }] },
			{ content: [{ type: "text", text: "It is 42." }] },
		);
		const ctx = context(user("Compute 6*7 with ipython."));
		const first = await relay.turn(ctx);
		expect(first.stopReason).toBe("toolUse");
		const state = readClaudePlanState(first)!;
		expect(state).toMatchObject({ kind: "claude-plan", cliVersion: "2.1.286" });
		ctx.messages.push(first, toolResult("toolu_k1", "42"));
		const second = await relay.turn(ctx);
		expect(second.content).toEqual([{ type: "text", text: "It is 42." }]);
		expect(findClaudeTranscript(config, state.sdkSessionId)).toBeDefined();

		// kill -9 the CLI while idle; the conversation notices and closes.
		const conversation = relay.registry.get(relay.sessionId)!;
		process.kill(conversation.pid!, "SIGKILL");
		expect(await waitFor(() => conversation.state === "closed", 10_000)).toBe(true);

		mock.enqueue({ content: [{ type: "tool_use", id: "toolu_k2", name: "ipython", input: { code: "hang()" } }] });
		ctx.messages.push(second, user("Now run hang()."));
		const before = mock.messageRequests().length;
		const third = await relay.turn(ctx);
		expect(third.stopReason).toBe("toolUse");
		const resumedRequest = mock.messageRequests()[before];
		const lines = shape(resumedRequest);
		expect(lines.filter((line) => line.includes("tool_use(toolu_k1)"))).toHaveLength(1);
		expect(lines.filter((line) => line.includes("tool_result(toolu_k1"))).toHaveLength(1);
		expect(lines.at(-1)).toContain("Now run hang().");
		expect(relay.events.map((event) => event.action)).toEqual(["start", "resume"]);
		expect(relay.events[1]).toMatchObject({ reason: "extend", resumeAt: readClaudePlanState(second)?.leafUuid });

		// A crash while the hang() call is parked: Relay runs it, then resumes at the tool_use with its result.
		const parked = relay.registry.get(relay.sessionId)!;
		expect(parked.state).toBe("parked");
		// Relay is running the tool (seconds to hours); the CLI has written the tool_use entry by the time it dies.
		const parkedLeaf = readClaudePlanState(third)!.leafUuid;
		expect(await waitFor(() => claudeTranscriptHasEntry(config, state.sdkSessionId, parkedLeaf), 10_000)).toBe(true);
		process.kill(parked.pid!, "SIGKILL");
		expect(await waitFor(() => parked.state === "closed", 10_000)).toBe(true);
		mock.enqueue({ content: [{ type: "text", text: "hang() finished." }] });
		ctx.messages.push(third, toolResult("toolu_k2", "REAL RESULT"));
		const beforeCrash = mock.messageRequests().length;
		const fourth = await relay.turn(ctx);
		expect(fourth.content).toEqual([{ type: "text", text: "hang() finished." }]);
		const afterCrash = shape(mock.messageRequests()[beforeCrash]);
		expect(afterCrash.at(-1)).toContain('tool_result(toolu_k2:[{"type":"text","text":"REAL RESULT"}])');
		expect(JSON.stringify(mock.messageRequests()[beforeCrash].body)).not.toContain("interrupted before a result");
		expect(afterCrash.filter((line) => line.includes("tool_use(toolu_k2)"))).toHaveLength(1);
		await relay.registry.closeAll();
	}, 120_000);

	it("rewinds a cancelled turn with resumeDropsTurn, and restarts with a changed system prompt", async () => {
		const relay = relayProcess("rewind");
		mock.enqueue(
			{ content: [{ type: "text", text: "first answer" }] },
			{ content: [{ type: "text", text: "cancelled answer" }] },
			{ content: [{ type: "text", text: "rewound answer" }] },
			{ content: [{ type: "text", text: "restarted answer" }] },
		);
		const ctx = context(user("FIRST question"));
		const first = await relay.turn(ctx);
		await relay.turn(context(...ctx.messages, first, user("CANCELLED question")));
		// Relay removed the cancelled turn; a new prompt follows the first answer.
		ctx.messages.push(first, user("REWOUND question"));
		const before = mock.messageRequests().length;
		const rewound = await relay.turn(ctx);
		expect(rewound.content).toEqual([{ type: "text", text: "rewound answer" }]);
		const rewindRequest = shape(mock.messageRequests()[before]);
		expect(rewindRequest.join("\n")).not.toContain("CANCELLED");
		expect(rewindRequest.filter((line) => line.startsWith("user:") && line.includes("question"))).toEqual([
			"user: text(FIRST question)",
			"user: text(REWOUND question)",
		]);
		expect(relay.events.at(-1)).toMatchObject({ action: "resume", reason: "rewind" });
		expect(relay.events.at(-1)?.dropsTurn).toBeDefined();

		const restartedPrompt = `${SYSTEM}\nCurrent date: 2026-10-02`;
		ctx.messages.push(rewound, user("RESTART question"));
		const beforeRestart = mock.messageRequests().length;
		const restarted = await relay.turn({ ...ctx, systemPrompt: restartedPrompt });
		expect(restarted.content).toEqual([{ type: "text", text: "restarted answer" }]);
		const restartRequest = mock.messageRequests()[beforeRestart];
		const system = (restartRequest.body as { system?: Array<{ text: string }> }).system?.map((block) => block.text);
		expect(system).toContain(restartedPrompt);
		expect(shape(restartRequest).join("\n")).toContain("rewound answer");
		expect(relay.events.at(-1)).toMatchObject({ action: "resume", reason: "restart: system-prompt" });
		expect(readClaudePlanState(restarted)?.sdkSessionId).toBe(readClaudePlanState(first)?.sdkSessionId);
		await relay.registry.closeAll();
	}, 120_000);

	it("reseeds when the transcript is gone, and a second Relay process on a transcript is refused by the lock", async () => {
		const relay = relayProcess("reseed");
		mock.enqueue({ content: [{ type: "text", text: "one" }] }, { content: [{ type: "text", text: "reseeded" }] });
		const ctx = context(user("FIRST"));
		const first = await relay.turn(ctx);
		const state = readClaudePlanState(first)!;
		await relay.registry.closeAll();
		rmSync(findClaudeTranscript(config, state.sdkSessionId)!);

		ctx.messages.push(first, user("SECOND"));
		const before = mock.messageRequests().length;
		const reseeded = await relay.turn(ctx);
		expect(reseeded.content).toEqual([{ type: "text", text: "reseeded" }]);
		const lines = shape(mock.messageRequests()[before]);
		expect(lines[0]).toContain("Relay restarted this conversation (missing transcript).");
		expect(relay.events.at(-1)).toMatchObject({ action: "reseed" });
		const newState = readClaudePlanState(reseeded)!;
		expect(newState.sdkSessionId).not.toBe(state.sdkSessionId);
		await relay.registry.closeAll();

		// Another Relay process holds the new transcript's lock: this one is refused, with no CLI started.
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`require(${JSON.stringify(require.resolve("proper-lockfile"))}).lock(${JSON.stringify(join(lockDir, newState.sdkSessionId))}, {lockfilePath: ${JSON.stringify(join(lockDir, `${newState.sdkSessionId}.lock`))}, realpath: false, stale: 10000, update: 5000}).then(() => { console.log("locked"); setInterval(() => {}, 1000); });`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		await new Promise<void>((resolve) => holder.stdout!.once("data", () => resolve()));
		try {
			const second = relayProcess("reseed");
			ctx.messages.push(reseeded, user("THIRD"));
			const requests = mock.messageRequests().length;
			const refused = await second.turn(ctx);
			expect(refused.stopReason).toBe("error");
			expect(refused.errorMessage).toContain("open in another Relay process");
			expect(mock.messageRequests().length).toBe(requests);
		} finally {
			holder.kill("SIGKILL");
		}

		// Deleting the Relay session deletes its transcripts through the SDK's deleteSession (scratch config dir).
		const previousConfig = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = config;
		try {
			expect(findClaudeTranscript(config, newState.sdkSessionId)).toBeDefined();
			const deleted = await deleteClaudePlanTranscripts([newState.sdkSessionId], {
				agentDir: join(scratch, "agent"),
				loadDeleteSession: async () => sdk.deleteSession,
			});
			expect(deleted).toEqual([newState.sdkSessionId]);
			expect(findClaudeTranscript(config, newState.sdkSessionId)).toBeUndefined();
		} finally {
			if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = previousConfig;
		}
		expect(proxy.attempts).toEqual([]);
		expect(mock.unknownRequests()).toEqual([]);
	}, 120_000);
});
