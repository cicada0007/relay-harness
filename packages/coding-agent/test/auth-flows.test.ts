import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@relay/ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@relay/ai/oauth";
import type { Component, OverlayHandle, TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_SIGN_IN_REMOVED } from "../src/core/anthropic-subscription.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import {
	checkProviderConnection,
	PROVIDER_CHECKS_FILE,
	type ProviderCheckCompletion,
} from "../src/core/provider-check.js";
import { SERPER_CREDENTIAL_ID, SERPER_CREDENTIAL_NAME } from "../src/core/websearch-credential.js";
import {
	API_KEY_BILLING_NOTE,
	ProviderAuthFlows,
	type ProviderAuthFlowsHost,
} from "../src/modes/interactive/auth-flows.js";
import { getConnectProviderOptions } from "../src/modes/interactive/onboarding-steps.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { countInto, stopCounting } from "./counts-helper.js";

afterEach(() => stopCounting());

function _jsonResponse(body: unknown, status: number = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
		},
	});
}

function createOverlayHandle(): OverlayHandle {
	return {
		hide: vi.fn(),
		setHidden: vi.fn(),
		isHidden: () => false,
		focus: vi.fn(),
		unfocus: vi.fn(),
		isFocused: () => true,
	};
}

function createFakeTui(overlays: Component[] = []): TUI {
	return {
		terminal: { columns: 80, rows: 24 },
		requestRender: vi.fn(),
		showOverlay: vi.fn((component: Component) => {
			overlays.push(component);
			return createOverlayHandle();
		}),
	} as unknown as TUI;
}

function createHost(authStorage: AuthStorage): {
	host: ProviderAuthFlowsHost;
	statusMessages: string[];
	errorMessages: string[];
	overlays: Component[];
} {
	const statusMessages: string[] = [];
	const errorMessages: string[] = [];
	const overlays: Component[] = [];
	const modelRegistry = {
		authStorage,
		refresh: vi.fn(),
		getAll: () => [],
		getProviderDisplayName: (providerId: string) => providerId,
		getProviderAuthStatus: (providerId: string) => authStorage.getAuthStatus(providerId),
	} as unknown as ModelRegistry;

	return {
		host: {
			ui: createFakeTui(overlays),
			modelRegistry,
			showStatus: (message) => statusMessages.push(message),
			showError: (message) => errorMessages.push(message),
			getAvailableModels: async () => [],
		},
		statusMessages,
		errorMessages,
		overlays,
	};
}

describe("ProviderAuthFlows", () => {
	let tempDir: string;
	let authJsonPath: string;
	let _primeConfigPath: string;
	let originalHome: string | undefined;
	let originalPrimeTeamId: string | undefined;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-auth-flows-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		authJsonPath = join(tempDir, "auth.json");
		_primeConfigPath = join(tempDir, "prime-config.json");
		writeFileSync(authJsonPath, "{}");
		originalHome = process.env.HOME;
		originalPrimeTeamId = process.env.PRIME_TEAM_ID;
	});

	afterEach(() => {
		if (originalHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = originalHome;
		}
		if (originalPrimeTeamId === undefined) {
			delete process.env.PRIME_TEAM_ID;
		} else {
			process.env.PRIME_TEAM_ID = originalPrimeTeamId;
		}
		if (existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
		vi.restoreAllMocks();
	});

	it("opens login on the requested MCP Connections category", async () => {
		const authStorage = AuthStorage.create(authJsonPath);
		const { host, overlays } = createHost(authStorage);

		const loginResult = new ProviderAuthFlows(host).runLogin({ initialCategory: "service" });

		expect(overlays).toHaveLength(1);
		const output = stripAnsi(overlays[0]?.render(80).join("\n") ?? "");
		expect(output).toContain("Serper (web search)");
		expect(output).not.toContain("Anthropic");
		overlays[0]?.handleInput?.("\x1b");
		await expect(loginResult).resolves.toEqual({ status: "cancelled" });
	});

	it("masks a model provider's API key as it is typed and says which account it bills", async () => {
		const authStorage = AuthStorage.create(authJsonPath);
		const { host, overlays } = createHost(authStorage);
		const key = "fake-openai-key-value";

		const loginResult = new ProviderAuthFlows(host).loginProvider({
			id: "openai",
			name: "OpenAI",
			authType: "api_key",
		});
		overlays[0]?.handleInput?.(`\x1b[200~${key}\x1b[201~`);
		const output = stripAnsi(overlays[0]?.render(80).join("\n") ?? "");

		expect(output).toContain("Enter API key:");
		expect(output).toContain(API_KEY_BILLING_NOTE);
		expect(output).toContain("this bills your platform account, not a subscription");
		expect(output).toContain("*".repeat(key.length));
		expect(output).not.toContain(key);

		overlays[0]?.handleInput?.("\r");
		await expect(loginResult).resolves.toMatchObject({
			status: "success",
			providerId: "openai",
			authType: "api_key",
		});
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key });
	});

	it("masks a service's API key without the model billing note", async () => {
		const authStorage = AuthStorage.create(authJsonPath);
		const { host, overlays } = createHost(authStorage);
		const key = "fake-serper-key-value";

		const loginResult = new ProviderAuthFlows(host).loginProvider({
			id: SERPER_CREDENTIAL_ID,
			name: SERPER_CREDENTIAL_NAME,
			authType: "api_key",
			category: "service",
		});
		overlays[0]?.handleInput?.(`\x1b[200~${key}\x1b[201~`);
		const output = stripAnsi(overlays[0]?.render(80).join("\n") ?? "");

		expect(output).toContain("*".repeat(key.length));
		expect(output).not.toContain(key);
		expect(output).not.toContain(API_KEY_BILLING_NOTE);

		overlays[0]?.handleInput?.("\r");
		await expect(loginResult).resolves.toMatchObject({ status: "success", kind: "service" });
	});
	it("says a sign-in that could not be saved works for this session only, without the key", async () => {
		const authStorage = AuthStorage.create(authJsonPath);
		const { host, overlays, errorMessages } = createHost(authStorage);
		const key = "fake-serper-key-value-that-must-not-show";
		chmodSync(tempDir, 0o500);
		try {
			const loginResult = new ProviderAuthFlows(host).loginProvider({
				id: SERPER_CREDENTIAL_ID,
				name: SERPER_CREDENTIAL_NAME,
				authType: "api_key",
				category: "service",
			});
			overlays[0]?.handleInput?.(`\x1b[200~${key}\x1b[201~`);
			overlays[0]?.handleInput?.("\r");
			await expect(loginResult).resolves.toMatchObject({ status: "success", kind: "service" });
		} finally {
			chmodSync(tempDir, 0o700);
		}
		expect(errorMessages).toHaveLength(1);
		expect(errorMessages[0]).toMatch(
			/^Relay couldn't save your sign-in: .+\. You're signed in for this session only\.$/,
		);
		expect(errorMessages[0]).not.toContain(key);
		expect(authStorage.get(SERPER_CREDENTIAL_ID)).toEqual({ type: "api_key", key });
		expect(JSON.parse(readFileSync(authJsonPath, "utf-8"))).toEqual({});
	});
});

/**
 * PROV-03: a model provider connected from /login or first-run is tested with one request before the dialog closes.
 * The host runs the real test (core/provider-check.ts) against a stand-in for the request, so no provider is called.
 */
describe("ProviderAuthFlows: the test after connecting", () => {
	// Shaped like a key, never a real one.
	const KEY = "test-openai-key-0123456789abcdefghijklmnopqrstuvwxyz";
	let tempDir: string;
	let authStorage: AuthStorage;
	let replies: Array<(model: Model<Api>) => AssistantMessage | Promise<AssistantMessage>>;
	let asked: string[];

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

	function refusedKey(model: Model<Api>): AssistantMessage {
		return answer(model, {
			content: [],
			stopReason: "error",
			errorMessage: `Provider authentication failed (invalid_api_key, 401): Incorrect API key provided: ${KEY}`,
		});
	}

	function createCheckingHost(options: { timeoutMs?: number } = {}) {
		const statusMessages: string[] = [];
		const errorMessages: string[] = [];
		const overlays: Component[] = [];
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		let clock = 1_000_000;
		const complete: ProviderCheckCompletion = async (model) => {
			asked.push(`${model.provider}/${model.id}`);
			const reply = replies.shift();
			const message = reply ? await reply(model) : answer(model);
			clock += 1200;
			return message;
		};
		const checkProvider = vi.fn((providerId: string, run: { signal?: AbortSignal; onModel?: (id: string) => void }) =>
			checkProviderConnection({
				registry: modelRegistry,
				provider: providerId,
				agentDir: tempDir,
				complete,
				now: () => clock,
				...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
				...run,
			}),
		);
		const host: ProviderAuthFlowsHost = {
			ui: createFakeTui(overlays),
			modelRegistry,
			showStatus: (message) => statusMessages.push(message),
			showError: (message) => errorMessages.push(message),
			getAvailableModels: async () => [],
			checkProvider,
		};
		return { host, statusMessages, errorMessages, overlays, checkProvider };
	}

	const screen = (component: Component | undefined): string => stripAnsi(component?.render(100).join("\n") ?? "");

	function pending<T>(promise: Promise<T>): () => boolean {
		let settled = false;
		void promise.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		return () => !settled;
	}

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		tempDir = join(tmpdir(), `relay-auth-check-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		writeFileSync(join(tempDir, "auth.json"), "{}");
		authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		replies = [];
		asked = [];
	});

	afterEach(() => {
		unregisterOAuthProvider("anthropic");
		rmSync(tempDir, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	it("tests a key before the dialog closes, and reports how long the model took", async () => {
		const { host, statusMessages, overlays } = createCheckingHost();
		let release: () => void = () => {};
		replies.push(
			(model) =>
				new Promise<AssistantMessage>((resolve) => {
					release = () => resolve(answer(model));
				}),
		);

		const result = new ProviderAuthFlows(host).loginProvider({ id: "openai", name: "OpenAI", authType: "api_key" });
		overlays[0]?.handleInput?.(`\x1b[200~${KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");

		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Testing gpt-5.4… 0 s"));
		expect(screen(overlays[0])).toContain("Testing the connection");
		expect(screen(overlays[0])).toContain("It stops waiting after 20 s.");
		release();

		const done = await result;
		expect(done).toMatchObject({
			status: "success",
			providerId: "openai",
			check: { provider: "openai", model: "gpt-5.4", outcome: "ok", latencyMs: 1200 },
		});
		expect(asked).toEqual(["openai/gpt-5.4"]);
		expect(statusMessages.at(-1)).toContain("✓ Connected to OpenAI.");
		expect(statusMessages.at(-1)).not.toContain("auth.json");
		expect(statusMessages.at(-1)).toContain("Testing… ok (gpt-5.4 responded in 1.2 s)");
		expect(readFileSync(join(tempDir, PROVIDER_CHECKS_FILE), "utf8")).not.toContain(KEY);
	});

	it("keeps the person on the dialog when the provider refuses the key, quotes it scrubbed, and tries again", async () => {
		const { host, statusMessages, overlays } = createCheckingHost();
		replies.push(refusedKey);

		const result = new ProviderAuthFlows(host).loginProvider({ id: "openai", name: "OpenAI", authType: "api_key" });
		const stillOpen = pending(result);
		overlays[0]?.handleInput?.(`\x1b[200~${KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");

		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Try again"));
		const failed = screen(overlays[0]);
		expect(failed).toContain("Testing… failed (gpt-5.4, 1.2 s)");
		expect(failed).toContain("OpenAI said: Provider authentication failed (invalid_api_key, 401)");
		expect(failed).toContain("[redacted]");
		expect(failed).not.toContain(KEY);
		expect(failed).toContain("The OpenAI key is still saved; nothing was removed.");
		for (const choice of ["Paste a different key", "Choose another provider", "Keep it and continue"]) {
			expect(failed).toContain(choice);
		}
		expect(stillOpen()).toBe(true);
		expect(overlays).toHaveLength(1);
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: KEY });

		overlays[0]?.handleInput?.("\r");
		await expect(result).resolves.toMatchObject({ status: "success", check: { outcome: "ok" } });
		expect(asked).toEqual(["openai/gpt-5.4", "openai/gpt-5.4"]);
		expect(statusMessages.at(-1)).toContain("Testing… ok (gpt-5.4 responded in 1.2 s)");
	});

	it("reads a provider that never answers as its own outcome, and Esc keeps the key and says so", async () => {
		const { host, statusMessages, overlays } = createCheckingHost({ timeoutMs: 30 });
		replies.push(() => new Promise<AssistantMessage>(() => {}));

		const result = new ProviderAuthFlows(host).loginProvider({ id: "openai", name: "OpenAI", authType: "api_key" });
		overlays[0]?.handleInput?.(`\x1b[200~${KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");

		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Keep it and continue"));
		expect(screen(overlays[0])).toContain("Testing… no answer from gpt-5.4 in 0 s");
		expect(screen(overlays[0])).toContain("OpenAI may be slow or out of reach from here.");

		overlays[0]?.handleInput?.("\x1b");
		await expect(result).resolves.toMatchObject({ status: "success", check: { outcome: "timeout" } });
		expect(statusMessages.at(-1)).toContain("Testing… no answer from gpt-5.4");
		expect(statusMessages.at(-1)).toContain("The key is still saved: /login replaces it, /logout removes it");
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: KEY });
	});

	it("tests a different key pasted after a refusal, and keeps that one", async () => {
		const OTHER_KEY = "test-openai-key-other-9876543210abcdefghijklmnopqrs";
		const { host, statusMessages, overlays } = createCheckingHost();
		replies.push(refusedKey);

		const result = new ProviderAuthFlows(host).loginProvider({ id: "openai", name: "OpenAI", authType: "api_key" });
		overlays[0]?.handleInput?.(`\x1b[200~${KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Paste a different key"));

		overlays[0]?.handleInput?.("\x1b[B");
		overlays[0]?.handleInput?.("\r");
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Enter API key:"));
		overlays[0]?.handleInput?.(`\x1b[200~${OTHER_KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");

		await expect(result).resolves.toMatchObject({ status: "success", check: { outcome: "ok" } });
		expect(asked).toEqual(["openai/gpt-5.4", "openai/gpt-5.4"]);
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: OTHER_KEY });
		expect(statusMessages.at(-1)).toContain("Testing… ok (gpt-5.4 responded in 1.2 s)");
		expect(overlays).toHaveLength(1);
	});

	it("keeps the saved key and says so when the person backs out of pasting a different one", async () => {
		const counts = countInto(tempDir);
		const { host, statusMessages, overlays } = createCheckingHost();
		replies.push(refusedKey);

		const result = new ProviderAuthFlows(host).loginProvider({ id: "openai", name: "OpenAI", authType: "api_key" });
		overlays[0]?.handleInput?.(`\x1b[200~${KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Paste a different key"));
		overlays[0]?.handleInput?.("\x1b[B");
		overlays[0]?.handleInput?.("\r");
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Enter API key:"));

		overlays[0]?.handleInput?.("\x1b");

		// Not "cancelled": a key is saved, and the person is told it is there and did not pass.
		await expect(result).resolves.toMatchObject({ status: "success", check: { outcome: "failed" } });
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: KEY });
		expect(asked).toEqual(["openai/gpt-5.4"]);
		expect(statusMessages.at(-1)).toContain("Testing… failed (gpt-5.4, 1.2 s)");
		expect(statusMessages.at(-1)).toContain("The key is still saved: /login replaces it, /logout removes it");
		expect(statusMessages.at(-1)).not.toContain(KEY);
		// D-72: the test the person was shown did not pass.
		expect(counts()).toEqual(["relay.blocked:PROVIDER_CHECK_FAILED"]);
	});

	it("lets Esc skip a test still waiting for the provider, keeps the key and records nothing", async () => {
		const { host, statusMessages, overlays } = createCheckingHost();
		replies.push(() => new Promise<AssistantMessage>(() => {}));

		const result = new ProviderAuthFlows(host).loginProvider({ id: "openai", name: "OpenAI", authType: "api_key" });
		overlays[0]?.handleInput?.(`\x1b[200~${KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Testing gpt-5.4…"));

		overlays[0]?.handleInput?.("\x1b");

		const done = await result;
		expect(done).toMatchObject({ status: "success", providerId: "openai" });
		expect(done.status === "success" ? done.check : "no result").toBeUndefined();
		expect(statusMessages.at(-1)).toContain("Not tested: the test was skipped");
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: KEY });
		expect(existsSync(join(tempDir, PROVIDER_CHECKS_FILE))).toBe(false);
	});

	it("keeps the failing key when the person chooses another provider, and opens the provider list", async () => {
		const { host, statusMessages, overlays } = createCheckingHost();
		replies.push(refusedKey);

		const result = new ProviderAuthFlows(host).loginProvider({ id: "openai", name: "OpenAI", authType: "api_key" });
		overlays[0]?.handleInput?.(`\x1b[200~${KEY}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Choose another provider"));

		overlays[0]?.handleInput?.("\x1b[B");
		overlays[0]?.handleInput?.("\x1b[B");
		overlays[0]?.handleInput?.("\r");

		await vi.waitFor(() => expect(overlays).toHaveLength(2));
		expect(screen(overlays[1])).toContain("OpenAI");
		expect(statusMessages.at(-1)).toContain("The key is still saved; /logout removes it");
		expect(authStorage.get("openai")).toEqual({ type: "api_key", key: KEY });
		overlays[1]?.handleInput?.("\x1b");
		await expect(result).resolves.toEqual({ status: "cancelled" });
	});

	it("offers an API key after a subscription sign-in fails its test, and says the key keeps the sign-in", async () => {
		registerOAuthProvider({
			id: "openai-codex",
			name: "ChatGPT (test)",
			login: async () => ({ access: "test-access-token", refresh: "test-refresh", expires: Date.now() + 3_600_000 }),
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		const { host, overlays } = createCheckingHost();
		replies.push((model) =>
			answer(model, { content: [], stopReason: "error", errorMessage: "Provider usage limit reached (429)" }),
		);
		try {
			const result = new ProviderAuthFlows(host).loginProvider({
				id: "openai-codex",
				name: "ChatGPT",
				authType: "oauth",
			});
			await vi.waitFor(() => expect(screen(overlays[0])).toContain("Use an API key instead"));
			expect(asked).toHaveLength(1);
			expect(asked[0]).toMatch(/^openai-codex\//);
			expect(screen(overlays[0])).toContain("The ChatGPT sign-in is still saved; nothing was removed.");
			expect(screen(overlays[0])).toContain("Use an API key instead          keeps this sign-in");

			overlays[0]?.handleInput?.("\x1b[B");
			overlays[0]?.handleInput?.("\r");
			await vi.waitFor(() => expect(overlays).toHaveLength(2));
			expect(screen(overlays[1])).toContain("Enter API key:");
			expect(authStorage.get("openai-codex")).toMatchObject({ type: "oauth" });
			overlays[1]?.handleInput?.("\x1b");
			await expect(result).resolves.toEqual({ status: "cancelled" });
		} finally {
			unregisterOAuthProvider("openai-codex");
		}
	});

	it("refuses a Claude subscription token pasted as an Anthropic API key, with the fix, and saves nothing", async () => {
		const { host, overlays, errorMessages } = createCheckingHost();
		const result = new ProviderAuthFlows(host).loginProvider({
			id: "anthropic",
			name: "Anthropic",
			authType: "api_key",
		});
		overlays[0]?.handleInput?.(`\x1b[200~${["sk", "ant", "oat01", "test"].join("-")}\x1b[201~`);
		overlays[0]?.handleInput?.("\r");

		await expect(result).resolves.toEqual({ status: "failed" });
		expect(errorMessages).toEqual([`Failed to save API key for Anthropic: ${ANTHROPIC_SIGN_IN_REMOVED}`]);
		expect(asked).toEqual([]);
		expect(authStorage.get("anthropic")).toBeUndefined();
	});

	/* 0.6.103: Relay's Claude Pro/Max sign-in is removed. /login and first run never offer it, even when an extension
	   registers one, Anthropic's API key still is, and a direct start says why and never runs the sign-in. */
	it("no longer offers the Claude Pro/Max sign-in, keeps Anthropic's API key, and refuses a direct start", async () => {
		const login = vi.fn(async () => ({
			access: "test-access-token",
			refresh: "test-refresh",
			expires: Date.now() + 3_600_000,
		}));
		registerOAuthProvider({
			id: "anthropic",
			name: "Anthropic (test)",
			login,
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		const { host, overlays, errorMessages } = createCheckingHost();
		const flows = new ProviderAuthFlows(host);

		const options = flows.getLoginProviderOptions().map((option) => `${option.id}:${option.authType}`);
		expect(options).not.toContain("anthropic:oauth");
		expect(options).toContain("anthropic:api_key");
		expect(options).toContain("openai-codex:oauth");
		expect(getConnectProviderOptions(flows.getLoginProviderOptions()).map((option) => option.id)).not.toContain(
			"anthropic",
		);

		const login1 = flows.runLogin({ authType: "oauth" });
		expect(screen(overlays[0])).not.toContain("Anthropic (test)");
		overlays[0]?.handleInput?.("\x1b");
		await expect(login1).resolves.toEqual({ status: "cancelled" });

		const refused = await flows.loginProvider({ id: "anthropic", name: "Anthropic", authType: "oauth" });
		expect(refused).toEqual({ status: "failed" });
		expect(errorMessages).toEqual([ANTHROPIC_SIGN_IN_REMOVED]);
		expect(login).not.toHaveBeenCalled();
		expect(authStorage.get("anthropic")).toBeUndefined();
	});

	it("shows no such notice before another provider's sign-in", async () => {
		const login = vi.fn(async () => ({ access: "copilot-token", refresh: "r", expires: Date.now() + 3_600_000 }));
		registerOAuthProvider({
			id: "test-subscription",
			name: "Test subscription",
			login,
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		const { host } = createCheckingHost();
		try {
			const result = new ProviderAuthFlows(host).loginProvider({
				id: "test-subscription",
				name: "Test subscription",
				authType: "oauth",
			});
			await expect(result).resolves.toMatchObject({ status: "success" });
			expect(login).toHaveBeenCalledTimes(1);
		} finally {
			unregisterOAuthProvider("test-subscription");
		}
	});

	/* PROV-07 item 5: a sign-in that fails says so on its own dialog, not behind it, and names the API-key path there
	   (PLAN §8: "the API-key option is in the same list; the message names it"). */
	it("keeps a failed sign-in on its dialog, quotes the provider scrubbed, and offers an API key in the same place", async () => {
		registerOAuthProvider({
			id: "openai-codex",
			name: "ChatGPT (test)",
			login: async () => {
				throw new Error(`Token exchange failed (403): refresh_token=${KEY}`);
			},
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		const { host, overlays, errorMessages } = createCheckingHost();
		try {
			const result = new ProviderAuthFlows(host).loginProvider({
				id: "openai-codex",
				name: "ChatGPT",
				authType: "oauth",
			});
			await vi.waitFor(() => expect(screen(overlays[0])).toContain("Could not sign in to ChatGPT."));
			const failure = screen(overlays[0]);
			expect(failure).toContain("Token exchange failed (403)");
			expect(failure).not.toContain(KEY);
			expect(failure).toContain("An API key works instead");
			expect(failure).toContain("Use an API key instead");
			expect(errorMessages).toEqual([]);

			overlays[0]?.handleInput?.("\x1b[B");
			overlays[0]?.handleInput?.("\r");
			await vi.waitFor(() => expect(overlays).toHaveLength(2));
			expect(screen(overlays[1])).toContain("Enter API key:");
			expect(screen(overlays[1])).toContain(API_KEY_BILLING_NOTE);
			overlays[1]?.handleInput?.("\x1b");
			await expect(result).resolves.toEqual({ status: "cancelled" });
		} finally {
			unregisterOAuthProvider("openai-codex");
		}
	});

	it("closes a failed sign-in on Esc and still names the API-key path where the error lands", async () => {
		const counts = countInto(tempDir);
		registerOAuthProvider({
			id: "openai-codex",
			name: "ChatGPT (test)",
			login: async () => {
				throw new Error("The browser sign-in was denied.");
			},
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		const { host, overlays, errorMessages } = createCheckingHost();
		try {
			const result = new ProviderAuthFlows(host).loginProvider({
				id: "openai-codex",
				name: "ChatGPT",
				authType: "oauth",
			});
			await vi.waitFor(() => expect(screen(overlays[0])).toContain("Could not sign in to ChatGPT."));
			expect(screen(overlays[0])).toMatch(/Esc\S* close/);
			overlays[0]?.handleInput?.("\x1b");
			await expect(result).resolves.toEqual({ status: "failed" });
			expect(errorMessages).toEqual([
				"Could not sign in to ChatGPT: The browser sign-in was denied. An API key works instead: /login, then an API key.",
			]);
			expect(counts()).toEqual(["relay.blocked:CHATGPT_SIGNIN_FAILED"]);
		} finally {
			unregisterOAuthProvider("openai-codex");
		}
	});

	it("never tests a service key, which runs no model", async () => {
		const { host, overlays, checkProvider } = createCheckingHost();

		const result = new ProviderAuthFlows(host).loginProvider({
			id: SERPER_CREDENTIAL_ID,
			name: SERPER_CREDENTIAL_NAME,
			authType: "api_key",
			category: "service",
		});
		overlays[0]?.handleInput?.("\x1b[200~fake-serper-key-value\x1b[201~");
		overlays[0]?.handleInput?.("\r");

		await expect(result).resolves.toMatchObject({ status: "success", kind: "service" });
		expect(checkProvider).not.toHaveBeenCalled();
		expect(asked).toEqual([]);
	});
});
