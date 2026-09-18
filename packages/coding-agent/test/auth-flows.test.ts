import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Component, OverlayHandle, TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { ModelRegistry } from "../src/core/model-registry.js";
import { SERPER_CREDENTIAL_ID, SERPER_CREDENTIAL_NAME } from "../src/core/websearch-credential.js";
import {
	API_KEY_BILLING_NOTE,
	ProviderAuthFlows,
	type ProviderAuthFlowsHost,
} from "../src/modes/interactive/auth-flows.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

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
});
