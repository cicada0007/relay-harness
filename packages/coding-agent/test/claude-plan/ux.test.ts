/**
 * Where the Claude plan route shows itself, by default (RELAY_CLAUDE_PLAN unset): the /login row and its sign-in,
 * /logout, first run, the panel, `relay login claude` and the remap of saved Anthropic choices. With the opt-out
 * RELAY_CLAUDE_PLAN=0 each of these must look exactly as without the route; those tests compare against the same
 * screen with the route on, less the route.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetApiProviders } from "@relay/ai";
import { type Component, type OverlayHandle, setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runClaudePlanLoginCommand } from "../../src/cli/claude-plan-login.js";
import { runLoginCommand } from "../../src/cli/login-command.js";
import { APP_NAME } from "../../src/config.js";
import { AuthStorage, formatAuthSaveFailure } from "../../src/core/auth-storage.js";
import {
	CLAUDE_CODE_LOGOUT_QUESTION,
	CLAUDE_NOT_SIGNED_IN,
	CLAUDE_PLAN_CREDENTIAL,
	CLAUDE_PLAN_NOTICE,
	type ClaudePlanSignInResult,
	type signInToClaudePlan,
} from "../../src/core/claude-plan/auth.js";
import {
	CLAUDE_PLAN_LOGIN_COMMAND,
	CLAUDE_PLAN_LOGIN_LABEL,
	CLAUDE_PLAN_PROVIDER,
	forgetClaudePlanExecutable,
} from "../../src/core/claude-plan/provider.js";
import { remapAnthropicModelRef, remapSessionModel } from "../../src/core/claude-plan/remap.js";
import { KeybindingsManager } from "../../src/core/keybindings.js";
import { ModelRegistry } from "../../src/core/model-registry.js";
import type { ProviderCheck } from "../../src/core/provider-check.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { ProviderAuthFlows, type ProviderAuthFlowsHost } from "../../src/modes/interactive/auth-flows.js";
import {
	type AuthSelectorProvider,
	OAuthSelectorComponent,
} from "../../src/modes/interactive/components/oauth-selector.js";
import {
	ONBOARDING_CLAUDE_PLAN_ROW,
	OnboardingMenuComponent,
	onboardingConnectActions,
} from "../../src/modes/interactive/components/onboarding-menu.js";
import { initTheme } from "../../src/modes/interactive/theme/theme.js";
import { listProviders, ProviderSignIns, readSetup } from "../../src/panel/setup.js";
import type { PanelState } from "../../src/panel/state.js";

function overlayHandle(): OverlayHandle {
	return {
		hide: vi.fn(),
		setHidden: vi.fn(),
		isHidden: () => false,
		focus: vi.fn(),
		unfocus: vi.fn(),
		isFocused: () => true,
	};
}

function fakeTui(overlays: Component[]): TUI {
	return {
		terminal: { columns: 100, rows: 40 },
		requestRender: vi.fn(),
		showOverlay: vi.fn((component: Component) => {
			overlays.push(component);
			return overlayHandle();
		}),
	} as unknown as TUI;
}

const screen = (component: Component | undefined): string => stripAnsi(component?.render(100).join("\n") ?? "");
const ENTER = "\r";
const DOWN = "\x1b[B";
const ESC = "\x1b";

let dir: string;

beforeAll(() => {
	initTheme("dark");
});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "rl-cpux-"));
	setKeybindings(new KeybindingsManager());
	forgetClaudePlanExecutable();
	resetApiProviders();
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetApiProviders();
	rmSync(dir, { recursive: true, force: true });
});

/** On is the default (RELAY_CLAUDE_PLAN unset); off is the opt-out, RELAY_CLAUDE_PLAN=0. */
function flag(on: boolean): void {
	vi.stubEnv("RELAY_CLAUDE_PLAN", on ? undefined : "0");
}

function hostFor(authStorage: AuthStorage, extra: Partial<ProviderAuthFlowsHost> = {}) {
	const overlays: Component[] = [];
	const statusMessages: string[] = [];
	const errorMessages: string[] = [];
	const host: ProviderAuthFlowsHost = {
		ui: fakeTui(overlays),
		modelRegistry: ModelRegistry.inMemory(authStorage),
		showStatus: (message) => statusMessages.push(message),
		showError: (message) => errorMessages.push(message),
		getAvailableModels: async () => [],
		...extra,
	};
	return { host, overlays, statusMessages, errorMessages };
}

const rowKey = (option: AuthSelectorProvider) => `${option.id}:${option.authType}:${option.name}`;

const connected = (subscriptionType = "max", extra: Partial<ClaudePlanSignInResult> = {}): ClaudePlanSignInResult => ({
	kind: "connected",
	status: { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType },
	executable: { path: "/fake/claude", claudeCodeVersion: "2.1.286", source: "bundled" },
	signedInNow: false,
	installed: false,
	...extra,
});
const ok: ProviderCheck = {
	provider: CLAUDE_PLAN_PROVIDER,
	outcome: "ok",
	latencyMs: 300,
	checkedAt: new Date(0).toISOString(),
};

describe("/login", () => {
	it("with RELAY_CLAUDE_PLAN=0 lists exactly what it lists by default, less the Claude plan row", () => {
		flag(false);
		const off = new ProviderAuthFlows(hostFor(AuthStorage.inMemory()).host).getLoginProviderOptions();
		expect(off.some((option) => option.id === CLAUDE_PLAN_PROVIDER)).toBe(false);
		flag(true);
		const on = new ProviderAuthFlows(hostFor(AuthStorage.inMemory()).host).getLoginProviderOptions();
		expect(on.filter((option) => option.id !== CLAUDE_PLAN_PROVIDER).map(rowKey)).toEqual(off.map(rowKey));
	});

	it("offers 'Claude Pro/Max — sign in with your Claude account' right after the Anthropic API key row", () => {
		flag(true);
		const options = new ProviderAuthFlows(hostFor(AuthStorage.inMemory()).host).getLoginProviderOptions();
		const at = options.findIndex((option) => option.id === CLAUDE_PLAN_PROVIDER);
		expect(options[at]).toMatchObject({ name: CLAUDE_PLAN_LOGIN_LABEL, authType: "external" });
		expect(CLAUDE_PLAN_LOGIN_LABEL).toBe("Claude Pro/Max — sign in with your Claude account");
		expect(options[at - 1]).toMatchObject({ id: "anthropic", authType: "api_key" });
		// Never as an API-key row of its own.
		expect(options.filter((option) => option.id === CLAUDE_PLAN_PROVIDER)).toHaveLength(1);
		// Listed with the subscriptions when only those are asked for.
		const flows = new ProviderAuthFlows(hostFor(AuthStorage.inMemory()).host);
		expect(flows.getLoginProviderOptions("oauth").map((option) => option.id)).toContain(CLAUDE_PLAN_PROVIDER);
		expect(flows.getLoginProviderOptions("api_key").map((option) => option.id)).not.toContain(CLAUDE_PLAN_PROVIDER);
	});

	it("shows the row after Anthropic in the /login list itself, whatever else sorts between them", () => {
		const plan: AuthSelectorProvider = {
			id: CLAUDE_PLAN_PROVIDER,
			name: CLAUDE_PLAN_LOGIN_LABEL,
			authType: "external",
			signIn: "browser",
			listedAfter: { id: "anthropic", authType: "api_key" },
		};
		const selector = new OAuthSelectorComponent(
			"login",
			AuthStorage.inMemory(),
			[
				{ id: "cerebras", name: "Cerebras", authType: "api_key" },
				plan,
				{ id: "anthropic", name: "Anthropic", authType: "api_key" },
				{ id: "openai-codex", name: "ChatGPT", authType: "oauth" },
				{ id: "amazon-bedrock", name: "Amazon Bedrock", authType: "api_key" },
			],
			() => {},
			() => {},
			undefined,
			{ getRows: () => 60 },
		);
		const names = screen(selector)
			.split("\n")
			.map((line) => line.trim())
			.filter((line) =>
				/^(›\s*)?(ChatGPT|Amazon Bedrock|Anthropic|Claude Pro\/Max|Cerebras)/.test(line.replace(/^[>›▶]\s*/, "")),
			)
			.map((line) => line.replace(/^[>›▶]\s*/, "").split(/\s{2,}/)[0]);
		expect(names).toEqual(["ChatGPT", "Amazon Bedrock", "Anthropic", CLAUDE_PLAN_LOGIN_LABEL, "Cerebras"]);
	});

	function claudeHost(
		authStorage: AuthStorage,
		signIn: typeof signInToClaudePlan,
		checks: ProviderCheck[],
		extra: Partial<ProviderAuthFlowsHost> = {},
	) {
		const checkProvider = vi.fn(async () => checks.shift() ?? ok);
		const openSignInPage = vi.fn(async () => 0);
		const adoptClaudePlan = vi.fn(async () => ({ using: "Claude Sonnet 5.5" }));
		const made = hostFor(authStorage, {
			checkProvider,
			adoptClaudePlan,
			claudePlan: {
				agentDir: dir,
				executableOverride: () => undefined,
				npmCommand: () => undefined,
				runInTerminal: (run) => run(),
				signIn,
				openSignInPage,
			},
			...extra,
		});
		return { ...made, checkProvider, openSignInPage, adoptClaudePlan };
	}

	it("signs in in one step with no question, checks, switches the model and says it in one line", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			options.progress?.("Getting Claude ready (one-time, about 165 MB)…");
			options.progress?.("✓ Claude is ready.");
			options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			return connected("max", { installed: true });
		});
		const { host, overlays, statusMessages, checkProvider, adoptClaudePlan } = claudeHost(authStorage, signIn, [ok]);
		const flows = new ProviderAuthFlows(host);
		const row = flows.getLoginProviderOptions().find((option) => option.id === CLAUDE_PLAN_PROVIDER)!;

		// No key is pressed anywhere.
		await expect(flows.loginProvider(row)).resolves.toMatchObject({
			status: "success",
			providerId: CLAUDE_PLAN_PROVIDER,
			authType: "external",
			check: ok,
			message: "Signed in with your Claude Max plan. Using Claude Sonnet 5.5.",
		});
		expect(signIn).toHaveBeenCalledWith(expect.objectContaining({ agentDir: dir, authStorage }));
		expect(signIn.mock.calls[0]?.[0].runLogin).toBeTypeOf("function");
		expect(checkProvider).toHaveBeenCalledWith(CLAUDE_PLAN_PROVIDER, expect.anything());
		expect(adoptClaudePlan).toHaveBeenCalledTimes(1);
		expect(statusMessages).toEqual(["Signed in with your Claude Max plan. Using Claude Sonnet 5.5."]);
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toEqual(CLAUDE_PLAN_CREDENTIAL);
		// What the dialog said, in plain words: no Claude Code, SDK, runtime, npm or MCP.
		const shown = overlays.map((overlay) => screen(overlay)).join("\n");
		for (const word of ["Claude Code", "Agent SDK", "runtime", "npm", "MCP"]) expect(shown).not.toContain(word);
	});

	it("names the plan from Claude's own answer, and says nothing about a model that already runs", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			return connected("Claude Pro");
		});
		const { host, statusMessages } = claudeHost(authStorage, signIn, [ok], {
			adoptClaudePlan: async () => ({
				moved: "Saved model choices now use your Claude plan: default model: a -> b",
			}),
		});
		await expect(new ProviderAuthFlows(host).connectClaudePlanConfirmed()).resolves.toMatchObject({
			status: "success",
		});
		expect(statusMessages).toEqual([
			"Signed in with your Claude Pro plan.\nSaved model choices now use your Claude plan: default model: a -> b",
		]);
	});

	it("when the check finds Claude signed out, Enter opens the sign-in page and the check runs again", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			return connected();
		});
		const signedOut: ProviderCheck = { ...ok, outcome: "failed", error: CLAUDE_NOT_SIGNED_IN };
		const { host, overlays, openSignInPage } = claudeHost(authStorage, signIn, [signedOut, ok]);
		const result = new ProviderAuthFlows(host).connectClaudePlan();
		await vi.waitFor(() =>
			expect(screen(overlays[0])).toContain("Claude isn't signed in. Press Enter to open the sign-in page."),
		);
		expect(screen(overlays[0])).not.toContain("Use an API key");
		overlays[0]?.handleInput?.(ENTER);
		await expect(result).resolves.toMatchObject({ status: "success", check: ok });
		expect(openSignInPage).toHaveBeenCalledTimes(1);
	});

	it("keeps nothing noted when Claude stays signed out and the person says not now", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			return connected();
		});
		const signedOut: ProviderCheck = { ...ok, outcome: "failed", error: CLAUDE_NOT_SIGNED_IN };
		const { host, overlays, errorMessages, openSignInPage } = claudeHost(authStorage, signIn, [signedOut]);
		const result = new ProviderAuthFlows(host).connectClaudePlan();
		await vi.waitFor(() => expect(screen(overlays[0])).toContain(CLAUDE_NOT_SIGNED_IN));
		overlays[0]?.handleInput?.(DOWN);
		overlays[0]?.handleInput?.(ENTER);
		await expect(result).resolves.toEqual({ status: "failed" });
		expect(openSignInPage).not.toHaveBeenCalled();
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
		expect(errorMessages).toEqual(["Claude isn't signed in. /login, then Claude, opens the sign-in page."]);
	});

	it("says a failed sign-in in the dialog, where it is seen, and connects nothing", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const { ClaudePlanAuthError } = await import("../../src/core/claude-plan/auth.js");
		const signIn = vi.fn<typeof signInToClaudePlan>(async () => {
			throw new ClaudePlanAuthError("login_failed", "The Claude sign-in didn't finish. Try again.");
		});
		const { host, overlays, errorMessages, checkProvider } = claudeHost(authStorage, signIn, []);
		const result = new ProviderAuthFlows(host).connectClaudePlan();
		// /login's menu stays open over the chat, so the dialog itself says it (14 Oct 2026: it used to go unseen).
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Could not sign in to Claude Pro/Max."));
		const shown = screen(overlays[0]);
		expect(shown).toContain("The Claude sign-in didn't finish. Try again.");
		expect(shown).toContain("Try again");
		expect(shown).toContain("Use an API key instead");
		expect(shown).not.toContain("Use your Claude account");
		expect(errorMessages).toEqual([]);
		overlays[0]?.handleInput?.(ESC);
		await expect(result).resolves.toEqual({ status: "failed" });
		expect(errorMessages).toEqual(["The Claude sign-in didn't finish. Try again."]);
		expect(checkProvider).not.toHaveBeenCalled();
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("Try again runs the sign-in again from the dialog", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const { ClaudePlanAuthError } = await import("../../src/core/claude-plan/auth.js");
		const signIn = vi
			.fn<typeof signInToClaudePlan>()
			.mockRejectedValueOnce(new ClaudePlanAuthError("status_failed", "Claude didn't answer. Try again."))
			.mockImplementationOnce(async (options) => {
				options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
				return connected();
			});
		const { host, overlays } = claudeHost(authStorage, signIn, [ok]);
		const result = new ProviderAuthFlows(host).connectClaudePlan();
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("Claude didn't answer. Try again."));
		overlays[0]?.handleInput?.(ENTER);
		await expect(result).resolves.toMatchObject({ status: "success", providerId: CLAUDE_PLAN_PROVIDER });
		expect(signIn).toHaveBeenCalledTimes(2);
	});

	it("when Claude is signed in with an API key, first offers to sign it in with the Claude account", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const { ClaudePlanAuthError, CLAUDE_PLAN_SUBSCRIPTION_ONLY } = await import("../../src/core/claude-plan/auth.js");
		const refusal = `Claude on this computer is set up with an API key, not your Claude account. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`;
		const signIn = vi
			.fn<typeof signInToClaudePlan>()
			.mockRejectedValueOnce(new ClaudePlanAuthError("wrong_credential", refusal))
			.mockImplementationOnce(async (options) => {
				options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
				return connected("max", { signedInNow: true });
			});
		const { host, overlays, openSignInPage } = claudeHost(authStorage, signIn, [ok]);
		const result = new ProviderAuthFlows(host).connectClaudePlan();
		await vi.waitFor(() => expect(screen(overlays[0])).toContain("set up with an API key"));
		const shown = screen(overlays[0]);
		expect(shown.indexOf("Use your Claude account")).toBeGreaterThan(-1);
		expect(shown.indexOf("Use your Claude account")).toBeLessThan(shown.indexOf("Try again"));
		overlays[0]?.handleInput?.(ENTER);
		await expect(result).resolves.toMatchObject({
			status: "success",
			message: "Signed in with your Claude Max plan. Using Claude Sonnet 5.5.",
		});
		expect(openSignInPage).toHaveBeenCalledTimes(1);
		expect(signIn).toHaveBeenCalledTimes(2);
	});

	it("says a Claude sign-in that could not be saved works for this session only", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const saveFailure = new Error("EACCES: permission denied, open 'auth.json'");
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			return connected("max", { saveFailure });
		});
		const { host, statusMessages, errorMessages } = claudeHost(authStorage, signIn, [ok]);
		await expect(new ProviderAuthFlows(host).connectClaudePlan()).resolves.toMatchObject({ status: "success" });
		expect(statusMessages.at(-1)).toBe("Signed in with your Claude Max plan. Using Claude Sonnet 5.5.");
		expect(errorMessages).toEqual([formatAuthSaveFailure(saveFailure)]);
	});
});

describe("/logout", () => {
	async function logout(choice: "keep" | "sign-out") {
		flag(true);
		const authStorage = AuthStorage.inMemory({ [CLAUDE_PLAN_PROVIDER]: CLAUDE_PLAN_CREDENTIAL });
		const signOut = vi.fn(async () => ({ ok: true, message: "Signed out of Claude on this computer." }));
		const { host, overlays, statusMessages } = hostFor(authStorage, {
			claudePlan: {
				agentDir: dir,
				executableOverride: () => undefined,
				npmCommand: () => undefined,
				runInTerminal: (run) => run(),
				signOut,
			},
		});
		const result = new ProviderAuthFlows(host).runLogout();
		expect(screen(overlays[0])).toContain("Claude plan");
		overlays[0]?.handleInput?.(ENTER);
		await vi.waitFor(() => expect(overlays).toHaveLength(2));
		expect(screen(overlays[1])).toContain(CLAUDE_CODE_LOGOUT_QUESTION.slice(0, 50));
		if (choice === "sign-out") overlays[1]?.handleInput?.(DOWN);
		overlays[1]?.handleInput?.(ENTER);
		await expect(result).resolves.toBe(CLAUDE_PLAN_PROVIDER);
		return { authStorage, signOut, statusMessages };
	}

	it("removes only the marker and keeps Claude signed in unless asked", async () => {
		const { authStorage, signOut, statusMessages } = await logout("keep");
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
		expect(signOut).not.toHaveBeenCalled();
		expect(statusMessages.at(-1)).toBe(
			"Relay no longer uses your Claude account. You stay signed in to Claude on this computer.",
		);
	});

	it.skipIf(process.platform === "win32")("says when the sign-out could not be written", async () => {
		flag(true);
		const authDir = mkdtempSync(join(dir, "auth-"));
		const authPath = join(authDir, "auth.json");
		const authStorage = AuthStorage.create(authPath);
		expect(authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL })).toEqual({ saved: true });
		const { host, overlays, statusMessages, errorMessages } = hostFor(authStorage, {
			claudePlan: {
				agentDir: dir,
				executableOverride: () => undefined,
				npmCommand: () => undefined,
				runInTerminal: (run) => run(),
				signOut: vi.fn(async () => ({ ok: true, message: "" })),
			},
		});
		chmodSync(authDir, 0o500);
		try {
			const result = new ProviderAuthFlows(host).runLogout();
			overlays[0]?.handleInput?.(ENTER);
			await vi.waitFor(() => expect(overlays).toHaveLength(2));
			overlays[1]?.handleInput?.(ENTER);
			await expect(result).resolves.toBe(CLAUDE_PLAN_PROVIDER);
		} finally {
			chmodSync(authDir, 0o700);
		}
		expect(statusMessages.at(-1)).toBe(
			"Relay no longer uses your Claude account. You stay signed in to Claude on this computer.",
		);
		expect(errorMessages).toHaveLength(1);
		expect(errorMessages[0]).toMatch(
			/^Relay couldn't remove the saved sign-in: .+\. It's signed out for this session only, and comes back the next time Relay starts\.$/,
		);
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
		expect(JSON.parse(readFileSync(authPath, "utf-8"))).toHaveProperty(CLAUDE_PLAN_PROVIDER);
	});

	it("runs `claude auth logout` only after the person chose it", async () => {
		const { signOut, statusMessages } = await logout("sign-out");
		expect(signOut).toHaveBeenCalledTimes(1);
		expect(statusMessages.at(-1)).toBe("Signed out of Claude on this computer.");
	});
});

describe("first run", () => {
	it("keeps its rows with the route off, and leads with Claude Pro/Max with it on", () => {
		expect(onboardingConnectActions(false).map((action) => action.id)).toEqual(["api-key", "other"]);
		expect(onboardingConnectActions(true).map((action) => action.id)).toEqual(["claude-plan", "api-key", "other"]);
		// Named for what the person has, in plain words (the TUI craft spec §3.3, 25 Nov 2026).
		expect(onboardingConnectActions(true)[0]).toMatchObject({
			label: "Claude",
			detail: "your Pro or Max plan",
			first: true,
		});
		expect(onboardingConnectActions(true)[0]?.label).toBe(ONBOARDING_CLAUDE_PLAN_ROW.label);
	});

	function menu(onClaudePlan?: () => void): OnboardingMenuComponent {
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const built = new OnboardingMenuComponent({
			tui: { requestRender: () => {} } as unknown as TUI,
			authStorage,
			modelRegistry,
			connectOptions: [{ id: "openai-codex", name: "ChatGPT", authType: "oauth" }],
			allProviderOptions: [{ id: "openai-codex", name: "ChatGPT", authType: "oauth" }],
			recommendedModels: [],
			allAvailableModels: [],
			configuredProviders: new Set(),
			currentModel: undefined,
			initialStep: "connect",
			getRows: () => 40,
			requestRender: () => {},
			onSelectProvider: () => {},
			onApiKey: () => {},
			...(onClaudePlan ? { onClaudePlan } : {}),
			onSelectModel: () => {},
			onRelayAction: () => {},
			onBack: () => {},
			onCancel: () => {},
			onLeave: () => {},
		});
		// Nothing found on this computer: the short list.
		return built;
	}

	const rows = (text: string) =>
		text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) =>
				/^(›\s*)?(ChatGPT|An API key|Claude|Something else)(\s{2,}|$)/.test(line.replace(/^[>›▶]\s*/, "")),
			)
			.map((line) => line.replace(/^[>›▶]\s*/, "").split(/\s{2,}/)[0]);

	it("shows the same connect screen with the route off as before, and Claude Pro/Max first, selected, when given", () => {
		const before = rows(screen(menu()));
		expect(before).toEqual(["ChatGPT", "An API key", "Something else"]);
		const onClaudePlan = vi.fn();
		const withPlan = menu(onClaudePlan);
		expect(rows(screen(withPlan))).toEqual([
			ONBOARDING_CLAUDE_PLAN_ROW.label,
			"ChatGPT",
			"An API key",
			"Something else",
		]);
		// The main way in: Enter alone picks it.
		withPlan.handleInput(ENTER);
		expect(onClaudePlan).toHaveBeenCalledTimes(1);
	});
});

describe("the panel", () => {
	it("lists nothing new with RELAY_CLAUDE_PLAN=0", () => {
		const authStorage = AuthStorage.inMemory({ [CLAUDE_PLAN_PROVIDER]: CLAUDE_PLAN_CREDENTIAL });
		flag(false);
		const off = listProviders({ authStorage, modelRegistry: ModelRegistry.inMemory(authStorage) });
		expect(off.some((provider) => provider.id === CLAUDE_PLAN_PROVIDER)).toBe(false);
		flag(true);
		const on = listProviders({ authStorage, modelRegistry: ModelRegistry.inMemory(authStorage) });
		expect(on.filter((provider) => provider.id !== CLAUDE_PLAN_PROVIDER)).toEqual(off);
	});

	it("shows the route's status and the command to run, since it cannot open Claude's browser sign-in", () => {
		flag(true);
		const signedOut = AuthStorage.inMemory();
		const entry = listProviders({ authStorage: signedOut, modelRegistry: ModelRegistry.inMemory(signedOut) }).find(
			(provider) => provider.id === CLAUDE_PLAN_PROVIDER,
		);
		expect(entry).toEqual({
			id: CLAUDE_PLAN_PROVIDER,
			name: "Claude Pro/Max",
			connected: false,
			recommended: false,
			notice: `Not signed in. Run ${APP_NAME} login claude in a terminal to sign in with your Claude account. ${CLAUDE_PLAN_NOTICE}`,
			signInCommand: `${APP_NAME} login claude`,
		});
		const signedIn = AuthStorage.inMemory({ [CLAUDE_PLAN_PROVIDER]: CLAUDE_PLAN_CREDENTIAL });
		expect(
			listProviders({ authStorage: signedIn, modelRegistry: ModelRegistry.inMemory(signedIn) }).find(
				(provider) => provider.id === CLAUDE_PLAN_PROVIDER,
			),
		).toMatchObject({
			connected: true,
			via: "subscription",
			notice: expect.stringContaining("Signed in with your Claude account."),
			signInCommand: CLAUDE_PLAN_LOGIN_COMMAND,
		});
		expect(() => new ProviderSignIns(signedOut, () => {}).start(CLAUDE_PLAN_PROVIDER)).toThrow(
			CLAUDE_PLAN_LOGIN_COMMAND,
		);
	});

	it("reads the same setup with RELAY_CLAUDE_PLAN=0, and adds only the Claude plan entry by default", async () => {
		const authStorage = AuthStorage.inMemory();
		const services = (modelRegistry: ModelRegistry) => ({
			authStorage,
			modelRegistry,
			settingsManager: SettingsManager.inMemory(),
			state: { queues: async () => [] } as unknown as PanelState,
			accountPath: join(dir, "account.json"),
			env: {},
		});
		flag(false);
		const off = await readSetup(services(ModelRegistry.inMemory(authStorage)));
		flag(true);
		const on = await readSetup(services(ModelRegistry.inMemory(authStorage)));
		expect({ ...on, providers: on.providers.filter((provider) => provider.id !== CLAUDE_PLAN_PROVIDER) }).toEqual(
			off,
		);
	});
});

describe("relay login claude", () => {
	it("says the route is turned off with RELAY_CLAUDE_PLAN=0, and how to turn it back on", async () => {
		const errors: string[] = [];
		await expect(
			runLoginCommand(["claude"], {
				env: { RELAY_CLAUDE_PLAN: "0" },
				interactive: true,
				error: (line) => errors.push(line),
			}),
		).resolves.toBe(1);
		expect(errors).toEqual([
			"The Claude plan route is turned off on this machine (RELAY_CLAUDE_PLAN=0). Unset RELAY_CLAUDE_PLAN to use it.",
		]);
		// Any other argument is still refused, naming `relay login claude` as the way to connect a Claude plan.
		const refused: string[] = [];
		await expect(runLoginCommand(["anthropic"], { env: {}, error: (line) => refused.push(line) })).resolves.toBe(1);
		expect(refused[0]).toBe(
			`${APP_NAME} login does not know "anthropic". ${APP_NAME} login signs this machine in to your Relay account.`,
		);
		expect(refused.join("\n")).toContain(`${APP_NAME} login claude`);
	});

	it("runs the Claude plan sign-in by default, with RELAY_CLAUDE_PLAN unset", async () => {
		const claudePlanLogin = vi.fn(async () => 0);
		await expect(runLoginCommand(["claude"], { env: {}, interactive: false, claudePlanLogin })).resolves.toBe(0);
		expect(claudePlanLogin).toHaveBeenCalledWith(expect.objectContaining({ interactive: false }));
	});

	it("without a person at the terminal, uses an existing login and opens no browser", async () => {
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			expect(options.runLogin).toBeUndefined();
			return connected();
		});
		const logs: string[] = [];
		const code = await runClaudePlanLoginCommand({
			interactive: false,
			env: {},
			agentDir: dir,
			authStorage: AuthStorage.inMemory(),
			settings: { getClaudeExecutable: () => undefined, getNpmCommand: () => undefined },
			log: (line) => logs.push(line),
			error: (line) => logs.push(`error: ${line}`),
			signIn,
			checkConnection: async () => ok,
		});
		expect(code).toBe(0);
		expect(logs).toEqual([CLAUDE_PLAN_LOGIN_LABEL, "Signed in with your Claude Max plan."]);
	});

	it("signs in with no question, says the one-time download, and switches a missing default to Claude Sonnet 5.5", async () => {
		const logs: string[] = [];
		const settings = SettingsManager.inMemory();
		const authStorage = AuthStorage.inMemory();
		const code = await runClaudePlanLoginCommand({
			interactive: true,
			env: {},
			agentDir: dir,
			authStorage,
			settings,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			log: (line) => logs.push(line),
			error: (line) => logs.push(`error: ${line}`),
			signIn: async (options) => {
				options.progress?.("Getting Claude ready (one-time, about 165 MB)…");
				options.progress?.("✓ Claude is ready.");
				options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
				return connected("max", { installed: true });
			},
			checkConnection: async () => ok,
		});
		expect(code).toBe(0);
		expect(logs).toEqual([
			CLAUDE_PLAN_LOGIN_LABEL,
			"Getting Claude ready (one-time, about 165 MB)…",
			"✓ Claude is ready.",
			"Signed in with your Claude Max plan. Using Claude Sonnet 5.5.",
		]);
		expect(`${settings.getDefaultProvider()}/${settings.getDefaultModel()}`).toBe("claude-plan/claude-sonnet-5-5");
		for (const word of ["Claude Code", "Agent SDK", "runtime", "npm", "MCP"]) {
			expect(logs.join("\n")).not.toContain(word);
		}
	});

	it("says the one fix when the check finds Claude signed out", async () => {
		const errors: string[] = [];
		const code = await runClaudePlanLoginCommand({
			interactive: true,
			env: {},
			agentDir: dir,
			authStorage: AuthStorage.inMemory(),
			settings: { getClaudeExecutable: () => undefined, getNpmCommand: () => undefined },
			log: () => {},
			error: (line) => errors.push(line),
			signIn: async () => connected(),
			checkConnection: async () => ({ ...ok, outcome: "failed", error: CLAUDE_NOT_SIGNED_IN }),
		});
		expect(code).toBe(1);
		expect(errors).toEqual(["Claude isn't signed in. Run relay login claude again to open the sign-in page."]);
	});

	it("fails, saying why, when the sign-in could not be saved", async () => {
		const errors: string[] = [];
		const checkConnection = vi.fn(async () => ok);
		const code = await runClaudePlanLoginCommand({
			interactive: true,
			env: {},
			agentDir: dir,
			authStorage: AuthStorage.inMemory(),
			settings: { getClaudeExecutable: () => undefined, getNpmCommand: () => undefined },
			log: () => {},
			error: (line) => errors.push(line),
			signIn: async () =>
				connected("max", { saveFailure: new Error("EACCES: permission denied, open 'auth.json'") }),
			checkConnection,
		});
		expect(code).toBe(1);
		expect(errors).toEqual([
			`Relay couldn't save your sign-in: EACCES: permission denied, open 'auth.json'. Fix that, then run ${CLAUDE_PLAN_LOGIN_COMMAND} again.`,
		]);
		expect(checkConnection).not.toHaveBeenCalled();
	});
});

describe("moving saved Anthropic choices onto the route", () => {
	it("maps anthropic/<id> to claude-plan/<id> and nothing else", () => {
		expect(remapAnthropicModelRef("anthropic/claude-opus-5-5")).toBe("claude-plan/claude-opus-5-5");
		expect(remapAnthropicModelRef("openai/gpt-5.4")).toBeUndefined();
		expect(remapAnthropicModelRef("anthropic/")).toBeUndefined();
		expect(remapSessionModel({ provider: "anthropic", id: "claude-sonnet-5-5" })).toEqual({
			provider: CLAUDE_PLAN_PROVIDER,
			id: "claude-sonnet-5-5",
		});
		expect(remapSessionModel({ provider: "openai", id: "gpt-5.4" })).toBeUndefined();
	});
});
