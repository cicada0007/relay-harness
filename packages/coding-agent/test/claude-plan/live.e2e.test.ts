/**
 * The live path against the REAL Claude Code binary (the pinned SDK's), driven through the real SDK, against the
 * loopback mock Messages API. Skipped unless CLAUDE_PLAN_SDK_DIR points at a directory with
 * node_modules/@anthropic-ai/claude-agent-sdk (see docs/claude-plan-spike.md for the install line).
 *
 * No paid calls and no subscription: ANTHROPIC_BASE_URL is the mock with a fake key, HOME and CLAUDE_CONFIG_DIR are
 * scratch dirs, proxies point at a loopback proxy that refuses everything, and on macOS the binary runs under
 * sandbox-exec with all non-loopback egress denied (S5's approach).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AssistantMessage, type Context, type Model, type ToolResultMessage, Type } from "@relay/ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ClaudePlanLiveDeps, streamClaudePlanLive } from "../../src/core/claude-plan/conversation.js";
import { buildClaudePlanEnv } from "../../src/core/claude-plan/env.js";
import { type ClaudeAgentSdkModule, createClaudeRuntime } from "../../src/core/claude-plan/port.js";
import { spawnClaudeProcessGroup } from "../../src/core/claude-plan/process-tree.js";
import { ClaudePlanConversationRegistry } from "../../src/core/claude-plan/registry.js";
import { type MockMessagesServer, startMockMessagesServer } from "./fakes/mock-messages-server.js";
import { LOOPBACK_ONLY_PROFILE, startRefusingProxy } from "./spike/spike-lib.js";

const SDK_DIR = process.env.CLAUDE_PLAN_SDK_DIR;
const SANDBOX = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const SESSION = "relay-e2e-session";
const RELAY_VERSION = "0.0.0-e2e";
const SYSTEM = "You are Relay's agent (e2e). Run Python with the ipython tool.";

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

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function groupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return condition();
}

describe.skipIf(!SDK_DIR)("claude-plan live path with the real Claude Code binary (mock Messages API)", () => {
	let mock: MockMessagesServer;
	let proxy: Awaited<ReturnType<typeof startRefusingProxy>>;
	let scratch: string;
	let deps: ClaudePlanLiveDeps;
	let registry: ClaudePlanConversationRegistry;
	const stderr: string[] = [];

	beforeAll(async () => {
		mock = await startMockMessagesServer();
		proxy = await startRefusingProxy();
		scratch = mkdtempSync(join(tmpdir(), "cp-e2e-"));
		const home = join(scratch, "home");
		const config = join(home, ".claude");
		const tmp = join(scratch, "tmp");
		for (const dir of [home, config, tmp]) mkdirSync(dir, { recursive: true });
		const sdk = (await import(
			pathToFileURL(join(SDK_DIR!, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")).href
		)) as ClaudeAgentSdkModule;
		registry = new ClaudePlanConversationRegistry();
		const childEnv = buildClaudePlanEnv({
			relayVersion: RELAY_VERSION,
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
		const workspace = join(scratch, "workspace");
		mkdirSync(workspace, { recursive: true });
		const runtime = createClaudeRuntime(sdk);
		deps = {
			loadRuntime: async () => ({ runtime }),
			workspaceDir: () => workspace,
			buildEnv: () => childEnv,
			registry,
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
	}, 60_000);

	afterAll(async () => {
		await registry?.closeAll();
		await mock?.close();
		await proxy?.close();
		if (scratch) rmSync(scratch, { recursive: true, force: true });
	});

	it("runs one ipython round trip, then interrupt + drain + close leave no process behind", async () => {
		mock.enqueue(
			{
				content: [
					{ type: "text", text: "Computing." },
					{ type: "tool_use", id: "toolu_e2e_1", name: "ipython", input: { code: "1 + 1" } },
				],
			},
			{ content: [{ type: "text", text: "It is 2." }] },
		);
		const context: Context = {
			systemPrompt: SYSTEM,
			tools: [IPYTHON],
			messages: [{ role: "user", content: "What is 1 + 1? Use ipython.", timestamp: Date.now() }],
		};
		const turn = async (signal?: AbortSignal, onTextDelta?: () => void): Promise<AssistantMessage> => {
			const stream = streamClaudePlanLive(MODEL, context, { sessionId: SESSION, signal }, deps);
			for await (const event of stream) if (event.type === "text_delta") onTextDelta?.();
			return stream.result();
		};

		const first = await turn();
		expect(first.errorMessage).toBeUndefined();
		expect(first.stopReason).toBe("toolUse");
		expect(first.content.find((block) => block.type === "toolCall")).toMatchObject({
			id: "toolu_e2e_1",
			name: "ipython",
			arguments: { code: "1 + 1" },
		});
		const conversation = registry.get(SESSION)!;
		expect(conversation.state).toBe("parked");
		const pid = conversation.pid!;
		expect(pid).toBeGreaterThan(0);

		// Relay's loop runs the tool itself and hands the result back on the next turn.
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "toolu_e2e_1",
			toolName: "ipython",
			content: [{ type: "text", text: "2" }],
			isError: false,
			timestamp: Date.now(),
		};
		context.messages.push(first, result);
		const second = await turn();
		expect(second.errorMessage).toBeUndefined();
		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([{ type: "text", text: "It is 2." }]);

		const requests = mock.messageRequests();
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			const body = request.body as { tools?: Array<{ name: string }>; system?: Array<{ text: string }> };
			expect(body.tools?.map((tool) => tool.name)).toEqual(["ipython"]);
			expect(request.headers["user-agent"]).toContain(`client-app/relay/${RELAY_VERSION}`);
			expect(body.system?.map((block) => block.text)).toContain(SYSTEM);
			expect(JSON.stringify(body)).not.toContain("You are Claude Code");
		}
		const secondBody = JSON.stringify(requests[1].body);
		expect(secondBody).toContain('"tool_use_id":"toolu_e2e_1"');
		expect(proxy.attempts).toEqual([]);
		expect(mock.unknownRequests()).toEqual([]);

		// A third turn that Relay aborts mid-stream: interrupt, drain to the result, and the conversation survives.
		let release!: () => void;
		mock.enqueue({
			reply: { content: [{ type: "text", text: "A long answer that never finishes" }], chunkSize: 6 },
			holdBeforeStop: new Promise<void>((resolve) => {
				release = resolve;
			}),
		});
		context.messages.push(second, { role: "user", content: "Write a long answer.", timestamp: Date.now() });
		const controller = new AbortController();
		const aborted = await turn(controller.signal, () => controller.abort());
		release();
		expect(aborted.stopReason).toBe("aborted");
		expect(conversation.state).toBe("idle");
		expect(alive(pid)).toBe(true);

		// Close (AgentSession dispose): the process tree is gone.
		await registry.close(SESSION);
		expect(await waitFor(() => !alive(pid) && !groupAlive(pid), 10_000)).toBe(true);
	}, 120_000);
});
