/**
 * End to end: a compaction summary (the real generateSummary, through completeSimple and the claude-agent-sdk api)
 * runs through the REAL Claude Code binary against the loopback mock Messages API.
 *
 * Skipped unless CLAUDE_PLAN_SDK_DIR names a directory with @anthropic-ai/claude-agent-sdk 0.3.286 installed (see
 * docs/claude-plan-spike.md, "How it was run"). No paid call: the base URL is the mock, the key is fake, HOME and
 * CLAUDE_CONFIG_DIR are scratch dirs, egress goes to a refusing proxy, and on macOS the binary runs under
 * sandbox-exec with only loopback allowed.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Api, getModel, type Model, registerApiProvider, unregisterApiProviders } from "@relay/ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VERSION } from "../../src/config.js";
import { buildClaudePlanEnv } from "../../src/core/claude-plan/env.js";
import type { ClaudePlanStreamDeps } from "../../src/core/claude-plan/live.js";
import { type ClaudeAgentSdkModule, createClaudeRuntime } from "../../src/core/claude-plan/port.js";
import { createClaudePlanStreamFn } from "../../src/core/claude-plan/stream.js";
import { generateSummary } from "../../src/core/compaction/compaction.js";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../../src/core/compaction/utils.js";
import { type MockMessagesServer, startMockMessagesServer } from "./fakes/mock-messages-server.js";
import { createRecordingSpawn, startRefusingProxy } from "./spike/spike-lib.js";

const SDK_DIR = process.env.CLAUDE_PLAN_SDK_DIR;
const SDK_ENTRY = SDK_DIR ? join(SDK_DIR, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs") : "";
const RUN = SDK_DIR !== undefined && existsSync(SDK_ENTRY);
const SANDBOX = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const API = "claude-agent-sdk";
const SOURCE = "claude-plan-oneshot-e2e";
const SUMMARY = "## Goal\nFix the parser's empty-input case.";

describe.skipIf(!RUN)("one-shot path through the real Claude Code binary", () => {
	let mock: MockMessagesServer;
	let proxy: Awaited<ReturnType<typeof startRefusingProxy>>;
	let scratch: string;
	const recorder = createRecordingSpawn(SANDBOX);

	beforeAll(async () => {
		scratch = mkdtempSync(join(tmpdir(), "cp-e2e-"));
		mock = await startMockMessagesServer({ replies: [{ content: [{ type: "text", text: SUMMARY }] }] });
		proxy = await startRefusingProxy();
		const sdk = (await import(pathToFileURL(SDK_ENTRY).href)) as ClaudeAgentSdkModule;
		const query: ClaudeAgentSdkModule["query"] = (params) =>
			sdk.query({ ...params, options: { ...params.options, spawnClaudeCodeProcess: recorder.spawn } });
		const runtime = createClaudeRuntime({ query });
		const home = join(scratch, "home");
		const config = join(home, ".claude");
		const workspace = join(scratch, "workspace");
		const tmp = join(scratch, "tmp");
		for (const dir of [home, config, workspace, tmp]) mkdirSync(dir, { recursive: true });
		const deps: ClaudePlanStreamDeps = {
			loadRuntime: async () => ({ runtime }),
			workspaceDir: () => workspace,
			buildEnv: ({ maxOutputTokens }) =>
				buildClaudePlanEnv({
					relayVersion: VERSION,
					parentEnv: {
						PATH: "/usr/bin:/bin",
						HOME: home,
						CLAUDE_CONFIG_DIR: config,
						TMPDIR: tmp,
						HTTPS_PROXY: proxy.url,
						HTTP_PROXY: proxy.url,
						NO_PROXY: "127.0.0.1,localhost",
					},
					testAnthropicBaseUrl: mock.url,
					testAnthropicApiKey: "fake-key",
					...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
				}),
		};
		const streamFn = createClaudePlanStreamFn(deps);
		registerApiProvider({ api: API, stream: streamFn, streamSimple: streamFn }, SOURCE);
	});

	afterAll(async () => {
		unregisterApiProviders(SOURCE);
		for (const child of recorder.children) if (child.exitCode === null) child.kill("SIGKILL");
		await mock?.close();
		await proxy?.close();
		if (scratch) rmSync(scratch, { recursive: true, force: true });
	});

	it("sends no tools, Relay's system prompt verbatim, and never 'You are Claude Code'", async () => {
		const model: Model<Api> = {
			...(getModel("anthropic", "claude-sonnet-5-5") as Model<Api>),
			provider: "claude-plan",
			api: API,
		};
		const summary = await generateSummary(
			[
				{ role: "user", content: [{ type: "text", text: "Fix the failing parser test" }], timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "The empty-input case throws; fixing it." }],
					api: API,
					provider: "claude-plan",
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 2,
				},
			],
			model,
			16_384,
			"<authenticated>",
		);
		expect(summary).toBe(SUMMARY);

		const requests = mock.messageRequests();
		expect(requests).toHaveLength(1);
		const body = requests[0]!.body as {
			model: string;
			max_tokens: number;
			system: Array<{ type: string; text: string }>;
			tools?: unknown[];
			thinking?: { type: string };
			output_config?: { effort?: string };
			messages: Array<{ role: string; content: unknown }>;
		};
		expect(body.model).toBe("claude-sonnet-5-5");
		expect(body.tools ?? []).toEqual([]);
		expect(body.system.map((block) => block.text)).toContain(SUMMARIZATION_SYSTEM_PROMPT);
		expect(JSON.stringify(body)).not.toContain("You are Claude Code");
		expect(JSON.stringify(body.messages[0]?.content)).toContain("<conversation>");
		expect(JSON.stringify(body.messages[0]?.content)).toContain("Fix the failing parser test");
		expect(body.max_tokens).toBe(Math.floor(0.8 * 16_384));
		// Compaction asks for no thinking; Sonnet 5.5 refuses `disabled`, so it runs at its lowest effort.
		expect(body.thinking).toMatchObject({ type: "adaptive" });
		expect(body.output_config?.effort).toBe("low");
		expect(requests[0]!.headers["user-agent"]).toContain(`client-app/relay/${VERSION}`);
		expect(requests[0]!.headers["x-api-key"]).toBe("fake-key");
		// Nothing left the machine and nothing hit an unknown route.
		expect(proxy.attempts).toEqual([]);
		expect(mock.unknownRequests()).toEqual([]);
	}, 120_000);
});
