/**
 * First run sets itself up (auto-setup.ts, 23 Nov 2026), end to end in the terminal: the Relay sign-in starts by itself
 * and opens the browser, and once it is approved the chat's AI is decided with no question: claude signed in, else
 * Relay's own models, else Connect AI as one list. The folder Relay started in needs to be no repository. The sign-ins
 * are stand-ins and relayevals.com is a fake that approves the code, so no provider and no site is called; settings,
 * policies and the Relay account live in a scratch agent folder.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Component, type OverlayHandle, setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { CLAUDE_PLAN_PROVIDER } from "../src/core/claude-plan/provider.js";
import type { FoundAi } from "../src/core/found-ai.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { ModelRegistry } from "../src/core/model-registry.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import {
	clearRelayAccount,
	loadRelayAccount,
	type RelayAccount,
	saveRelayAccount,
} from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { AgentConnectionModel } from "../src/modes/agent-connection/types.js";
import type { AuthenticationResult, ProviderLoginOptions } from "../src/modes/interactive/auth-flows.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import type { OnboardingMenuComponent } from "../src/modes/interactive/components/onboarding-menu.js";
import type { RelaySignInState } from "../src/modes/interactive/components/relay-sign-in.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import type { OnboardingAgentsPorts } from "../src/modes/interactive/onboarding-agents.js";
import { readRepo } from "../src/modes/interactive/onboarding-repo.js";
import { RelaySignInDriver } from "../src/modes/interactive/relay-sign-in-flow.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { countInto, stopCounting } from "./counts-helper.js";
import { createHarness, type Harness } from "./suite/harness.js";

/** The part of InteractiveMode first run touches, stood in for as ENG-4658's test does. */
interface FirstRunHost {
	runStartupOnboarding(): Promise<boolean>;
	shouldRunOnboarding(): boolean;
	ui: TUI;
	uiServices: { modelRegistry: ModelRegistry; settingsManager: SettingsManager };
	connectionConfiguredProviders: Set<string>;
	getCachedModelCandidates(): AgentConnectionModel[];
	getCurrentModel(): AgentConnectionModel | undefined;
	createAuthFlows(): {
		getLoginProviderOptions(): AuthSelectorProvider[];
		loginProvider(provider: AuthSelectorProvider): Promise<AuthenticationResult>;
		runLogin(options?: ProviderLoginOptions): Promise<AuthenticationResult>;
	};
	showFullPaneOverlay(component: Component, width: number): OverlayHandle;
	/** First run is drawn inline now (O03, canvas round 2); the stand-in takes the menu the same way. */
	showInlineFirstRun(component: Component, keep: () => boolean): Pick<OverlayHandle, "hide" | "focus">;
	showStatus(message: string): void;
	showError(message: string): void;
	ensureModelProviderConfigured(): Promise<boolean>;
	completeModelSelection(model: AgentConnectionModel): Promise<void>;
	createRelaySignInDriver(
		setState: (state: RelaySignInState) => void,
		onLinked: (account: RelayAccount) => void,
	): RelaySignInDriver;
	findFirstRunAi(claudePlanActive: boolean): Promise<FoundAi | undefined>;
	firstRunAgentsPorts(): Pick<OnboardingAgentsPorts, "relayModels">;
	useRelayModelsAtFirstRun(): Promise<void>;
	getCurrentCwd(): string;
	headerAgents: unknown[];
}

interface FakeResponse {
	status: number;
	body?: unknown;
}

/** relayevals.com, standing in: answers from a queue, and with `hold` a poll waits until the sign-in is stopped. */
function relayServer(responses: FakeResponse[], hold = false): DeviceLoginPorts {
	let clock = Date.parse("2026-09-25T12:00:00Z");
	return {
		fetch: (async () => {
			const next = responses.shift() ?? { status: 500 };
			return { status: next.status, headers: { get: () => null }, json: async () => next.body ?? {} };
		}) as unknown as typeof globalThis.fetch,
		sleep: (ms: number, signal?: AbortSignal) =>
			hold
				? new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
				: Promise.resolve().then(() => {
						clock += ms;
					}),
		now: () => clock,
		env: { RELAY_SERVER: "https://relay.test" },
	};
}

const CHALLENGE = { status: 200, body: { nonce: "nonce-value-long-enough" } };
const STARTED = {
	status: 200,
	body: {
		device_code: "dc",
		user_code: "RLAY-A1B2-C3D4",
		verification_uri: "https://relay.test/device",
		verification_uri_complete: "https://relay.test/device?code=RLAY-A1B2-C3D4",
		expires_in: 900,
		interval: 5,
	},
};
const GRANTED = {
	status: 200,
	body: { access_token: "cli-token", producer_id: "producer:abc", github_login: "octocat" },
};

interface Start {
	host: FirstRunHost;
	settings: SettingsManager;
	/** Resolves when this start's first run ends; stays pending while it is open. */
	run: Promise<boolean> | undefined;
	menu(): OnboardingMenuComponent;
	/** Everything the menu drew, every time it was drawn, so a screen that came and went is seen. */
	drawn: string[];
	statuses: string[];
	loginProvider: ReturnType<typeof vi.fn>;
	useRelayModels: ReturnType<typeof vi.fn>;
	/** The pages the Relay sign-in opened. */
	opened: string[];
}

interface StartOptions {
	/** A provider is already there, as a key in the environment would be. */
	modelReady?: boolean;
	/** What relayevals.com answers the sign-in with; `hold` keeps a poll waiting. */
	relay?: { responses?: FakeResponse[]; hold?: boolean };
	/** What looking at this computer finds (core/found-ai.ts). */
	found?: FoundAi;
	/** Whether Relay's models are on for the account once signed in. */
	relayModels?: "ready" | "off" | "needs-credits";
	/** The Claude plan route is on, so claude's sign-in can run the chat. */
	claudePlanRoute?: boolean;
}

/** The full suite runs this file under load: a screen can take longer than vi.waitFor's default 1 s to draw. */
const LOADED = { timeout: 10_000 };

describe("first run sets itself up: one sign-in in the browser, no questions after it", () => {
	const harnesses: Harness[] = [];
	let root: string;
	let agentDir: string;
	let projectDir: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		root = mkdtempSync(join(tmpdir(), "relay-first-run-"));
		agentDir = join(root, "agent");
		// The folder Relay started in is no repository: first run never needs one.
		projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		vi.stubEnv("RELAY_SIGN_IN_FIRST", "");
		// The banner's frames would take the first key (any key skips it); onboarding-menu.test.ts covers them.
		vi.stubEnv("RELAY_MOTION", "reduced");
	});

	afterEach(() => {
		stopCounting();
		vi.unstubAllEnvs();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		for (const harness of harnesses.splice(0)) harness.cleanup();
		rmSync(root, { recursive: true, force: true });
	});

	/** One start of `relay` on this machine: settings read afresh from the scratch agent folder, as a new process would. */
	async function start(options: StartOptions = {}): Promise<Start> {
		const harness = await createHarness();
		harnesses.push(harness);
		const model = harness.getModel() as AgentConnectionModel;
		const settings = SettingsManager.create(projectDir, agentDir);
		let menu: OnboardingMenuComponent | undefined;
		let current: AgentConnectionModel | undefined = options.modelReady ? model : undefined;
		const configured = new Set<string>(options.modelReady ? [model.provider] : []);
		const statuses: string[] = [];
		const drawn: string[] = [];
		const signIn = async (provider: AuthSelectorProvider): Promise<AuthenticationResult> => {
			configured.add(model.provider);
			current = model;
			return { status: "success", providerId: provider.id, providerName: provider.name, authType: "oauth" };
		};
		const loginProvider = vi.fn(signIn);
		const useRelayModels = vi.fn(async () => {
			configured.add(model.provider);
			current = model;
		});
		const host = Object.create(InteractiveMode.prototype) as FirstRunHost;
		host.ui = {
			terminal: { rows: 40 },
			requestRender: () => {
				if (menu) drawn.push(stripAnsi(menu.render(120).join("\n")).replace(/\s+/g, " "));
			},
		} as unknown as TUI;
		host.uiServices = { modelRegistry: harness.session.modelRegistry, settingsManager: settings };
		host.connectionConfiguredProviders = configured;
		host.headerAgents = [];
		host.getCachedModelCandidates = () => [model];
		host.getCurrentModel = () => current;
		host.getCurrentCwd = () => projectDir;
		host.createAuthFlows = () => ({
			getLoginProviderOptions: () => [
				...(options.claudePlanRoute
					? [{ id: CLAUDE_PLAN_PROVIDER, name: "Claude Pro/Max", authType: "external" as const }]
					: []),
				{ id: "openai-codex", name: "ChatGPT", authType: "oauth" },
				{ id: "github-copilot", name: "GitHub Copilot", authType: "oauth" },
				{ id: "openai", name: "OpenAI", authType: "api_key" },
			],
			loginProvider,
			runLogin: vi.fn(async () => ({ status: "cancelled" }) as AuthenticationResult),
		});
		host.showFullPaneOverlay = (component) => {
			menu = component as OnboardingMenuComponent;
			return {
				hide: vi.fn(),
				setHidden: vi.fn(),
				isHidden: () => false,
				focus: vi.fn(),
				unfocus: vi.fn(),
				isFocused: () => true,
			};
		};
		host.showInlineFirstRun = (component) => host.showFullPaneOverlay(component, 0);
		host.showStatus = (message) => statuses.push(message);
		host.showError = (message) => statuses.push(`error: ${message}`);
		host.ensureModelProviderConfigured = async () => true;
		host.completeModelSelection = async () => {};
		host.useRelayModelsAtFirstRun = useRelayModels;
		const pages: string[] = [];
		// The real driver against a stand-in server; the page is recorded rather than opened, and nothing is copied.
		host.createRelaySignInDriver = (setState, onLinked) =>
			new RelaySignInDriver({
				ports: relayServer(options.relay?.responses ?? [], options.relay?.hold),
				setState,
				openUrl: (url) => pages.push(url),
				onLinked,
			});
		host.findFirstRunAi = async () => options.found;
		host.firstRunAgentsPorts = () => ({ relayModels: async () => options.relayModels ?? "off" });
		const opened = host.shouldRunOnboarding();
		return {
			host,
			settings,
			run: opened ? host.runStartupOnboarding() : undefined,
			menu: () => {
				if (!menu) throw new Error("First run did not open.");
				return menu;
			},
			drawn,
			statuses,
			loginProvider,
			useRelayModels,
			opened: pages,
		};
	}

	const screen = (first: Start): string => stripAnsi(first.menu().render(120).join("\n")).replace(/\s+/g, " ");
	const savedStep = (): unknown =>
		existsSync(join(agentDir, "settings.json"))
			? JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).onboardingStep
			: undefined;
	const signInToRelay = () =>
		saveRelayAccount({
			server: "https://relay.test",
			producerId: "producer:abc",
			token: "cli-token",
			githubLogin: "octocat",
			linkedAt: "2026-09-25T12:00:00.000Z",
		});
	/** Whether any screen first run drew asked something: the AI picker, a model, a repo, the agents. */
	const asked = (first: Start): boolean =>
		first.drawn.some((frame) =>
			/Which AI should do the work\?|Connect AI|Connect agents|Pick a repo|Every AI provider|Found .* on this computer/u.test(
				frame,
			),
		);

	it("no AI connected and Relay's models on: the sign-in opens by itself, then no question, and the chat is ready", async () => {
		const counts = countInto(agentDir);
		const first = await start({ relay: { responses: [CHALLENGE, STARTED, GRANTED] }, relayModels: "ready" });
		expect(first.menu().getActiveStep()).toBe("relay");
		await expect(first.run).resolves.toBe(true);
		// The browser opened on the page with the code in it, with no way picked in the terminal.
		expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4"]);
		expect(loadRelayAccount()).toMatchObject({ githubLogin: "octocat" });
		expect(first.useRelayModels).toHaveBeenCalledTimes(1);
		expect(first.loginProvider).not.toHaveBeenCalled();
		expect(asked(first)).toBe(false);
		expect(first.drawn.some((frame) => frame.includes("✓ Signed in as octocat. Getting Relay ready…"))).toBe(true);
		expect(first.settings.getOnboardingShown()).toBe(true);
		expect(savedStep()).toBeUndefined();
		expect(counts().filter((count) => count.startsWith("relay.first_run"))).toEqual([
			"relay.first_run.step:RELAY",
			"relay.first_run.step:CONNECT",
			"relay.first_run.end:COMPLETED",
		]);
	});

	it("claude signed in: the chat runs on the Claude plan, with no question, even with Relay's models on", async () => {
		signInToRelay();
		const first = await start({
			found: { kind: "claude-plan", plan: "Max" },
			claudePlanRoute: true,
			relayModels: "ready",
		});
		await expect(first.run).resolves.toBe(true);
		expect(first.loginProvider).toHaveBeenCalledTimes(1);
		expect(first.loginProvider).toHaveBeenCalledWith(expect.objectContaining({ id: CLAUDE_PLAN_PROVIDER }));
		expect(first.useRelayModels).not.toHaveBeenCalled();
		expect(asked(first)).toBe(false);
		expect(first.opened).toEqual([]);
	});

	it("not in a repository: the chat opens anyway, and no first task is offered from the folder", async () => {
		signInToRelay();
		const first = await start({ relayModels: "ready" });
		await expect(first.run).resolves.toBe(true);
		expect(asked(first)).toBe(false);
		// The startup offers a first task only where readRepo finds one (interactive-mode.ts).
		await expect(readRepo(projectDir)).resolves.toBeUndefined();
	});

	it("nothing to use: the picker is the one choice, and picking from it finishes", async () => {
		signInToRelay();
		const first = await start({ relayModels: "off" });
		const menu = first.menu();
		await vi.waitFor(() => expect(screen(first)).toContain("Which AI should do the work?"), LOADED);
		// Relay's models are off for this account: no row for them. No "unconfigured", no "(Codex Subscription)".
		expect(screen(first)).not.toContain("Relay's models");
		expect(screen(first)).not.toContain("unconfigured");
		expect(screen(first)).toContain("enter choose · Esc decide later");
		expect(menu.getActiveStep()).toBe("connect");
		expect(menu.getConnectView()).toBe("list");
		expect(screen(first)).toContain("ChatGPT");
		expect(screen(first)).not.toContain("Found");
		menu.handleInput("\r"); // ChatGPT, the first row
		await expect(first.run).resolves.toBe(true);
		expect(first.loginProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "openai-codex" }));
		expect(first.settings.getOnboardingShown()).toBe(true);
	});

	it("an AI already set up here (a key in the environment) is used as it is", async () => {
		signInToRelay();
		const first = await start({ modelReady: true, relayModels: "ready" });
		// Signed in with a model ready: no first run at all.
		expect(first.run).toBeUndefined();
		// Not signed in yet: only the sign-in, then straight to the chat on that AI.
		clearRelayAccount();
		const second = await start({ modelReady: true, relay: { responses: [CHALLENGE, STARTED, GRANTED] } });
		await expect(second.run).resolves.toBe(true);
		expect(second.useRelayModels).not.toHaveBeenCalled();
		expect(second.loginProvider).not.toHaveBeenCalled();
		expect(asked(second)).toBe(false);
	});

	it("never skips signing in: Esc stops a wait and lists the ways in; Ctrl+C leaves it for next time", async () => {
		const counts = countInto(agentDir);
		const first = await start({ relay: { responses: [CHALLENGE, STARTED], hold: true } });
		const menu = first.menu();
		// Where a browser can open: "Approve the code RLAY-…"; where none can (CI=true, ssh, no display): "Open
		// relayevals.com/device on any device and approve the code RLAY-…". The release check runs with CI=true.
		await vi.waitFor(() => expect(screen(first)).toMatch(/approve the code RLAY-A1B2-C3D4/iu), LOADED);
		expect(screen(first)).toContain("Sign in with GitHub, Google or Agent ID.");
		expect(screen(first)).toMatch(/● Waiting for you… c copy link · (?:enter open again · )?esc cancel/u);
		expect(screen(first)).not.toContain("one click");
		menu.handleInput("\x1b"); // stops the wait
		await vi.waitFor(() => expect(screen(first)).toContain("Sign in to start. It's free."), LOADED);
		expect(menu.getActiveStep()).toBe("relay");
		expect(loadRelayAccount()).toBeUndefined();
		menu.handleInput("\x03");
		await expect(first.run).resolves.toBe(true);
		expect(first.statuses.at(-1)).toContain("Setup paused. It opens at the same step the next time");
		expect(savedStep()).toBe("relay");
		expect(counts().filter((count) => /first_run|ONBOARDING/u.test(count))).toEqual([
			"relay.first_run.step:RELAY",
			"relay.first_run.end:LEFT",
			"relay.blocked:ONBOARDING_LEFT",
		]);
	});

	it("Relay's models on with credits at first run: no picker at all, the chat starts ready on them (spec §4.3)", async () => {
		const first = await start({ relay: { responses: [CHALLENGE, STARTED, GRANTED] }, relayModels: "ready" });
		await expect(first.run).resolves.toBe(true);
		expect(first.useRelayModels).toHaveBeenCalledTimes(1);
		expect(first.drawn.some((frame) => frame.includes("Which AI should do the work?"))).toBe(false);
		expect(first.drawn.some((frame) => frame.includes("Relay's models"))).toBe(false);
		expect(asked(first)).toBe(false);
	});

	it("Relay's models on but no credits yet: the picker leads with them, and choosing them opens the chat", async () => {
		signInToRelay();
		const first = await start({ relayModels: "needs-credits" });
		const menu = first.menu();
		await vi.waitFor(() => expect(screen(first)).toContain("Which AI should do the work?"), LOADED);
		const text = screen(first);
		const relayAt = text.indexOf("Relay's models add credits: relay topup");
		expect(relayAt).toBeGreaterThan(-1);
		expect(relayAt).toBeLessThan(text.indexOf("ChatGPT your Plus or Pro plan"));
		expect(text.indexOf("ChatGPT your Plus or Pro plan")).toBeLessThan(text.indexOf("An API key"));
		expect(text.indexOf("An API key")).toBeLessThan(text.indexOf("Something else"));
		menu.handleInput("\r"); // Relay's models, the first row
		await expect(first.run).resolves.toBe(true);
		expect(first.loginProvider).not.toHaveBeenCalled();
		expect(first.settings.getOnboardingShown()).toBe(true);
	});

	it("says the first name the person gave when signed in, never the machine's id (spec §3.2)", async () => {
		const named = {
			status: 200,
			body: { access_token: "cli-token", producer_id: "producer:abc", display_name: "Sathwik R" },
		};
		const first = await start({ relay: { responses: [CHALLENGE, STARTED, named] }, relayModels: "ready" });
		await expect(first.run).resolves.toBe(true);
		expect(first.drawn.some((frame) => frame.includes("✓ Signed in as Sathwik. Getting Relay ready…"))).toBe(true);
		expect(first.drawn.join("\n")).not.toContain("producer:");
	});

	it("with no name at all, says only that the person is signed in", async () => {
		const unnamed = { status: 200, body: { access_token: "cli-token", producer_id: "producer:abc" } };
		const first = await start({ relay: { responses: [CHALLENGE, STARTED, unnamed] }, relayModels: "ready" });
		await expect(first.run).resolves.toBe(true);
		expect(first.drawn.some((frame) => frame.includes("✓ Signed in. Getting Relay ready…"))).toBe(true);
		expect(first.drawn.join("\n")).not.toContain("producer:");
	});
});
