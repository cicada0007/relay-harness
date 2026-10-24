/**
 * First run, end to end in the terminal (D-81, amended 24 Oct 2026; PROV-07, PROV-08): sign in to Relay first, with
 * four ways in and the choice on the page the browser opens; Connect AI offers the AI this computer already has in one
 * question, or three choices and Other…; the model is chosen for the person; no spend-cap question, the cap lands in
 * policies.json by itself; finishing and "not now" settle first run, and a start after the terminal closed opens on the
 * same step. With sign in first off (RELAY_SIGN_IN_FIRST=0), D-71's optional Relay account comes last. The sign-ins
 * are stand-ins and relayevals.com is a fake that approves the code, so no provider and no site is called; settings,
 * policies and the Relay account live in a scratch agent folder.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Component, type OverlayHandle, setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, VERSION } from "../src/config.js";
import { COUNTS_NOTICE } from "../src/core/counts/sender.js";
import type { FoundAi } from "../src/core/found-ai.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { ModelRegistry } from "../src/core/model-registry.js";
import { orgPolicyPath } from "../src/core/queue/policy.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { loadRelayAccount, type RelayAccount, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { AgentConnectionModel } from "../src/modes/agent-connection/types.js";
import type { AuthenticationResult, ProviderLoginOptions } from "../src/modes/interactive/auth-flows.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import type { OnboardingMenuComponent } from "../src/modes/interactive/components/onboarding-menu.js";
import type { RelaySignInState } from "../src/modes/interactive/components/relay-sign-in.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { firstRunPutOffLine } from "../src/modes/interactive/onboarding-steps.js";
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
	showStatus(message: string): void;
	showError(message: string): void;
	ensureModelProviderConfigured(): Promise<boolean>;
	completeModelSelection(model: AgentConnectionModel): Promise<void>;
	createRelaySignInDriver(
		setState: (state: RelaySignInState) => void,
		onLinked: (account: RelayAccount) => void,
	): RelaySignInDriver;
	findFirstRunAi(claudePlanActive: boolean): Promise<FoundAi | undefined>;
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
	statuses: string[];
	loginProvider: ReturnType<typeof vi.fn>;
	runLogin: ReturnType<typeof vi.fn>;
	/** The pages the Relay sign-in opened. */
	opened: string[];
}

describe("first run in the terminal: sign in first, Connect AI, the cap without a question", () => {
	const harnesses: Harness[] = [];
	let root: string;
	let agentDir: string;
	let projectDir: string;
	let previousAgentDir: string | undefined;
	let switchBefore: string | undefined;

	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		root = mkdtempSync(join(tmpdir(), "relay-first-run-"));
		agentDir = join(root, "agent");
		projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		switchBefore = process.env.RELAY_SIGN_IN_FIRST;
		delete process.env.RELAY_SIGN_IN_FIRST;
	});

	afterEach(() => {
		stopCounting();
		if (switchBefore === undefined) delete process.env.RELAY_SIGN_IN_FIRST;
		else process.env.RELAY_SIGN_IN_FIRST = switchBefore;
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		for (const harness of harnesses.splice(0)) harness.cleanup();
		rmSync(root, { recursive: true, force: true });
	});

	/**
	 * One start of `relay` on this machine: settings read afresh from the scratch agent folder, as a new process would.
	 * `signedIn` says whether a provider is already there, as it is after a sign-in that worked before a quit. `relay`
	 * is what relayevals.com answers the Relay account step's sign-in with.
	 */
	async function start(
		signedIn: boolean,
		relay: { responses?: FakeResponse[]; hold?: boolean } = {},
		countsNotice?: string,
		found?: FoundAi,
	): Promise<Start> {
		const harness = await createHarness();
		harnesses.push(harness);
		const model = harness.getModel() as AgentConnectionModel;
		const settings = SettingsManager.create(projectDir, agentDir);
		let menu: OnboardingMenuComponent | undefined;
		let current: AgentConnectionModel | undefined = signedIn ? model : undefined;
		const configured = new Set<string>(signedIn ? [model.provider] : []);
		const statuses: string[] = [];
		const signIn = async (): Promise<AuthenticationResult> => {
			configured.add(model.provider);
			current = model;
			return { status: "success", providerId: model.provider, providerName: "Faux", authType: "oauth" };
		};
		const loginProvider = vi.fn(signIn);
		const runLogin = vi.fn(signIn);
		const host = Object.create(InteractiveMode.prototype) as FirstRunHost;
		host.ui = { terminal: { rows: 40 }, requestRender: vi.fn() } as unknown as TUI;
		host.uiServices = { modelRegistry: harness.session.modelRegistry, settingsManager: settings };
		host.connectionConfiguredProviders = configured;
		host.getCachedModelCandidates = () => [model];
		host.getCurrentModel = () => current;
		host.createAuthFlows = () => ({
			getLoginProviderOptions: () => [
				{ id: "openai-codex", name: "ChatGPT", authType: "oauth" },
				{ id: "github-copilot", name: "GitHub Copilot", authType: "oauth" },
				{ id: "openai", name: "OpenAI", authType: "api_key" },
			],
			loginProvider,
			runLogin,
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
		host.showStatus = (message) => statuses.push(message);
		host.showError = (message) => statuses.push(`error: ${message}`);
		host.ensureModelProviderConfigured = async () => true;
		host.completeModelSelection = async () => {};
		const pages: string[] = [];
		// The real driver against a stand-in server; the page is recorded rather than opened, and nothing is copied.
		host.createRelaySignInDriver = (setState, onLinked) =>
			new RelaySignInDriver({
				ports: relayServer(relay.responses ?? [], relay.hold),
				setState,
				openUrl: (url) => pages.push(url),
				onLinked,
			});
		// What looking at this computer finds (core/found-ai.ts), stood in for: nothing unless the test says.
		host.findFirstRunAi = async () => found;
		// The anonymous counts' notice this start would show (D-72); InteractiveMode.run sets it before first run.
		(host as unknown as { firstRunCountsNotice?: string }).firstRunCountsNotice = countsNotice;
		const opened = host.shouldRunOnboarding();
		return {
			host,
			settings,
			run: opened ? host.runStartupOnboarding() : undefined,
			menu: () => {
				if (!menu) throw new Error("First run did not open.");
				return menu;
			},
			statuses,
			loginProvider,
			runLogin,
			opened: pages,
		};
	}

	const screen = (first: Start): string => stripAnsi(first.menu().render(120).join("\n")).replace(/\s+/g, " ");
	const savedStep = (): unknown =>
		existsSync(join(agentDir, "settings.json"))
			? JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).onboardingStep
			: undefined;
	const policy = () => JSON.parse(readFileSync(orgPolicyPath(agentDir), "utf8"));

	const signInToRelay = () =>
		saveRelayAccount({
			server: "https://relay.test",
			producerId: "producer:abc",
			token: "cli-token",
			githubLogin: "octocat",
			linkedAt: "2026-09-25T12:00:00.000Z",
		});

	/** Connect AI's short list, once looking at this computer found nothing. */
	async function shortList(first: Start): Promise<void> {
		await vi.waitFor(() => expect(first.menu().getConnectView()).toBe("list"));
	}

	describe("sign in first, the default", () => {
		it("opens with the welcome and four ways in, signs in through the fake site, then connects and ends", async () => {
			const first = await start(false, { responses: [CHALLENGE, STARTED, GRANTED] }, COUNTS_NOTICE);
			const menu = first.menu();
			expect(menu.getActiveStep()).toBe("relay");
			const flat = screen(first);
			expect(flat).toContain("Welcome to Relay. Sign in to start, free:");
			expect(flat).toContain(COUNTS_NOTICE);
			expect(flat).toContain("▶ 01 Relay account");
			expect(flat).toContain("· 02 Connect AI");
			for (const way of ["GitHub", "Google", "Agent ID", "email"]) expect(flat).toContain(way);
			expect(flat).not.toContain("spend cap");
			expect(savedStep()).toBe("relay");

			menu.handleInput("G"); // Google
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			// The browser opened the page with the code filled in and the choice on it, so the site shows Google first.
			expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4&provider=google"]);
			expect(loadRelayAccount()).toMatchObject({ githubLogin: "octocat" });
			expect(menu.isStepComplete("relay")).toBe(true);
			expect(first.statuses).toContain("Signed in to Relay as octocat.");

			await shortList(first);
			const connect = screen(first);
			expect(connect).toContain("Connect AI");
			expect(connect).not.toContain("Welcome to Relay");
			expect(connect).not.toContain(COUNTS_NOTICE);
			menu.handleInput("\r"); // ChatGPT, the first sign-in: its model is chosen for the person
			await expect(first.run).resolves.toBe(true);
			expect(first.loginProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "openai-codex" }));
			expect(first.settings.getOnboardingShown()).toBe(true);
			expect(savedStep()).toBeUndefined();
			// No question, and the cap is in policies.json.
			expect(policy()).toMatchObject({ maxUsdPerTask: 25, maxUsdPerDay: 100 });
		});

		it("asks one question when this computer already has an AI, and Enter uses it", async () => {
			signInToRelay();
			const first = await start(false, {}, undefined, { kind: "chatgpt", source: "codex" });
			const menu = first.menu();
			expect(menu.getActiveStep()).toBe("connect");
			await vi.waitFor(() => expect(screen(first)).toContain("Found ChatGPT (Codex) signed in on this computer."));
			expect(screen(first)).toContain("Enter use it o other AI");
			menu.handleInput("\r");
			await expect(first.run).resolves.toBe(true);
			expect(first.loginProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "openai-codex" }));
		});

		it("opens for a machine whose model is ready but not signed in, and uses its key with no sign-in", async () => {
			const first = await start(true, {}, undefined, {
				kind: "key",
				provider: "faux",
				providerName: "Faux",
				envVar: "FAUX_API_KEY",
			});
			// A key in the environment, but not signed in to Relay: first run opens on the sign-in, then finds the key.
			expect(first.run).toBeDefined();
			expect(first.menu().getActiveStep()).toBe("relay");
			first.menu().handleInput("\x1b");
			await vi.waitFor(() => expect(screen(first)).toContain("Found Faux in your environment (FAUX_API_KEY)."));
			first.menu().handleInput("\r");
			await expect(first.run).resolves.toBe(true);
			expect(first.loginProvider).not.toHaveBeenCalled();
			expect(first.runLogin).not.toHaveBeenCalled();
		});

		it("shows the other AIs on o: three choices and Other…", async () => {
			signInToRelay();
			const first = await start(false, {}, undefined, { kind: "claude-plan", plan: "Max" });
			const menu = first.menu();
			await vi.waitFor(() => expect(screen(first)).toContain("Found Claude Max signed in on this computer."));
			menu.handleInput("o");
			expect(menu.getConnectView()).toBe("list");
			const flat = screen(first);
			expect(flat.indexOf("API key")).toBeGreaterThan(flat.indexOf("GitHub Copilot"));
			expect(flat.indexOf("Other…")).toBeGreaterThan(flat.indexOf("API key"));
			expect(flat).not.toContain("Skip");
			first.menu().handleInput("\x03");
			await first.run;
		});

		it("goes on to Connect AI on Esc, before a sign-in and while one waits, and stops the wait", async () => {
			const first = await start(false, { responses: [CHALLENGE, STARTED], hold: true });
			const menu = first.menu();
			menu.handleInput("\r"); // GitHub
			await vi.waitFor(() => expect(screen(first)).toContain("Opened your browser · or use code RLAY-A1B2-C3D4"));
			menu.handleInput("\x1b"); // stops the wait
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			expect(menu.isStepComplete("relay")).toBe(false);
			expect(first.settings.getOnboardingShown()).toBe(false);
			// Back from Connect AI is the sign-in again; Esc there goes on.
			await shortList(first);
			menu.handleInput("\x1b[D");
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
			menu.handleInput("\x1b");
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			expect(loadRelayAccount()).toBeUndefined();
			menu.handleInput("\r"); // the first sign-in
			await expect(first.run).resolves.toBe(true);
			// Not signed in: the chat says the first task will ask again.
			expect(first.statuses.at(-1)).toBe(
				"Not signed in to Relay yet. You'll be asked again before your first task.",
			);
		});

		it("stays on the sign-in when relayevals.com cannot be reached, says so, and Try again uses the same way", async () => {
			const first = await start(false, {
				responses: [{ status: 503 }, CHALLENGE, STARTED, GRANTED],
			});
			const menu = first.menu();
			menu.handleInput("a"); // Agent ID
			await vi.waitFor(() => expect(screen(first)).toContain("Try again"));
			expect(screen(first)).toContain("Could not reach https://relay.test");
			expect(menu.getActiveStep()).toBe("relay");
			menu.handleInput("\r"); // Try again
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4&provider=agentid"]);
		});

		it("opens on the sign-in again when the terminal closed there, and on Connect AI once signed in since", async () => {
			const first = await start(false);
			first.menu().handleInput("\x03");
			await expect(first.run).resolves.toBe(true);
			expect(first.statuses.at(-1)).toContain("Setup paused. It opens at the same step the next time");
			expect(savedStep()).toBe("relay");
			expect((await start(false)).menu().getActiveStep()).toBe("relay");
			signInToRelay();
			expect((await start(false)).menu().getActiveStep()).toBe("connect");
		});

		it("is not shown at all to a machine signed in with a model ready", async () => {
			signInToRelay();
			expect((await start(true)).run).toBeUndefined();
		});

		it("keeps a cap somebody set, and settles on Esc (not now) with the cap set all the same", async () => {
			signInToRelay();
			writeFileSync(orgPolicyPath(agentDir), JSON.stringify({ version: 1, maxUsdPerTask: 5 }));
			const first = await start(false);
			await shortList(first);
			first.menu().handleInput("\x1b");
			await expect(first.run).resolves.toBe(true);
			expect(first.statuses.at(-1)).toBe(firstRunPutOffLine(false));
			expect(first.settings.getOnboardingShown()).toBe(true);
			expect(policy()).toMatchObject({ maxUsdPerTask: 5, maxUsdPerDay: 100 });
			expect((await start(false)).run).toBeUndefined();
		});

		it("opens the key providers, masked entry next, from the API-key row, and goes on as a sign-in does", async () => {
			signInToRelay();
			const first = await start(false);
			await shortList(first);
			const menu = first.menu();
			// Two sign-in rows (ChatGPT, GitHub Copilot), then the API-key row.
			for (let row = 0; row < 2; row++) menu.handleInput("\x1b[B");
			menu.handleInput("\r");
			await expect(first.run).resolves.toBe(true);
			expect(first.loginProvider).not.toHaveBeenCalled();
			expect(first.runLogin).toHaveBeenCalledWith(
				expect.objectContaining({ authType: "api_key", modelProvidersOnly: true }),
			);
		});
	});

	/* RELAY_SIGN_IN_FIRST=0: D-71 as it was. Connect AI first, the optional Relay account last ("Later"), and nothing
	   asked about a spend cap. */
	describe("sign in first off", () => {
		beforeEach(() => {
			process.env.RELAY_SIGN_IN_FIRST = "0";
		});

		it("opens on Connect AI with the welcome, then the optional Relay account, and Later ends first run", async () => {
			const first = await start(false, {}, COUNTS_NOTICE);
			const menu = first.menu();
			expect(menu.getActiveStep()).toBe("connect");
			await shortList(first);
			expect(screen(first)).toContain(`Welcome to Relay v${VERSION}`);
			expect(screen(first)).toContain(COUNTS_NOTICE);
			expect(screen(first)).toContain("· 02 Relay account");
			menu.handleInput("\r");
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
			expect(screen(first)).toContain("Sign in with GitHub now");
			menu.handleInput("\x1b[B");
			menu.handleInput("\r"); // Later
			await expect(first.run).resolves.toBe(true);
			expect(first.settings.getOnboardingShown()).toBe(true);
			expect(policy()).toMatchObject({ maxUsdPerTask: 25, maxUsdPerDay: 100 });
		});

		it("leaves a machine whose model is already set up out of first run, as before", async () => {
			expect((await start(true)).run).toBeUndefined();
		});

		it("signs in with GitHub when asked, with no choice of way on the page", async () => {
			const first = await start(false, { responses: [CHALLENGE, STARTED, GRANTED] });
			const menu = first.menu();
			await shortList(first);
			menu.handleInput("\r");
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
			menu.handleInput("\r"); // Sign in with GitHub now
			await expect(first.run).resolves.toBe(true);
			expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4"]);
			expect(loadRelayAccount()).toMatchObject({ githubLogin: "octocat" });
		});
	});

	describe("anonymous counts (D-72)", () => {
		it("counts each step reached once, and the end", async () => {
			const counts = countInto(agentDir);
			const first = await start(false, { responses: [CHALLENGE, STARTED, GRANTED] });
			first.menu().handleInput("\r"); // GitHub
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("connect"));
			await shortList(first);
			first.menu().handleInput("\r");
			await expect(first.run).resolves.toBe(true);
			expect(counts()).toEqual(
				expect.arrayContaining([
					"relay.first_run.step:RELAY",
					"relay.first_run.step:CONNECT",
					"relay.first_run.end:COMPLETED",
				]),
			);
			expect(counts().filter((count) => count.startsWith("relay.first_run.step"))).toEqual([
				"relay.first_run.step:RELAY",
				"relay.first_run.step:CONNECT",
			]);
		});

		it("leaving part-way is an end and a blocker; not now is too", async () => {
			const counts = countInto(agentDir);
			const first = await start(false);
			first.menu().handleInput("\x03");
			await expect(first.run).resolves.toBe(true);
			expect(counts()).toEqual([
				"relay.first_run.step:RELAY",
				"relay.first_run.end:LEFT",
				"relay.blocked:ONBOARDING_LEFT",
			]);
		});

		it("a provider that could not be connected is ONBOARDING_CONNECT_FAILED; the ChatGPT plan counts its own", async () => {
			signInToRelay();
			const counts = countInto(agentDir);
			const first = await start(false);
			await shortList(first);
			first.loginProvider.mockResolvedValueOnce({ status: "failed" });
			first.menu().handleInput("\r"); // ChatGPT, whose sign-in counts CHATGPT_SIGNIN_FAILED where it fails
			await vi.waitFor(() => expect(first.loginProvider).toHaveBeenCalledTimes(1));
			first.loginProvider.mockResolvedValueOnce({ status: "failed" });
			first.menu().handleInput("\x1b[B");
			first.menu().handleInput("\r"); // GitHub Copilot
			await vi.waitFor(() => expect(first.loginProvider).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => expect(counts()).toContain("relay.blocked:ONBOARDING_CONNECT_FAILED"));
			expect(counts()).toEqual(["relay.first_run.step:CONNECT", "relay.blocked:ONBOARDING_CONNECT_FAILED"]);
			first.menu().handleInput("\x03");
			await first.run;
		});

		it("shows the notice under the welcome, word for word, only on the first step", async () => {
			const first = await start(false, {}, COUNTS_NOTICE);
			expect(screen(first)).toContain(COUNTS_NOTICE);
			first.menu().handleInput("\x03");
			await first.run;
			signInToRelay();
			const later = await start(false, {}, undefined);
			expect(screen(later)).not.toContain(COUNTS_NOTICE);
			later.menu().handleInput("\x03");
			await later.run;
		});
	});
});
