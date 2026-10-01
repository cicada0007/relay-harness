/**
 * PROV-06: signing in where no browser can be used, device codes on the clipboard, and a new code on one key.
 *
 * No real sign-in, provider, clipboard or browser is reached: providers are registered stand-ins, the clipboard is a
 * stub the host passes, and opening a URL is mocked so a test that got it wrong would fail rather than open a page.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OAuthLoginCallbacks, registerOAuthProvider, unregisterOAuthProvider } from "@relay/ai/oauth";
import type { Component, OverlayHandle, TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_SIGN_IN_REMOVED } from "../src/core/anthropic-subscription.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import {
	API_KEY_BILLING_NOTE,
	noBrowserSubtitle,
	ProviderAuthFlows,
	type ProviderAuthFlowsHost,
} from "../src/modes/interactive/auth-flows.js";
import {
	type AuthSelectorProvider,
	OAuthSelectorComponent,
} from "../src/modes/interactive/components/oauth-selector.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import type { ClipboardTarget } from "../src/utils/clipboard.js";
import { copyDeviceCode, describeCodeCopy } from "../src/utils/device-code-clipboard.js";
import { describeNoBrowser, detectNoBrowser, isCiRun, type NoBrowser } from "../src/utils/headless.js";

const mocks = vi.hoisted(() => ({ openUrl: vi.fn(), copyToClipboard: vi.fn() }));

vi.mock("../src/utils/open-url.js", () => ({ openUrl: mocks.openUrl }));
// The login dialog's own copy-the-link key reaches this; nothing in these tests may write a real clipboard.
vi.mock("../src/utils/clipboard.js", () => ({ copyToClipboard: mocks.copyToClipboard }));

describe("knowing when no browser can be used", () => {
	it("reads an SSH session from any of the variables sshd sets", () => {
		expect(detectNoBrowser({ SSH_CONNECTION: "10.0.0.2 51000 10.0.0.1 22" }, "darwin")).toBe("ssh");
		expect(detectNoBrowser({ SSH_CLIENT: "10.0.0.2 51000 22" }, "linux")).toBe("ssh");
		expect(detectNoBrowser({ SSH_TTY: "/dev/pts/3", DISPLAY: ":0" }, "linux")).toBe("ssh");
		expect(detectNoBrowser({ MOSH_CONNECTION: "1" }, "darwin")).toBe("ssh");
	});

	it("reads a CI run, and a CI variable switched off as no CI", () => {
		expect(detectNoBrowser({ CI: "true" }, "darwin")).toBe("ci");
		expect(detectNoBrowser({ GITHUB_ACTIONS: "true" }, "win32")).toBe("ci");
		expect(detectNoBrowser({ CI: "false" }, "darwin")).toBeUndefined();
		expect(detectNoBrowser({ CI: "0" }, "darwin")).toBeUndefined();
		expect(isCiRun({ CI: "" })).toBe(false);
	});

	it("reads a Unix with no X or Wayland display as no browser, and not macOS, Windows or Termux", () => {
		expect(detectNoBrowser({}, "linux")).toBe("no-display");
		expect(detectNoBrowser({}, "freebsd")).toBe("no-display");
		expect(detectNoBrowser({ DISPLAY: ":0" }, "linux")).toBeUndefined();
		expect(detectNoBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBeUndefined();
		expect(detectNoBrowser({}, "darwin")).toBeUndefined();
		expect(detectNoBrowser({}, "win32")).toBeUndefined();
		expect(detectNoBrowser({ TERMUX_VERSION: "0.118" }, "android")).toBeUndefined();
	});

	it("takes an empty variable as unset, as a shell that cleared it leaves it", () => {
		expect(detectNoBrowser({ SSH_CONNECTION: "", SSH_TTY: "" }, "darwin")).toBeUndefined();
	});

	it("puts SSH before CI, since a person is at an SSH session", () => {
		expect(detectNoBrowser({ SSH_CONNECTION: "a b c d", CI: "1" }, "linux")).toBe("ssh");
	});

	it("says why in words, including when the person asked", () => {
		const reasons: NoBrowser[] = ["ssh", "ci", "no-display", "asked"];
		expect(reasons.map(describeNoBrowser)).toEqual([
			"This is an SSH session, so no browser opens here.",
			"This looks like a CI run, so no browser opens here.",
			"This machine has no display, so no browser opens here.",
			"You asked for a device-code sign-in.",
		]);
	});
});

describe("a device code on the clipboard", () => {
	it("copies for a person at a terminal, and says where it went", async () => {
		const copy = vi.fn(async (): Promise<ClipboardTarget> => "system");

		await expect(copyDeviceCode("ABCD-1234", { copy, interactive: true, env: {} })).resolves.toBe("system");
		expect(copy).toHaveBeenCalledWith("ABCD-1234");
		expect(describeCodeCopy("system")).toBe("Code copied to the clipboard.");
		expect(describeCodeCopy("terminal")).toBe("Code sent to your terminal's clipboard.");
	});

	it("never copies in a run nobody is watching: no terminal, or CI even at a terminal", async () => {
		const copy = vi.fn(async (): Promise<ClipboardTarget> => "system");

		await expect(copyDeviceCode("ABCD-1234", { copy, interactive: false, env: {} })).resolves.toBeUndefined();
		await expect(
			copyDeviceCode("ABCD-1234", { copy, interactive: true, env: { CI: "true" } }),
		).resolves.toBeUndefined();
		expect(copy).not.toHaveBeenCalled();
	});

	it("over SSH asks only the terminal, never the far machine's own clipboard", async () => {
		const copy = vi.fn(async (): Promise<ClipboardTarget> => "system");
		const copyViaTerminal = vi.fn(async (): Promise<ClipboardTarget> => "terminal");
		const env = { SSH_CONNECTION: "10.0.0.2 51000 10.0.0.1 22" };

		await expect(copyDeviceCode("ABCD-1234", { copy, copyViaTerminal, interactive: true, env })).resolves.toBe(
			"terminal",
		);
		expect(copyViaTerminal).toHaveBeenCalledWith("ABCD-1234");
		expect(copy).not.toHaveBeenCalled();
	});

	it("says nothing was copied when no clipboard answers, rather than failing the sign-in", async () => {
		const copy = vi.fn(async (): Promise<ClipboardTarget> => {
			throw new Error("Failed to copy to clipboard");
		});

		await expect(copyDeviceCode("ABCD-1234", { copy, interactive: true, env: {} })).resolves.toBeUndefined();
	});
});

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

const screen = (component: Component | undefined): string =>
	stripAnsi(component?.render(100).join("\n") ?? "").replace(/\s+/g, " ");

describe("signing in with no browser here", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	const registered: string[] = [];

	function register(provider: Parameters<typeof registerOAuthProvider>[0]): void {
		registerOAuthProvider(provider);
		registered.push(provider.id);
	}

	function createHost(options: { noBrowser?: NoBrowser; copy?: (code: string) => Promise<ClipboardTarget> } = {}) {
		const overlays: Component[] = [];
		const statusMessages: string[] = [];
		const errorMessages: string[] = [];
		const copied: string[] = [];
		const ui = {
			terminal: { columns: 100, rows: 40 },
			requestRender: vi.fn(),
			showOverlay: vi.fn((component: Component) => {
				overlays.push(component);
				return createOverlayHandle();
			}),
		} as unknown as TUI;
		const host: ProviderAuthFlowsHost = {
			ui,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			showStatus: (message) => statusMessages.push(message),
			showError: (message) => errorMessages.push(message),
			getAvailableModels: async () => [],
			...(options.noBrowser ? { noBrowser: options.noBrowser } : {}),
			...(options.copy
				? {
						copyDeviceCode: async (code: string) => {
							copied.push(code);
							return options.copy?.(code);
						},
					}
				: {}),
		};
		return { host, overlays, statusMessages, errorMessages, copied };
	}

	/** A device-code provider shaped like Copilot's: each ending asks for a new code, in order. */
	function registerDeviceProvider(
		id: string,
		endings: Array<{ reason: "expired" | "denied"; message: string }>,
		approved: Promise<void> = Promise.resolve(),
	) {
		const login = vi.fn(async (callbacks: OAuthLoginCallbacks) => {
			for (let attempt = 1; ; attempt++) {
				callbacks.onAuth({
					url: "https://device.example/activate",
					instructions: `Enter code: CODE-000${attempt}`,
				});
				const ending = endings[attempt - 1];
				if (!ending) {
					await approved;
					return { access: "device-access", refresh: "device-refresh", expires: Date.now() + 3_600_000 };
				}
				const again = (await callbacks.onDeviceCodeEnded?.(ending)) ?? false;
				if (callbacks.signal?.aborted) throw new Error("Login cancelled");
				if (!again) throw new Error(ending.message);
			}
		});
		register({
			id,
			name: id === "github-copilot" ? "GitHub Copilot" : "Test device sign-in",
			usesDeviceCode: true,
			login,
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		return login;
	}

	beforeAll(() => initTheme("dark"));

	beforeEach(() => {
		tempDir = join(tmpdir(), `relay-headless-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		writeFileSync(join(tempDir, "auth.json"), "{}");
		authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		mocks.openUrl.mockReset();
		mocks.copyToClipboard.mockReset();
	});

	afterEach(() => {
		for (const id of registered.splice(0)) unregisterOAuthProvider(id);
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("copies a device code as it appears, says so, and opens nothing on a machine with no browser", async () => {
		let approve = () => {};
		const approved = new Promise<void>((resolve) => {
			approve = resolve;
		});
		registerDeviceProvider("test-device", [], approved);
		const { host, overlays, copied } = createHost({ noBrowser: "ssh", copy: async () => "system" });

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "test-device",
			name: "Test device sign-in",
			authType: "oauth",
		});
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Code copied to the clipboard."));
		const shown = screen(overlays[0]);
		expect(shown).toContain("Device code sign-in");
		expect(shown).toContain("CODE-0001");
		expect(shown).toContain("Open the link below in a browser on any device, sign in, and enter the code.");
		expect(shown).toContain("Waiting for the code to be entered and approved");
		expect(copied).toEqual(["CODE-0001"]);

		approve();
		await expect(result).resolves.toMatchObject({ status: "success", providerId: "test-device" });
		expect(mocks.openUrl).not.toHaveBeenCalled();
	});

	it("says the copy went to the terminal when only the terminal was asked (SSH)", async () => {
		let approve = () => {};
		const approved = new Promise<void>((resolve) => {
			approve = resolve;
		});
		registerDeviceProvider("test-device", [], approved);
		const { host, overlays } = createHost({ noBrowser: "ssh", copy: async () => "terminal" });

		const result = new ProviderAuthFlows(host).loginProvider({ id: "test-device", name: "T", authType: "oauth" });
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Code sent to your terminal's clipboard."));
		approve();
		await result;
	});

	it("gets a new code on one key when the code expires, says what it asked for, and copies the new one", async () => {
		const login = registerDeviceProvider("github-copilot", [
			{ reason: "expired", message: "Device flow failed: expired_token: The device code has expired." },
		]);
		const { host, overlays, copied } = createHost({ copy: async () => "system" });

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "github-copilot",
			name: "GitHub Copilot",
			authType: "oauth",
		});
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("expired before it was approved"));
		const ended = screen(overlays[0]);
		expect(ended).toContain("The code CODE-0001 expired before it was approved.");
		expect(ended).toContain(
			"It asked GitHub to let Relay use your Copilot subscription on this machine. It reads your GitHub profile and nothing else.",
		);
		expect(ended).toContain("The device code has expired.");
		expect(ended).toMatch(/r new code/);

		overlays[0]?.handleInput?.("r");
		await expect(result).resolves.toMatchObject({ status: "success", providerId: "github-copilot" });
		expect(login).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(copied).toEqual(["CODE-0001", "CODE-0002"]));
	});

	it("gets a new code on Enter too, after a declined one", async () => {
		registerDeviceProvider("test-device", [{ reason: "denied", message: "Device flow failed: access_denied" }]);
		const { host, overlays } = createHost();

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "test-device",
			name: "Test device sign-in",
			authType: "oauth",
		});
		await vi.waitFor(() =>
			expect(screen(overlays[0])).toContain("The code CODE-0001 was declined on Test device sign-in's page."),
		);
		overlays[0]?.handleInput?.("\r");
		await expect(result).resolves.toMatchObject({ status: "success" });
	});

	it("stops the sign-in on Esc at an ended code, and saves nothing", async () => {
		registerDeviceProvider("test-device", [{ reason: "denied", message: "Device flow failed: access_denied" }]);
		const { host, overlays, errorMessages } = createHost();

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "test-device",
			name: "Test device sign-in",
			authType: "oauth",
		});
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("was declined"));
		overlays[0]?.handleInput?.("\x1b");
		await expect(result).resolves.toEqual({ status: "cancelled" });
		expect(authStorage.get("test-device")).toBeUndefined();
		expect(errorMessages).toEqual([]);
	});

	it("copies nothing when the host passes no clipboard", async () => {
		let approve = () => {};
		const approved = new Promise<void>((resolve) => {
			approve = resolve;
		});
		registerDeviceProvider("test-device", [], approved);
		const { host, overlays } = createHost({ noBrowser: "ci" });

		const result = new ProviderAuthFlows(host).loginProvider({ id: "test-device", name: "T", authType: "oauth" });
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("CODE-0001"));
		expect(screen(overlays[0])).not.toContain("clipboard");
		approve();
		await result;
		expect(mocks.copyToClipboard).not.toHaveBeenCalled();
	});

	/* A browser-only sign-in (ChatGPT) says before anything starts that it has no device code, and offers a key first. */
	function registerChatGpt() {
		const login = vi.fn(async (callbacks: OAuthLoginCallbacks) => {
			callbacks.onAuth({ url: "https://chatgpt.example/authorize?state=s", instructions: "Complete login." });
			return { access: "test-access-token", refresh: "test-refresh", expires: Date.now() + 3_600_000 };
		});
		register({
			id: "openai-codex",
			name: "ChatGPT (test)",
			usesCallbackServer: true,
			login,
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		return login;
	}

	it("says plainly that a browser-only sign-in has no device code, and leads to the masked API-key entry", async () => {
		const login = registerChatGpt();
		const { host, overlays } = createHost({ noBrowser: "ssh" });

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "openai-codex",
			name: "ChatGPT",
			authType: "oauth",
		});
		const offer = screen(overlays[0]);
		expect(offer).toContain("ChatGPT has no device-code sign-in");
		expect(offer).toContain(
			"This is an SSH session, so no browser opens here. ChatGPT signs in only through a browser.",
		);
		expect(offer).toContain(
			"An API key works without a browser. It bills your platform account, not a subscription.",
		);
		expect(offer).toContain("Use an API key");
		expect(offer).toContain("Sign in with a link");

		overlays[0]?.handleInput?.("\r");
		await vi.waitFor(() => expect(overlays).toHaveLength(2));
		expect(screen(overlays[1])).toContain("Enter API key:");
		expect(screen(overlays[1])).toContain(API_KEY_BILLING_NOTE);
		overlays[1]?.handleInput?.("\x1b");
		await expect(result).resolves.toEqual({ status: "cancelled" });
		expect(login).not.toHaveBeenCalled();
	});

	it("still runs the browser-only sign-in from a link when chosen, opening nothing here", async () => {
		const login = registerChatGpt();
		const { host, overlays } = createHost({ noBrowser: "asked" });

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "openai-codex",
			name: "ChatGPT",
			authType: "oauth",
		});
		expect(screen(overlays[0])).toContain("You asked for a device-code sign-in.");
		overlays[0]?.handleInput?.("\x1b[B");
		overlays[0]?.handleInput?.("\r");

		await expect(result).resolves.toMatchObject({ status: "success", providerId: "openai-codex" });
		expect(login).toHaveBeenCalledTimes(1);
		expect(mocks.openUrl).not.toHaveBeenCalled();
	});

	it("shows no such screen where a browser can be used", async () => {
		const login = registerChatGpt();
		const { host, overlays } = createHost();

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "openai-codex",
			name: "ChatGPT",
			authType: "oauth",
		});
		await expect(result).resolves.toMatchObject({ status: "success", providerId: "openai-codex" });
		expect(screen(overlays[0])).not.toContain("device-code");
		expect(login).toHaveBeenCalledTimes(1);
	});

	/* 0.6.103: Relay's Claude Pro/Max sign-in is removed. Registered and asked for anyway, it is refused before any screen. */
	it("refuses the removed Claude sign-in before any screen, with or without a browser", async () => {
		const login = vi.fn();
		register({
			id: "anthropic",
			name: "Anthropic (test)",
			usesCallbackServer: true,
			login,
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		for (const noBrowser of ["ssh", undefined] as const) {
			const { host, overlays, errorMessages } = createHost(noBrowser ? { noBrowser } : {});
			const result = await new ProviderAuthFlows(host).loginProvider({
				id: "anthropic",
				name: "Anthropic",
				authType: "oauth",
			});
			expect(result).toEqual({ status: "failed" });
			expect(overlays).toHaveLength(0);
			expect(errorMessages).toEqual([ANTHROPIC_SIGN_IN_REMOVED]);
		}
		expect(login).not.toHaveBeenCalled();
	});

	it("says the same of ChatGPT, whose sign-in here has no device endpoint", async () => {
		register({
			id: "openai-codex",
			name: "ChatGPT (test)",
			usesCallbackServer: true,
			login: vi.fn(),
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		const { host, overlays } = createHost({ noBrowser: "no-display" });

		const result = new ProviderAuthFlows(host).loginProvider({
			id: "openai-codex",
			name: "ChatGPT",
			authType: "oauth",
		});
		expect(screen(overlays[0])).toContain("ChatGPT has no device-code sign-in");
		overlays[0]?.handleInput?.("\x1b");
		await expect(result).resolves.toEqual({ status: "cancelled" });
	});

	it("puts device codes first in the provider list, and says why above it", async () => {
		const { host, overlays } = createHost({ noBrowser: "ssh" });

		const result = new ProviderAuthFlows(host).runLogin({ modelProvidersOnly: true });
		const list = screen(overlays[0]);
		expect(list).toContain(noBrowserSubtitle("ssh"));
		// The device code heads the list, before every key; the browser sign-ins come after the keys.
		expect(list.indexOf("GitHub Copilot")).toBeGreaterThan(-1);
		expect(list.indexOf("GitHub Copilot")).toBeLessThan(list.indexOf("api key"));
		expect(list).toContain("subscription, device code");
		overlays[0]?.handleInput?.("\x1b");
		await expect(result).resolves.toEqual({ status: "cancelled" });
	});
});

describe("the provider list, preferring device codes", () => {
	let tempDir: string;

	beforeAll(() => initTheme("dark"));

	beforeEach(() => {
		tempDir = join(tmpdir(), `relay-headless-list-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		writeFileSync(join(tempDir, "auth.json"), "{}");
	});

	afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

	const PROVIDERS: AuthSelectorProvider[] = [
		{ id: "anthropic", name: "Anthropic", authType: "oauth", signIn: "browser" },
		{ id: "anthropic", name: "Anthropic", authType: "api_key" },
		{ id: "github-copilot", name: "GitHub Copilot", authType: "oauth", signIn: "device-code" },
		{ id: "openai", name: "OpenAI", authType: "api_key" },
	];

	function rows(options: { preferDeviceCode?: boolean; groupByProvider?: boolean }): string[] {
		const storage = AuthStorage.create(join(tempDir, "auth.json"));
		const selector = new OAuthSelectorComponent(
			"login",
			storage,
			PROVIDERS,
			() => {},
			() => {},
			undefined,
			{
				getRows: () => 60,
				...options,
			},
		);
		return stripAnsi(selector.render(100).join("\n"))
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => /Anthropic|GitHub Copilot|OpenAI/.test(line) || /subscription|api key/.test(line));
	}

	it("orders a device code, then keys, then a browser sign-in, each saying which it is", () => {
		const text = rows({ preferDeviceCode: true }).join(" | ");

		expect(text.indexOf("GitHub Copilot")).toBeLessThan(text.indexOf("OpenAI"));
		expect(text.indexOf("OpenAI")).toBeLessThan(text.lastIndexOf("Anthropic"));
		expect(text).toContain("subscription, device code");
		expect(text).toContain("subscription, needs a browser");
	});

	it("says which way a grouped provider works without a browser", () => {
		const text = rows({ preferDeviceCode: true, groupByProvider: true }).join(" | ");

		expect(text.indexOf("GitHub Copilot")).toBeLessThan(text.indexOf("Anthropic"));
		expect(text).toContain("api key; its subscription needs a browser");
	});

	it("keeps the usual order and words where a browser can be used", () => {
		const text = rows({}).join(" | ");

		expect(text.indexOf("Anthropic")).toBeLessThan(text.indexOf("GitHub Copilot"));
		expect(text).not.toContain("device code");
	});
});
