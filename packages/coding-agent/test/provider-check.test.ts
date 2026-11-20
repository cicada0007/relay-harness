/**
 * The test after a provider is connected (PROV-03): one small request through the provider stack, timed, recorded
 * beside model-health.json with no secret in it, and followed by the panel's sign-in. No provider is ever called: the
 * request is a stand-in, or the real provider code talking to a stubbed fetch.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@relay/ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@relay/ai/oauth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { RemoteAgentControl } from "../src/core/fleet/remote.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import {
	checkProviderConnection,
	describeProviderCheck,
	PROVIDER_CHECKS_FILE,
	type ProviderCheckCompletion,
	readProviderChecks,
} from "../src/core/provider-check.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelSetup, ProviderSignInView } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { ProviderSignIns, RelaySignIn } from "../src/panel/setup.js";
import { PanelState } from "../src/panel/state.js";

// Shaped like a key, never a real one: long enough that a leak would be unmistakable in a file or a message.
const KEY = "test-anthropic-key-0123456789abcdefghijklmnopqrstuvwxyz";
const ACCESS_TOKEN = "test-access-token-9876543210zyxwvutsrqponmlkjihgfedcba";

function answer(model: Model<Api>, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 5,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 6,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

/** A clock that moves only when told, so latency is exact. */
function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
	let current = start;
	return { now: () => current, advance: (ms) => (current += ms) };
}

function keyRegistry(): ModelRegistry {
	return ModelRegistry.inMemory(AuthStorage.inMemory({ anthropic: { type: "api_key", key: KEY } }));
}

function anthropicModels(): Model<Api>[] {
	return keyRegistry()
		.getAll()
		.filter((model) => model.provider === "anthropic");
}

describe("the test after connecting a provider", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = realpathSync(mkdtempSync(join(tmpdir(), "relay-provider-check-")));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("asks the provider's light model once, and records the model and the latency with no secret", async () => {
		const time = clock();
		const calls: Array<{ model: string; context: Context; options: SimpleStreamOptions }> = [];
		const complete: ProviderCheckCompletion = async (model, context, options) => {
			calls.push({ model: model.id, context, options });
			time.advance(1234);
			return answer(model);
		};
		const models: string[] = [];

		const check = await checkProviderConnection({
			registry: keyRegistry(),
			provider: "anthropic",
			agentDir,
			complete,
			now: time.now,
			onModel: (id) => models.push(id),
		});

		expect(check).toMatchObject({ provider: "anthropic", model: "claude-haiku-4-5", outcome: "ok", latencyMs: 1234 });
		expect(check?.error).toBeUndefined();
		expect(describeProviderCheck(check!)).toBe("Testing… ok (claude-haiku-4-5 responded in 1.2 s)");
		expect(models).toEqual(["claude-haiku-4-5"]);

		// One request, as small as it can be, and nothing of the test's own around it: no system prompt, no headers.
		expect(calls).toHaveLength(1);
		expect(calls[0]?.context.systemPrompt).toBeUndefined();
		expect(calls[0]?.context.messages).toHaveLength(1);
		expect(calls[0]?.options).toMatchObject({ maxTokens: 16, maxRetries: 0, apiKey: KEY });
		expect(calls[0]?.options.headers).toBeUndefined();

		const file = readFileSync(join(agentDir, PROVIDER_CHECKS_FILE), "utf8");
		expect(file).not.toContain(KEY);
		expect(JSON.parse(file)).toEqual({
			version: 1,
			providers: {
				anthropic: {
					provider: "anthropic",
					model: "claude-haiku-4-5",
					outcome: "ok",
					latencyMs: 1234,
					checkedAt: new Date(time.now()).toISOString(),
				},
			},
		});
		expect(readProviderChecks(agentDir).anthropic).toEqual(check);
	});

	it("quotes a 401 from the real provider code, scrubbed of the key it sent, after exactly one request", async () => {
		const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			requests.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
			// A provider that echoes what it was sent: the key must still never reach the screen or the file.
			return new Response(
				JSON.stringify({
					type: "error",
					error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` },
				}),
				{ status: 401, headers: { "content-type": "application/json" } },
			);
		});

		const check = await checkProviderConnection({ registry: keyRegistry(), provider: "anthropic", agentDir });

		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toContain("/v1/messages");
		expect(requests[0]?.body).toMatchObject({ model: "claude-haiku-4-5", max_tokens: 16 });
		expect(requests[0]?.body.system).toBeUndefined();
		expect(check).toMatchObject({ provider: "anthropic", model: "claude-haiku-4-5", outcome: "failed" });
		expect(check?.error).toContain("401");
		expect(check?.error).toContain("invalid x-api-key");
		expect(check?.error).toContain("[redacted]");
		expect(check?.error).not.toContain(KEY);
		expect(describeProviderCheck(check!)).toMatch(/^Testing… failed \(claude-haiku-4-5, \d+\.\d s\): /);
		expect(readFileSync(join(agentDir, PROVIDER_CHECKS_FILE), "utf8")).not.toContain(KEY);
		// A refused key is not a refused model: the team keeps the model.
		expect(existsSync(join(agentDir, "model-health.json"))).toBe(false);
	});

	it("sets aside a model the provider refuses, so trying again asks another", async () => {
		const asked: string[] = [];
		const complete: ProviderCheckCompletion = async (model) => {
			asked.push(model.id);
			return asked.length === 1
				? answer(model, {
						content: [],
						stopReason: "error",
						errorMessage: `The model ${model.id} is not available on your plan`,
					})
				: answer(model);
		};

		const first = await checkProviderConnection({
			registry: keyRegistry(),
			provider: "anthropic",
			agentDir,
			complete,
		});
		const second = await checkProviderConnection({
			registry: keyRegistry(),
			provider: "anthropic",
			agentDir,
			complete,
		});

		expect(first).toMatchObject({ outcome: "failed", model: "claude-haiku-4-5" });
		expect(first?.error).toContain("is not available on your plan");
		expect(second).toMatchObject({ outcome: "ok", model: "claude-opus-4-7" });
		expect(asked).toEqual(["claude-haiku-4-5", "claude-opus-4-7"]);
		expect(Object.keys(JSON.parse(readFileSync(join(agentDir, "model-health.json"), "utf8")).models)).toEqual([
			"anthropic/claude-haiku-4-5",
		]);
		// The file keeps each provider's latest test only.
		expect(readProviderChecks(agentDir).anthropic).toMatchObject({ outcome: "ok", model: "claude-opus-4-7" });
	});

	it("gives up on a provider that never answers, and reads that as its own outcome", async () => {
		let aborted = false;
		// Ignores nothing it is told, but never answers either: only the deadline can end it.
		const complete: ProviderCheckCompletion = (_model, _context, options) =>
			new Promise<AssistantMessage>(() => {
				options.signal?.addEventListener("abort", () => {
					aborted = true;
				});
			});

		const check = await checkProviderConnection({
			registry: keyRegistry(),
			provider: "anthropic",
			agentDir,
			complete,
			timeoutMs: 40,
		});

		expect(check).toMatchObject({ provider: "anthropic", model: "claude-haiku-4-5", outcome: "timeout" });
		expect(check?.error).toBeUndefined();
		expect(check?.latencyMs).toBeGreaterThanOrEqual(30);
		expect(describeProviderCheck(check!)).toBe("Testing… no answer from claude-haiku-4-5 in 0 s");
		expect(aborted).toBe(true);
		expect(readProviderChecks(agentDir).anthropic?.outcome).toBe("timeout");
	});

	it("sends nothing once the deadline has passed while the credential was still being resolved", async () => {
		// A sign-in whose token refresh hangs: the test ends at its deadline and must not send its request afterwards.
		let resolveAuth: (auth: { ok: true; apiKey: string }) => void = () => {};
		const registry = {
			getAvailable: () => anthropicModels(),
			getApiKeyAndHeaders: () =>
				new Promise<{ ok: true; apiKey: string }>((resolve) => {
					resolveAuth = resolve;
				}),
		} as unknown as ModelRegistry;
		const complete = vi.fn<ProviderCheckCompletion>(async (model) => answer(model));

		const check = await checkProviderConnection({
			registry,
			provider: "anthropic",
			agentDir,
			complete,
			timeoutMs: 20,
		});
		resolveAuth({ ok: true, apiKey: KEY });
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(check).toMatchObject({ provider: "anthropic", model: "claude-haiku-4-5", outcome: "timeout" });
		expect(complete).not.toHaveBeenCalled();
	});

	it("still asks a ChatGPT model when the account's model list could not be fetched", async () => {
		// A bad token empties the list of models the account can run; the test must still send its request and say why.
		const codex = keyRegistry()
			.getAll()
			.filter((model) => model.provider === "anthropic")
			.map((model) => ({
				...model,
				provider: "openai-codex",
				id: model.id === "claude-haiku-4-5" ? "gpt-5.6-luna" : model.id,
			}));
		const registry = {
			getExecutableModels: async () => [],
			getAvailable: () => codex,
			getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: ACCESS_TOKEN }),
		} as unknown as ModelRegistry;
		const complete: ProviderCheckCompletion = async (model) =>
			answer(model, {
				content: [],
				stopReason: "error",
				errorMessage: `Provider authentication failed (401): ${ACCESS_TOKEN}`,
			});

		const check = await checkProviderConnection({ registry, provider: "openai-codex", agentDir, complete });

		expect(check).toMatchObject({ provider: "openai-codex", model: "gpt-5.6-luna", outcome: "failed" });
		expect(check?.error).toBe("Provider authentication failed (401): [redacted]");
	});

	it("scrubs every header value it sent, and asks no other provider for its model list", async () => {
		// Shorter than any token pattern, so only scrubbing by value can catch it.
		const HEADER_SECRET = "hdr-secret-42";
		const getExecutableModels = vi.fn(async () => anthropicModels());
		const registry = {
			getExecutableModels,
			getAvailable: () => anthropicModels(),
			getApiKeyAndHeaders: async () => ({
				ok: true as const,
				apiKey: KEY,
				headers: { "x-gateway-auth": HEADER_SECRET },
			}),
		} as unknown as ModelRegistry;
		const sentHeaders: Array<Record<string, string> | undefined> = [];
		const complete: ProviderCheckCompletion = async (model, _context, options) => {
			sentHeaders.push(options.headers);
			return answer(model, {
				content: [],
				stopReason: "error",
				errorMessage: `Provider authentication failed (401): rejected x-gateway-auth=${HEADER_SECRET}`,
			});
		};

		const check = await checkProviderConnection({ registry, provider: "anthropic", agentDir, complete });

		// The registry's headers go out as they are, and only this provider is asked anything.
		expect(sentHeaders).toEqual([{ "x-gateway-auth": HEADER_SECRET }]);
		expect(getExecutableModels).not.toHaveBeenCalled();
		expect(check).toMatchObject({ outcome: "failed", model: "claude-haiku-4-5" });
		expect(check?.error).toBe("Provider authentication failed (401): rejected x-gateway-auth=[redacted]");
		expect(readFileSync(join(agentDir, PROVIDER_CHECKS_FILE), "utf8")).not.toContain(HEADER_SECRET);
	});

	it("reads a failure to choose the model as a failed test, not as nothing to ask", async () => {
		const registry = {
			getAvailable: () => {
				throw new Error(`models.json could not be read near ${KEY}`);
			},
		} as unknown as ModelRegistry;
		const complete = vi.fn<ProviderCheckCompletion>(async (model) => answer(model));

		const check = await checkProviderConnection({ registry, provider: "anthropic", agentDir, complete });

		expect(check).toMatchObject({ provider: "anthropic", outcome: "failed", latencyMs: 0 });
		expect(check?.model).toBeUndefined();
		expect(describeProviderCheck(check!)).toBe(
			"Testing… failed (anthropic, 0.0 s): models.json could not be read near [redacted]",
		);
		expect(readFileSync(join(agentDir, PROVIDER_CHECKS_FILE), "utf8")).not.toContain(KEY);
		expect(complete).not.toHaveBeenCalled();
	});

	it("is run only where a person is watching: the terminal's sign-in screens and the panel", () => {
		// Print mode, the daemon, RPC and queue runs never connect a provider, so none of them may send the test either.
		// The request leaves through checkProviderConnection; these are the only files that may call it.
		const src = fileURLToPath(new URL("../src/", import.meta.url));
		const callers = readdirSync(src, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".ts") && file !== join("core", "provider-check.ts"))
			.filter((file) => /\bcheckProviderConnection\b/.test(readFileSync(join(src, file), "utf8")))
			.sort();
		expect(callers).toEqual([join("modes", "interactive", "interactive-mode.ts"), join("panel", "server.ts")]);
	});

	it("records nothing when the person stops it or the provider has no model to ask", async () => {
		const stop = new AbortController();
		const complete: ProviderCheckCompletion = () =>
			new Promise<AssistantMessage>(() => {
				stop.abort();
			});

		expect(
			await checkProviderConnection({
				registry: keyRegistry(),
				provider: "anthropic",
				agentDir,
				complete,
				signal: stop.signal,
			}),
		).toBeUndefined();
		expect(
			await checkProviderConnection({ registry: keyRegistry(), provider: "no-such-provider", agentDir, complete }),
		).toBeUndefined();
		expect(existsSync(join(agentDir, PROVIDER_CHECKS_FILE))).toBe(false);
	});
});

function send(
	port: number,
	method: string,
	path: string,
	headers: Record<string, string>,
	body?: unknown,
): Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }> {
	const payload = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					...(payload === undefined ? {} : { "content-type": "application/json" }),
					...headers,
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						text: Buffer.concat(chunks).toString("utf8"),
						headers: res.headers,
					}),
				);
			},
		);
		req.on("error", reject);
		if (payload !== undefined) req.write(payload);
		req.end();
	});
}

describe("the panel's sign-in, then its test", () => {
	let root: string;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	let authStorage: AuthStorage;
	let replies: Array<(model: Model<Api>) => AssistantMessage | Promise<AssistantMessage>>;
	// Sync is never turned on here; the stand-in only keeps the real background agent out of the test.
	const remoteAgent: RemoteAgentControl = {
		start: async (dir) => ({ pid: 4242, logFile: join(dir, "remote.log") }),
		stop: async () => undefined,
	};

	const request = (method: string, path: string, body?: unknown) =>
		send(
			port,
			method,
			`/api/${path}`,
			method === "GET" ? { cookie } : { cookie, origin: `http://127.0.0.1:${port}` },
			body,
		);
	const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
		const reply = await request(method, path, body);
		if (reply.status !== 200) throw new Error(`${method} ${path}: ${reply.status} ${reply.text}`);
		return JSON.parse(reply.text) as T;
	};
	const settle = async (id: string): Promise<ProviderSignInView> => {
		let view = await api<ProviderSignInView>("GET", `sign-ins/${id}`);
		for (let tries = 0; tries < 100 && view.phase !== "done" && view.phase !== "failed"; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			view = await api<ProviderSignInView>("GET", `sign-ins/${id}`);
		}
		return view;
	};

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-check-")));
		const agentDir = join(root, "agent");
		// A ChatGPT sign-in that finishes at once, standing in for the browser.
		registerOAuthProvider({
			id: "openai-codex",
			name: "ChatGPT (test)",
			login: async () => ({ access: ACCESS_TOKEN, refresh: "test-refresh", expires: Date.now() + 3_600_000 }),
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		replies = [];
		authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const complete: ProviderCheckCompletion = async (model) => {
			const reply = replies.shift();
			return reply ? await reply(model) : answer(model);
		};
		const state = new PanelState(join(agentDir, "supervisor"));
		panel = createPanelServer({
			access: createPanelAccess("test-token"),
			state,
			setup: { authStorage, modelRegistry, settingsManager: SettingsManager.inMemory(), env: {} },
			agentDir,
			auditFile: join(agentDir, "audit.jsonl"),
			relaySignIn: new RelaySignIn(),
			providerSignIns: new ProviderSignIns(
				authStorage,
				() => modelRegistry.refresh(),
				(provider, run) =>
					checkProviderConnection({ registry: modelRegistry, provider, agentDir, complete, ...run }),
			),
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			fleet: new FleetReader(state, agentDir, async () => []),
			remoteAgent,
		});
		port = await panel.listen(0);
		const login = await send(port, "GET", "/login?token=test-token", {});
		const setCookie = login.headers["set-cookie"];
		cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";
	});

	afterEach(async () => {
		await panel.close();
		unregisterOAuthProvider("openai-codex");
		rmSync(root, { recursive: true, force: true });
	});

	it("tests the sign-in before calling it done, and says how long the model took", async () => {
		const started = await api<ProviderSignInView>("POST", "providers/openai-codex/sign-in");
		const done = await settle(started.id);

		expect(done.phase).toBe("done");
		expect(done.check).toMatchObject({ model: "gpt-5.6-luna", outcome: "ok" });
		expect(done.check?.summary).toMatch(/^Testing… ok \(gpt-5\.6-luna responded in \d+\.\d s\)$/);
		expect(JSON.stringify(done)).not.toContain(ACCESS_TOKEN);
		expect(readProviderChecks(join(root, "agent"))["openai-codex"]?.outcome).toBe("ok");
	});

	it("keeps a sign-in whose test fails, quotes the provider without the token, and tests it again on request", async () => {
		replies.push((model) =>
			answer(model, {
				content: [],
				stopReason: "error",
				errorMessage: `Provider authentication failed (authentication_error, 401): bad token ${ACCESS_TOKEN}`,
			}),
		);
		const started = await api<ProviderSignInView>("POST", "providers/openai-codex/sign-in");
		const failed = await settle(started.id);

		expect(failed.phase).toBe("done");
		expect(failed.check).toMatchObject({ model: "gpt-5.6-luna", outcome: "failed" });
		expect(failed.check?.summary).toContain("Provider authentication failed (authentication_error, 401)");
		expect(JSON.stringify(failed)).not.toContain(ACCESS_TOKEN);
		expect(readFileSync(join(root, "agent", PROVIDER_CHECKS_FILE), "utf8")).not.toContain(ACCESS_TOKEN);
		// The failure removed nothing: the sign-in is still saved.
		expect(authStorage.get("openai-codex")).toMatchObject({ type: "oauth", access: ACCESS_TOKEN });

		const retesting = await api<ProviderSignInView>("POST", `sign-ins/${started.id}/retest`);
		expect(retesting.phase).toBe("testing");
		expect(retesting.check).toBeUndefined();
		const passed = await settle(started.id);
		expect(passed.check).toMatchObject({ outcome: "ok", model: "gpt-5.6-luna" });
	});

	it("counts the seconds while the test runs, and stops waiting when the page skips it", async () => {
		replies.push(() => new Promise<AssistantMessage>(() => {}));
		const started = await api<ProviderSignInView>("POST", "providers/openai-codex/sign-in");
		let view = await api<ProviderSignInView>("GET", `sign-ins/${started.id}`);
		for (let tries = 0; tries < 100 && !view.progress?.startsWith("Testing gpt"); tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			view = await api<ProviderSignInView>("GET", `sign-ins/${started.id}`);
		}
		expect(view.phase).toBe("testing");
		expect(view.progress).toMatch(/^Testing gpt-5\.6-luna… \d+ s$/);

		await api<{ ok: boolean }>("DELETE", `sign-ins/${started.id}`);
		const skipped = await settle(started.id);

		expect(skipped.phase).toBe("done");
		expect(skipped.check).toBeUndefined();
		expect(existsSync(join(root, "agent", PROVIDER_CHECKS_FILE))).toBe(false);
		expect(authStorage.get("openai-codex")).toMatchObject({ type: "oauth", access: ACCESS_TOKEN });
	});

	/* PROV-07 item 1 and PROV-08: Get started welcomes with the version, says Relay never bills for models, words the
	   provider step as signing in, and lists the API-key row's platforms after the subscriptions. */
	it("welcomes with the version, signs in to providers, and offers the API-key row's platforms in order", async () => {
		const setup = await api<PanelSetup>("GET", "setup");
		expect(setup.welcome).toEqual({
			title: `Welcome to Relay v${VERSION}`,
			note: "This uses your own account, so Relay bills nothing for it.",
		});
		expect(setup.rows).toEqual({
			apiKey: { label: "API key", detail: "bills your platform account" },
			skip: { label: "Skip", detail: "I will connect AI later with /connect" },
		});
		expect(setup.steps[0]).toMatchObject({ id: "connect", title: "Sign in to a model provider" });
		expect(setup.steps[0]?.detail).toContain("or use an API key, which bills your platform account");
		expect(setup.apiKeyProviders).toEqual([
			{ id: "anthropic", name: "Anthropic", connected: false },
			{ id: "openai", name: "OpenAI", connected: false },
			{ id: "google", name: "Google Gemini", connected: false },
		]);
		// The row is the page's to place last; the providers the page lists first are still the subscriptions.
		expect(setup.providers.filter((provider) => provider.recommended).map((provider) => provider.id)).toEqual([
			"openai-codex",
			"github-copilot",
		]);
	});

	/* PROV-08: the API-key row leads to a masked field. The key is saved where /login saves one and tested as a
	   sign-in is; it never comes back in a reply, the audit log or the test's record. */
	it("saves a key from the API-key row, tests it, and never sends the key back or writes it to the audit log", async () => {
		const openAiKey = "test-openai-key-0123456789abcdefghijklmnopqrstuvwxyz";
		const started = await api<ProviderSignInView>("POST", "providers/openai/key", { key: `  ${openAiKey}\n` });
		expect(started).toMatchObject({ provider: "openai", phase: "testing" });
		const done = await settle(started.id);

		expect(done.phase).toBe("done");
		expect(done.check).toMatchObject({ outcome: "ok" });
		expect(done.check?.summary).toMatch(/^Testing… ok \(.+ responded in \d+\.\d s\)$/);
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: openAiKey });
		for (const text of [JSON.stringify(started), JSON.stringify(done), JSON.stringify(await api("GET", "setup"))]) {
			expect(text).not.toContain(openAiKey);
		}
		const audit = readFileSync(join(root, "agent", "audit.jsonl"), "utf8");
		expect(audit).toContain('"provider.key"');
		expect(audit).toContain('"openai"');
		expect(audit).not.toContain(openAiKey);
		expect(readFileSync(join(root, "agent", PROVIDER_CHECKS_FILE), "utf8")).not.toContain(openAiKey);
		const setup = await api<PanelSetup>("GET", "setup");
		expect(setup.apiKeyProviders.find((provider) => provider.id === "openai")?.connected).toBe(true);
	});

	it("keeps a key whose test fails and quotes the provider without the key", async () => {
		const openAiKey = "test-openai-key-9876543210zyxwvutsrqponmlkjihgfedcba";
		replies.push((model) =>
			answer(model, {
				content: [],
				stopReason: "error",
				errorMessage: `Provider authentication failed (invalid_api_key, 401): Incorrect API key provided: ${openAiKey}`,
			}),
		);
		const started = await api<ProviderSignInView>("POST", "providers/openai/key", { key: openAiKey });
		const failed = await settle(started.id);

		expect(failed.check).toMatchObject({ outcome: "failed" });
		expect(failed.check?.summary).toContain("Provider authentication failed (invalid_api_key, 401)");
		expect(JSON.stringify(failed)).not.toContain(openAiKey);
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: openAiKey });
	});

	it("refuses a key for a provider the row does not offer, an empty field, and a paste that is not one key", async () => {
		for (const [path, key, words] of [
			[
				"providers/github-copilot/key",
				"some-key-value-long-enough",
				"The panel takes a key for anthropic, openai, google",
			],
			["providers/openai/key", "   ", "key is required."],
			["providers/openai/key", "export OPENAI_API_KEY=abc", "That does not look like one API key."],
			[
				"providers/anthropic/key",
				["sk", "ant", "oat01", "test"].join("-"),
				"Claude Pro/Max sign-in has been replaced. Run `relay login claude` once",
			],
		] as const) {
			const reply = await request("POST", path, { key });
			expect(reply.status).toBe(400);
			expect(reply.text).toContain(words);
			expect(reply.text).not.toContain("OPENAI_API_KEY=abc");
		}
		expect(authStorage.get("openai")).toBeUndefined();
		expect(authStorage.get("github-copilot")).toBeUndefined();
		expect(authStorage.get("anthropic")).toBeUndefined();
	});

	it("refuses to start the removed Claude sign-in, and saves nothing", async () => {
		const reply = await request("POST", "providers/anthropic/sign-in");
		expect(reply.status).toBe(400);
		expect(reply.text).toContain("Claude Pro/Max sign-in has been replaced. Run `relay login claude` once");
		expect(authStorage.get("anthropic")).toBeUndefined();
	});

	it("saves a sign-in untested when the panel is given no test to run", async () => {
		const signIns = new ProviderSignIns(authStorage, () => {});
		const view = signIns.start("openai-codex");
		await vi.waitFor(() => expect(signIns.current(view.id)?.phase).toBe("done"));
		expect(signIns.current(view.id)?.check).toBeUndefined();
		expect(authStorage.get("openai-codex")).toMatchObject({ type: "oauth" });
	});
});
