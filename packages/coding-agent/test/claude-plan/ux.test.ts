/**
 * Where the Claude plan route shows itself, by default (RELAY_CLAUDE_PLAN unset): the /login row and its sign-in,
 * /logout, first run, the panel, `relay login claude` and the remap of saved Anthropic choices. With the opt-out
 * RELAY_CLAUDE_PLAN=0 each of these must look exactly as without the route; those tests compare against the same
 * screen with the route on, less the route.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetApiProviders } from "@relay/ai";
import { type Component, type OverlayHandle, setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runClaudePlanLoginCommand } from "../../src/cli/claude-plan-login.js";
import { runLoginCommand } from "../../src/cli/login-command.js";
import { APP_NAME } from "../../src/config.js";
import { AuthStorage } from "../../src/core/auth-storage.js";
import {
	CLAUDE_CODE_LOGOUT_QUESTION,
	CLAUDE_PLAN_CREDENTIAL,
	CLAUDE_PLAN_NOTICE,
	type signInToClaudePlan,
} from "../../src/core/claude-plan/auth.js";
import {
	CLAUDE_PLAN_LOGIN_COMMAND,
	CLAUDE_PLAN_LOGIN_LABEL,
	CLAUDE_PLAN_PROVIDER,
	forgetClaudePlanExecutable,
} from "../../src/core/claude-plan/provider.js";
import {
	CLAUDE_PLAN_REMAP_QUESTION,
	offerClaudePlanRemap,
	remapAnthropicModelRef,
	remapSessionModel,
} from "../../src/core/claude-plan/remap.js";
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
	ONBOARDING_CONNECT_ACTIONS,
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

describe("/login", () => {
	it("with RELAY_CLAUDE_PLAN=0 lists exactly what it lists by default, less the Claude plan row", () => {
		flag(false);
		const off = new ProviderAuthFlows(hostFor(AuthStorage.inMemory()).host).getLoginProviderOptions();
		expect(off.some((option) => option.id === CLAUDE_PLAN_PROVIDER)).toBe(false);
		flag(true);
		const on = new ProviderAuthFlows(hostFor(AuthStorage.inMemory()).host).getLoginProviderOptions();
		expect(on.filter((option) => option.id !== CLAUDE_PLAN_PROVIDER).map(rowKey)).toEqual(off.map(rowKey));
	});

	it("offers 'Claude plan (signs in through Claude Code)' right after the Anthropic API key row", () => {
		flag(true);
		const options = new ProviderAuthFlows(hostFor(AuthStorage.inMemory()).host).getLoginProviderOptions();
		const at = options.findIndex((option) => option.id === CLAUDE_PLAN_PROVIDER);
		expect(options[at]).toMatchObject({ name: CLAUDE_PLAN_LOGIN_LABEL, authType: "external" });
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
				/^(›\s*)?(ChatGPT|Amazon Bedrock|Anthropic|Claude plan|Cerebras)/.test(line.replace(/^[>›▶]\s*/, "")),
			)
			.map((line) => line.replace(/^[>›▶]\s*/, "").split(/\s{2,}/)[0]);
		expect(names).toEqual(["ChatGPT", "Amazon Bedrock", "Anthropic", CLAUDE_PLAN_LOGIN_LABEL, "Cerebras"]);
	});

	it("signs in: the notice, the question before using an existing login, then a check with no model call", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			const yes = await options.confirmExistingLogin({
				loggedIn: true,
				authMethod: "claude.ai",
				apiProvider: "firstParty",
				subscriptionType: "max",
			});
			if (!yes) return { kind: "declined", message: "declined" };
			options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			return {
				kind: "connected",
				status: { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" },
				executable: { path: "/fake/claude", claudeCodeVersion: "2.1.286", source: "bundled" },
				signedInNow: false,
			};
		});
		const check: ProviderCheck = {
			provider: CLAUDE_PLAN_PROVIDER,
			outcome: "ok",
			latencyMs: 300,
			checkedAt: new Date(0).toISOString(),
		};
		const checkProvider = vi.fn(async () => check);
		const runInTerminal = <T>(run: () => Promise<T>) => run();
		const { host, overlays, statusMessages } = hostFor(authStorage, {
			checkProvider,
			claudePlan: {
				agentDir: dir,
				executableOverride: () => "/fake/claude",
				npmCommand: () => undefined,
				runInTerminal,
				signIn,
			},
		});
		const flows = new ProviderAuthFlows(host);
		const row = flows.getLoginProviderOptions().find((option) => option.id === CLAUDE_PLAN_PROVIDER)!;
		const result = flows.loginProvider(row);

		expect(screen(overlays[0])).toContain(CLAUDE_PLAN_NOTICE.slice(0, 60));
		overlays[0]?.handleInput?.(ENTER);
		await vi.waitFor(() =>
			expect(screen(overlays[0])).toContain("Use your Claude Code sign-in (Max) for Claude models in Relay?"),
		);
		overlays[0]?.handleInput?.(ENTER);

		await expect(result).resolves.toMatchObject({
			status: "success",
			providerId: CLAUDE_PLAN_PROVIDER,
			authType: "external",
			check,
		});
		expect(signIn).toHaveBeenCalledWith(
			expect.objectContaining({ agentDir: dir, executableOverride: "/fake/claude", authStorage }),
		);
		expect(checkProvider).toHaveBeenCalledWith(CLAUDE_PLAN_PROVIDER, expect.anything());
		expect(statusMessages.at(-1)).toContain("Connected Claude plan through your Claude Code sign-in");
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toEqual(CLAUDE_PLAN_CREDENTIAL);
	});

	it("after the start-up yes, signs in with no second notice and uses an existing claude.ai login", async () => {
		flag(true);
		const authStorage = AuthStorage.inMemory();
		const asked: string[] = [];
		const signIn = vi.fn<typeof signInToClaudePlan>(async (options) => {
			const status = {
				loggedIn: true,
				authMethod: "claude.ai",
				apiProvider: "firstParty",
				subscriptionType: "pro",
			} as const;
			if (!(await options.confirmExistingLogin(status))) return { kind: "declined", message: "declined" };
			asked.push("adopted");
			options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			return {
				kind: "connected",
				status,
				executable: { path: "/fake/claude", claudeCodeVersion: "2.1.286", source: "bundled" },
				signedInNow: false,
			};
		});
		const check: ProviderCheck = {
			provider: CLAUDE_PLAN_PROVIDER,
			outcome: "ok",
			latencyMs: 200,
			checkedAt: new Date(0).toISOString(),
		};
		const { host, overlays } = hostFor(authStorage, {
			checkProvider: vi.fn(async () => check),
			claudePlan: {
				agentDir: dir,
				executableOverride: () => "/fake/claude",
				npmCommand: () => undefined,
				runInTerminal: (run) => run(),
				signIn,
			},
		});
		await expect(new ProviderAuthFlows(host).connectClaudePlanConfirmed()).resolves.toMatchObject({
			status: "success",
			providerId: CLAUDE_PLAN_PROVIDER,
		});
		// No key was pressed: neither the notice nor the adopt question waited for one.
		expect(asked).toEqual(["adopted"]);
		expect(overlays.map((overlay) => screen(overlay)).join("\n")).not.toContain("Use your Claude Code sign-in (Pro)");
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toEqual(CLAUDE_PLAN_CREDENTIAL);
	});

	it("connects nothing when the notice is declined", async () => {
		flag(true);
		const signIn = vi.fn();
		const { host, overlays } = hostFor(AuthStorage.inMemory(), {
			claudePlan: {
				agentDir: dir,
				executableOverride: () => undefined,
				npmCommand: () => undefined,
				runInTerminal: (run) => run(),
				signIn,
			},
		});
		const result = new ProviderAuthFlows(host).loginProvider({
			id: CLAUDE_PLAN_PROVIDER,
			name: CLAUDE_PLAN_LOGIN_LABEL,
			authType: "external",
		});
		overlays[0]?.handleInput?.(DOWN);
		overlays[0]?.handleInput?.(ENTER);
		await expect(result).resolves.toEqual({ status: "cancelled" });
		expect(signIn).not.toHaveBeenCalled();
	});
});

describe("/logout", () => {
	async function logout(choice: "keep" | "sign-out") {
		flag(true);
		const authStorage = AuthStorage.inMemory({ [CLAUDE_PLAN_PROVIDER]: CLAUDE_PLAN_CREDENTIAL });
		const signOut = vi.fn(async () => ({ ok: true, message: "Claude Code is signed out on this machine." }));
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

	it("removes only the marker and keeps Claude Code signed in unless asked", async () => {
		const { authStorage, signOut, statusMessages } = await logout("keep");
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
		expect(signOut).not.toHaveBeenCalled();
		expect(statusMessages.at(-1)).toContain("Claude Code stays signed in");
	});

	it("runs `claude auth logout` only after the person chose it", async () => {
		const { signOut, statusMessages } = await logout("sign-out");
		expect(signOut).toHaveBeenCalledTimes(1);
		expect(statusMessages.at(-1)).toBe("Claude Code is signed out on this machine.");
	});
});

describe("first run", () => {
	it("keeps its rows with the route off, and lists the Claude plan after the API-key row with it on", () => {
		expect(onboardingConnectActions(false)).toBe(ONBOARDING_CONNECT_ACTIONS);
		expect(onboardingConnectActions(true).map((action) => action.id)).toEqual(["api-key", "claude-plan", "skip"]);
		// A clear choice for people who pay for Claude Pro/Max.
		expect(onboardingConnectActions(true)[1]).toMatchObject({
			label: "Use your Claude Pro/Max plan",
			detail: "signs in through Claude Code",
		});
		expect(onboardingConnectActions(true)[1]?.label).toBe(ONBOARDING_CLAUDE_PLAN_ROW.label);
	});

	function menu(onClaudePlan?: () => void): OnboardingMenuComponent {
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		return new OnboardingMenuComponent({
			tui: { requestRender: () => {} } as unknown as TUI,
			authStorage,
			modelRegistry,
			connectOptions: [{ id: "openai-codex", name: "ChatGPT", authType: "oauth" }],
			allProviderOptions: [{ id: "openai-codex", name: "ChatGPT", authType: "oauth" }],
			recommendedModels: [],
			allAvailableModels: [],
			configuredProviders: new Set(),
			currentModel: undefined,
			readySummary: { rows: [] },
			initialStep: "connect",
			getRows: () => 40,
			requestRender: () => {},
			onSelectProvider: () => {},
			onApiKey: () => {},
			onSkip: () => {},
			...(onClaudePlan ? { onClaudePlan } : {}),
			onSelectModel: () => {},
			onSpendCap: () => {},
			onRelayAction: () => {},
			onReadyChoice: () => {},
			onBack: () => {},
			onCancel: () => {},
			onLeave: () => {},
		});
	}

	const rows = (text: string) =>
		text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) =>
				/^(›\s*)?(ChatGPT|API key|Claude plan|Use your Claude Pro\/Max plan|Skip)\b/.test(
					line.replace(/^[>›▶]\s*/, ""),
				),
			)
			.map((line) => line.replace(/^[>›▶]\s*/, "").split(/\s{2,}/)[0]);

	it("shows the same connect screen with the route off as before, and the Claude plan row only when given", () => {
		const before = rows(screen(menu()));
		expect(before).toEqual(["ChatGPT", "API key", "Skip"]);
		const onClaudePlan = vi.fn();
		const withPlan = menu(onClaudePlan);
		expect(rows(screen(withPlan))).toEqual(["ChatGPT", "API key", ONBOARDING_CLAUDE_PLAN_ROW.label, "Skip"]);
		withPlan.handleInput(DOWN);
		withPlan.handleInput(DOWN);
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

	it("shows the route's status and the command to run, since it cannot run Claude Code's sign-in", () => {
		flag(true);
		const signedOut = AuthStorage.inMemory();
		const entry = listProviders({ authStorage: signedOut, modelRegistry: ModelRegistry.inMemory(signedOut) }).find(
			(provider) => provider.id === CLAUDE_PLAN_PROVIDER,
		);
		expect(entry).toEqual({
			id: CLAUDE_PLAN_PROVIDER,
			name: "Claude plan",
			connected: false,
			recommended: false,
			notice: `Not signed in. The panel cannot run Claude Code's browser sign-in: run ${APP_NAME} login claude in a terminal. ${CLAUDE_PLAN_NOTICE}`,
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
			notice: expect.stringContaining("Connected through your Claude Code sign-in."),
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
		// Any other argument is still refused.
		await expect(runLoginCommand(["anthropic"], { env: {} })).rejects.toThrow(`Usage: ${APP_NAME} login`);
	});

	it("runs the Claude plan sign-in by default, with RELAY_CLAUDE_PLAN unset", async () => {
		const claudePlanLogin = vi.fn(async () => 0);
		await expect(runLoginCommand(["claude"], { env: {}, interactive: false, claudePlanLogin })).resolves.toBe(0);
		expect(claudePlanLogin).toHaveBeenCalledWith(expect.objectContaining({ interactive: false }));
	});

	it("needs a person at the terminal", async () => {
		const errors: string[] = [];
		const code = await runClaudePlanLoginCommand({
			interactive: false,
			env: { RELAY_CLAUDE_PLAN: "1" },
			agentDir: dir,
			error: (line) => errors.push(line),
		});
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("needs a person at a terminal");
	});

	it("asks before using an existing login, then checks the connection", async () => {
		const logs: string[] = [];
		const asked: string[] = [];
		const code = await runClaudePlanLoginCommand({
			interactive: true,
			env: { RELAY_CLAUDE_PLAN: "1" },
			agentDir: dir,
			authStorage: AuthStorage.inMemory(),
			settings: { getClaudeExecutable: () => "/fake/claude", getNpmCommand: () => undefined },
			ask: async (question) => {
				asked.push(question);
				return true;
			},
			log: (line) => logs.push(line),
			error: (line) => logs.push(`error: ${line}`),
			signIn: async (options) => {
				await options.confirmExistingLogin({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" });
				return {
					kind: "connected",
					status: { loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" },
					executable: { path: "/fake/claude", claudeCodeVersion: "2.1.286", source: "override" },
					signedInNow: false,
				};
			},
			checkConnection: async () => ({
				provider: CLAUDE_PLAN_PROVIDER,
				outcome: "ok",
				latencyMs: 250,
				checkedAt: new Date(0).toISOString(),
			}),
		});
		expect(code).toBe(0);
		expect(asked).toEqual([
			"Use your Claude Code sign-in (Pro) for Claude models in Relay? It is shared with your Claude Code.",
		]);
		expect(logs[0]).toBe(CLAUDE_PLAN_LOGIN_LABEL);
		expect(logs.at(-1)).toContain("no model was asked");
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

	function settings(): SettingsManager {
		return SettingsManager.inMemory({
			defaultProvider: "anthropic",
			defaultModel: "claude-opus-5-5",
			models: { tiers: { decider: "anthropic/claude-opus-5-5", fast: "openai/gpt-5.4-mini" } },
		});
	}

	it("asks first, at a terminal only, and remaps the default model and the tier pins on yes", async () => {
		const ask = vi.fn(async () => true);
		const base = { usedRemovedSignIn: true, routeActive: true, claudeCodeSignedIn: async () => true, ask };
		const quiet = settings();
		await expect(offerClaudePlanRemap({ ...base, interactive: false, settings: quiet })).resolves.toEqual({
			kind: "skipped",
			reason: "not_interactive",
		});
		expect(ask).not.toHaveBeenCalled();
		expect(quiet.getDefaultProvider()).toBe("anthropic");

		const declined = settings();
		await expect(
			offerClaudePlanRemap({ ...base, interactive: true, settings: declined, ask: async () => false }),
		).resolves.toEqual({ kind: "declined" });
		expect(declined.getDefaultProvider()).toBe("anthropic");

		const remapped = settings();
		await expect(offerClaudePlanRemap({ ...base, interactive: true, settings: remapped })).resolves.toEqual({
			kind: "remapped",
			changes: [
				"default model: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5",
				"decider tier: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5",
			],
		});
		expect(ask).toHaveBeenCalledWith(CLAUDE_PLAN_REMAP_QUESTION, expect.any(Array));
		expect(remapped.getDefaultProvider()).toBe(CLAUDE_PLAN_PROVIDER);
		expect(remapped.getDefaultModel()).toBe("claude-opus-5-5");
		expect(remapped.getModelsSettings().tiers).toEqual({
			decider: "claude-plan/claude-opus-5-5",
			fast: "openai/gpt-5.4-mini",
		});
	});

	it("never remaps when the machine did not use the old sign-in, the route is off, or Claude Code is signed out", async () => {
		const ask = vi.fn(async () => true);
		const base = {
			usedRemovedSignIn: true,
			interactive: true,
			routeActive: true,
			claudeCodeSignedIn: async () => true,
			ask,
		};
		await expect(offerClaudePlanRemap({ ...base, usedRemovedSignIn: false, settings: settings() })).resolves.toEqual({
			kind: "skipped",
			reason: "not_used",
		});
		await expect(offerClaudePlanRemap({ ...base, routeActive: false, settings: settings() })).resolves.toEqual({
			kind: "skipped",
			reason: "route_off",
		});
		await expect(
			offerClaudePlanRemap({ ...base, claudeCodeSignedIn: async () => false, settings: settings() }),
		).resolves.toEqual({ kind: "skipped", reason: "not_signed_in" });
		await expect(offerClaudePlanRemap({ ...base, settings: SettingsManager.inMemory() })).resolves.toEqual({
			kind: "skipped",
			reason: "nothing_to_change",
		});
		expect(ask).not.toHaveBeenCalled();
	});
});
