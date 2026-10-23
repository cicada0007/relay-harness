/**
 * First run, end to end in the terminal (PROV-07 items 2, 6 and 7, PROV-08 item 8): the steps are remembered as they
 * open, so a start after the terminal closed opens on the same one; finishing, Skip and "not now" settle it for good;
 * the spend cap lands in policies.json; the API-key row opens the key providers; the optional Relay account step is
 * shown only to a machine not signed in to Relay, and Esc always goes on from it. The sign-ins are stand-ins, so no
 * provider and no relayevals.com is called, and settings, policies and the Relay account live in a scratch agent folder.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Component, type OverlayHandle, setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, VERSION } from "../src/config.js";
import { COUNTS_NOTICE } from "../src/core/counts/sender.js";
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
import type { OnboardingStep } from "../src/modes/interactive/onboarding-steps.js";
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

describe("first run in the terminal: resume, settle, spend cap", () => {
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
		projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
	});

	afterEach(() => {
		stopCounting();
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

	/** Walks a fresh first run forward to `step`, as a person would. */
	async function walkTo(first: Start, step: OnboardingStep): Promise<void> {
		const menu = first.menu();
		if (step === "connect") return;
		menu.handleInput("\r"); // the first sign-in, Anthropic
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("choose"));
		if (step === "choose") return;
		menu.handleInput("\r"); // the first model
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("cap"));
		await vi.waitFor(() => expect(screen(first)).toContain("Spend cap: $25 per task, $100 per day"));
		if (step === "cap") return;
		menu.handleInput("\r"); // the cap shown
		// This machine is not signed in to Relay, so the optional Relay account step comes before the last screen.
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
		if (step === "relay") return;
		skipRelay(first);
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("ready"));
	}

	/** "Later", the second choice on the Relay account step. */
	function skipRelay(first: Start): void {
		first.menu().handleInput("\x1b[B");
		first.menu().handleInput("\r");
	}

	const signInToRelay = () =>
		saveRelayAccount({
			server: "https://relay.test",
			producerId: "producer:abc",
			token: "cli-token",
			githubLogin: "octocat",
			linkedAt: "2026-09-25T12:00:00.000Z",
		});

	it.each(["connect", "choose", "cap", "relay", "ready"] as const)(
		"opens on %s again at the next start when the terminal closed there",
		async (step) => {
			const first = await start(false);
			expect(first.run).toBeDefined();
			await walkTo(first, step);
			await first.settings.flush();
			expect(savedStep()).toBe(step);
			// The terminal closes: this start never settles, so nothing marks first run as shown.
			expect(first.settings.getOnboardingShown()).toBe(false);

			const next = await start(step !== "connect");
			expect(next.run).toBeDefined();
			expect(next.menu().getActiveStep()).toBe(step);
		},
	);

	it("shows the cap an earlier start saved when it resumes on the last screen", async () => {
		const first = await start(false);
		await walkTo(first, "ready");
		await first.settings.flush();

		const next = await start(true);
		expect(next.menu().getActiveStep()).toBe("ready");
		await vi.waitFor(() => expect(screen(next)).toContain("spend cap $25 per task, $100 per day"));
		next.menu().handleInput("\r"); // Start coding
		await expect(next.run).resolves.toBe(true);
		expect(next.settings.getOnboardingShown()).toBe(true);
		expect(savedStep()).toBeUndefined();
	});

	it("leaves first run part-way on the interrupt key, and opens it at the same step next time", async () => {
		const first = await start(false);
		await walkTo(first, "choose");
		first.menu().handleInput("\x03");
		await expect(first.run).resolves.toBe(true);
		expect(first.statuses.at(-1)).toContain("Setup paused. It opens at the same step the next time");
		expect(first.settings.getOnboardingShown()).toBe(false);
		expect(savedStep()).toBe("choose");

		const next = await start(true);
		expect(next.menu().getActiveStep()).toBe("choose");
	});

	it("settles first run on Esc (not now): never shown again, and nothing left to resume", async () => {
		const first = await start(false);
		await walkTo(first, "choose");
		first.menu().handleInput("\x1b");
		await expect(first.run).resolves.toBe(true);
		expect(first.statuses.at(-1)).toContain("Setup put off. /login signs in to a model provider");
		expect(first.settings.getOnboardingShown()).toBe(true);
		expect(savedStep()).toBeUndefined();

		expect((await start(false)).run).toBeUndefined();
		expect((await start(true)).run).toBeUndefined();
	});

	it("settles first run on the Skip row, which is not the row it opens on", async () => {
		const first = await start(false);
		const menu = first.menu();
		const flat = screen(first);
		expect(flat.indexOf("API key")).toBeGreaterThan(flat.indexOf("GitHub Copilot"));
		expect(flat.indexOf("Skip")).toBeGreaterThan(flat.indexOf("API key"));
		for (let row = 0; row < 4; row++) menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		await expect(first.run).resolves.toBe(true);
		expect(first.loginProvider).not.toHaveBeenCalled();
		expect(first.runLogin).not.toHaveBeenCalled();
		expect(first.settings.getOnboardingShown()).toBe(true);
		expect(savedStep()).toBeUndefined();
		expect((await start(false)).run).toBeUndefined();
	});

	it("opens the key providers, masked entry next, from the API-key row, and goes on as a sign-in does", async () => {
		const first = await start(false);
		const menu = first.menu();
		// Two subscription rows (ChatGPT, GitHub Copilot), then the API-key row.
		for (let row = 0; row < 2; row++) menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("choose"));
		expect(first.loginProvider).not.toHaveBeenCalled();
		expect(first.runLogin).toHaveBeenCalledWith(
			expect.objectContaining({ authType: "api_key", modelProvidersOnly: true }),
		);
	});

	it("writes the spend cap to policies.json and settles first run once it is finished", async () => {
		const first = await start(false);
		await walkTo(first, "cap");
		const menu = first.menu();
		for (const key of "10 50") menu.handleInput(key);
		menu.handleInput("\r");
		// The Relay account step (this machine is not signed in) comes between the cap and the last screen.
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
		skipRelay(first);
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("ready"));
		const policy = JSON.parse(readFileSync(orgPolicyPath(agentDir), "utf8"));
		expect(policy).toMatchObject({ version: 1, maxUsdPerTask: 10, maxUsdPerDay: 50 });
		await vi.waitFor(() => expect(screen(first)).toContain("spend cap $10 per task, $50 per day"));

		menu.handleInput("\r"); // Start coding
		await expect(first.run).resolves.toBe(true);
		expect(first.settings.getOnboardingShown()).toBe(true);
		expect(savedStep()).toBeUndefined();
		expect((await start(true)).run).toBeUndefined();
	});

	it("keeps the step open with the reason when the answer is not a cap, and writes nothing", async () => {
		const first = await start(false);
		await walkTo(first, "cap");
		const menu = first.menu();
		for (const key of "lots") menu.handleInput(key);
		menu.handleInput("\r");
		await vi.waitFor(() => expect(screen(first)).toContain("Type one or two amounts in US dollars"));
		expect(menu.getActiveStep()).toBe("cap");
		expect(existsSync(orgPolicyPath(agentDir))).toBe(false);
	});

	it("goes on without a cap when the answer is none, and leaves policies.json alone", async () => {
		const first = await start(false);
		await walkTo(first, "cap");
		const menu = first.menu();
		for (const key of "none") menu.handleInput(key);
		menu.handleInput("\r");
		// The Relay account step (this machine is not signed in) comes between the cap and the last screen.
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
		skipRelay(first);
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("ready"));
		expect(existsSync(orgPolicyPath(agentDir))).toBe(false);
		await vi.waitFor(() => expect(screen(first)).toContain("spend cap none"));
	});

	/* The optional Relay account step (first-run login, 25 Sep 2026): shown only to a machine not signed in to Relay,
	   and never a wall. Skip, Esc and a sign-in that is stopped go on to the last screen, and one that fails offers Try
	   again beside Skip for now. The last screen says where the account stands; first run itself is settled only by the
	   last screen, as before. */
	describe("the Relay account step", () => {
		it("is not shown to a machine already signed in to Relay, and the last screen names the account", async () => {
			signInToRelay();
			const first = await start(false);
			await walkTo(first, "cap");
			first.menu().handleInput("\r"); // the cap shown
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("ready"));
			expect(screen(first)).toContain("▶ 04 ready");
			expect(screen(first)).not.toContain("04 Relay account");
			await vi.waitFor(() => expect(screen(first)).toContain("Relay account @octocat"));
		});

		it("goes on to the last screen on Skip, and says the machine is not signed in and how to sign in later", async () => {
			const first = await start(false);
			await walkTo(first, "relay");
			const flat = screen(first);
			expect(flat).toContain("Sign in with GitHub now");
			expect(flat).toContain("Later");
			skipRelay(first);
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("ready"));
			expect(screen(first)).toContain("Relay account not signed in; /account login signs in later");
			expect(first.menu().isStepComplete("relay")).toBe(false);
			// Skipping the step is not "not now": first run is still open, on its last screen.
			expect(first.settings.getOnboardingShown()).toBe(false);
			first.menu().handleInput("\r"); // Start coding
			await expect(first.run).resolves.toBe(true);
			expect(first.settings.getOnboardingShown()).toBe(true);
			expect(loadRelayAccount()).toBeUndefined();
		});

		it("goes on to the last screen on Esc, before a sign-in and while one waits, and stops the wait", async () => {
			const idle = await start(false);
			await walkTo(idle, "relay");
			idle.menu().handleInput("\x1b");
			await vi.waitFor(() => expect(idle.menu().getActiveStep()).toBe("ready"));
			expect(idle.settings.getOnboardingShown()).toBe(false);

			const waiting = await start(false, { responses: [CHALLENGE, STARTED], hold: true });
			await walkTo(waiting, "relay");
			waiting.menu().handleInput("\r"); // Sign in with GitHub
			await vi.waitFor(() => expect(screen(waiting)).toContain("RLAY-A1B2-C3D4"));
			waiting.menu().handleInput("\x1b");
			await vi.waitFor(() => expect(waiting.menu().getActiveStep()).toBe("ready"));
			expect(screen(waiting)).toContain("Relay account not signed in");
			expect(loadRelayAccount()).toBeUndefined();
		});

		/* A failed sign-in stays on its screen with Try again beside Skip for now, rather than jumping to the last step:
		   one key retries it there. Skipping on from the failure still carries the reason to the last screen. */
		it("stays on the step when the sign-in fails, says why, and Skip carries the reason to the last screen", async () => {
			const first = await start(false, {
				responses: [CHALLENGE, { status: 401, body: { error: "invalid_claim" } }],
			});
			await walkTo(first, "relay");
			first.menu().handleInput("\r"); // Sign in with GitHub
			await vi.waitFor(() => expect(screen(first)).toContain("Sign-in was refused"));
			expect(first.menu().getActiveStep()).toBe("relay");
			expect(screen(first)).toContain("Try again");
			expect(screen(first)).toContain("Not now");
			skipRelay(first);
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("ready"));
			await vi.waitFor(() => expect(screen(first)).toContain("Sign-in was refused"));
			expect(screen(first)).toContain("/account login tries again.");
			expect(loadRelayAccount()).toBeUndefined();
		});

		it("signs in on Try again after a failure", async () => {
			const first = await start(false, {
				responses: [CHALLENGE, { status: 401, body: { error: "invalid_claim" } }, CHALLENGE, STARTED, GRANTED],
			});
			await walkTo(first, "relay");
			first.menu().handleInput("\r"); // Sign in with GitHub
			await vi.waitFor(() => expect(screen(first)).toContain("Try again"));
			first.menu().handleInput("\r"); // Try again
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("ready"));
			expect(loadRelayAccount()).toMatchObject({ githubLogin: "octocat" });
			await vi.waitFor(() => expect(screen(first)).toContain("Relay account @octocat"));
		});

		it("signs in with GitHub, opening the page with the code filled in, and the last screen names the account", async () => {
			const first = await start(false, { responses: [CHALLENGE, STARTED, GRANTED] });
			await walkTo(first, "relay");
			first.menu().handleInput("\r"); // Sign in with GitHub
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("ready"));
			expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4"]);
			expect(loadRelayAccount()).toMatchObject({ token: "cli-token", githubLogin: "octocat" });
			expect(first.menu().isStepComplete("relay")).toBe(true);
			await vi.waitFor(() => expect(screen(first)).toContain("Relay account @octocat"));
			expect(first.statuses).toContain("Signed in to Relay as octocat.");
		});

		it("opens on the step again when the terminal closed there, or on the last screen once signed in since", async () => {
			const first = await start(false);
			await walkTo(first, "relay");
			first.menu().handleInput("\x03");
			await expect(first.run).resolves.toBe(true);
			expect(savedStep()).toBe("relay");

			expect((await start(true)).menu().getActiveStep()).toBe("relay");

			// Signed in some other way in between (relay login, /account login): the step is not asked again.
			signInToRelay();
			const later = await start(true);
			expect(later.menu().getActiveStep()).toBe("ready");
			expect(screen(later)).not.toContain("04 Relay account");
		});

		it("goes back to the spend cap on the back key", async () => {
			const first = await start(false);
			await walkTo(first, "relay");
			first.menu().handleInput("\x1b[D");
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("cap"));
		});
	});

	/* SIGN IN FIRST (D-81), switched on: a new person signs in before anything else, then connects a model, and the rest
	   is as above. The step is never a wall: Not now goes on to the model, and the first prompt waits for the sign-in
	   instead. Off (above), the Relay account stays an optional step before the last screen. */
	describe("sign in first, switched on", () => {
		const switchBefore = process.env.RELAY_SIGN_IN_FIRST;
		beforeEach(() => {
			process.env.RELAY_SIGN_IN_FIRST = "1";
		});
		afterEach(() => {
			if (switchBefore === undefined) delete process.env.RELAY_SIGN_IN_FIRST;
			else process.env.RELAY_SIGN_IN_FIRST = switchBefore;
		});

		it("opens on signing in to Relay, with the welcome, then connects a model, and the rest is as before", async () => {
			const first = await start(false, { responses: [CHALLENGE, STARTED, GRANTED] }, COUNTS_NOTICE);
			const menu = first.menu();
			expect(menu.getActiveStep()).toBe("relay");
			const flat = screen(first);
			expect(flat).toContain(`Welcome to Relay v${VERSION}`);
			expect(flat).toContain(
				"First, sign in to Relay. It's free, and you can use GitHub, Google or Agent ID. Then you'll connect a model.",
			);
			expect(flat).toContain(COUNTS_NOTICE);
			expect(flat).toContain("▶ 01 Relay account");
			expect(flat).toContain("· 02 model provider");
			expect(flat).toContain("· 05 ready");
			expect(flat).toContain("Sign in");
			expect(flat).toContain("Not now");
			expect(flat).not.toContain("Sign in with GitHub");
			expect(savedStep()).toBe("relay");

			menu.handleInput("\r"); // Sign in
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4"]);
			expect(loadRelayAccount()).toMatchObject({ githubLogin: "octocat" });
			expect(menu.isStepComplete("relay")).toBe(true);
			const connect = screen(first);
			expect(connect).toContain("Connect a model");
			expect(connect).not.toContain("Welcome to Relay");
			expect(connect).not.toContain(COUNTS_NOTICE);

			menu.handleInput("\r"); // the first sign-in
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("choose"));
			menu.handleInput("\r"); // the first model
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("cap"));
			await vi.waitFor(() => expect(screen(first)).toContain("Spend cap: $25 per task, $100 per day"));
			menu.handleInput("\r"); // the cap shown: straight to the last screen, the account is done
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("ready"));
			await vi.waitFor(() => expect(screen(first)).toContain("Relay account @octocat"));
			menu.handleInput("\x1b[D"); // back from the last screen is the spend cap, not the account
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("cap"));
		});

		it("goes on to connecting a model on Not now, and first run stays open", async () => {
			const first = await start(false);
			const menu = first.menu();
			expect(menu.getActiveStep()).toBe("relay");
			skipRelay(first);
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			expect(menu.isStepComplete("relay")).toBe(false);
			expect(first.settings.getOnboardingShown()).toBe(false);
			// Back from connecting a model is the sign-in again.
			menu.handleInput("\x1b[D");
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
			menu.handleInput("\x1b"); // Esc on the sign-in skips it, as before
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			expect(loadRelayAccount()).toBeUndefined();
		});

		it("goes straight to choosing a model after the sign-in when a provider is already there", async () => {
			const first = await start(false);
			first.menu().handleInput("\x03"); // the terminal closes on the sign-in
			await expect(first.run).resolves.toBe(true);
			expect(savedStep()).toBe("relay");

			// A provider was connected some other way in between: the sign-in still comes first.
			const next = await start(true, { responses: [CHALLENGE, STARTED, GRANTED] });
			const menu = next.menu();
			expect(menu.getActiveStep()).toBe("relay");
			menu.handleInput("\r"); // Sign in
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("choose"));
			expect(menu.isStepComplete("connect")).toBe(true);
		});

		it("leaves a machine whose model is already set up out of first run, as before: its first prompt asks", async () => {
			expect((await start(true)).run).toBeUndefined();
		});

		it("goes on to connecting a model when the sign-in cannot reach relayevals.com", async () => {
			const first = await start(false, { responses: [{ status: 503 }, { status: 503 }, { status: 503 }] });
			const menu = first.menu();
			menu.handleInput("\r"); // Sign in
			await vi.waitFor(() => expect(screen(first)).toContain("Try again"));
			expect(menu.getActiveStep()).toBe("relay");
			skipRelay(first); // Not now
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
		});

		it("is not shown to a machine already signed in: first run is exactly as before", async () => {
			signInToRelay();
			const first = await start(false);
			expect(first.menu().getActiveStep()).toBe("connect");
			expect(screen(first)).toContain(`Welcome to Relay v${VERSION}`);
			expect(screen(first)).not.toContain("Relay account");
		});

		it("off, first run opens on the model provider and keeps the account step before the last screen", async () => {
			process.env.RELAY_SIGN_IN_FIRST = "0";
			const first = await start(false);
			expect(first.menu().getActiveStep()).toBe("connect");
			expect(screen(first)).toContain("· 04 Relay account");
			await walkTo(first, "relay");
			expect(screen(first)).toContain("Sign in with GitHub now");
		});
	});

	describe("anonymous counts (D-72)", () => {
		it("counts each step reached once, and the end", async () => {
			const counts = countInto(agentDir);
			const first = await start(false);
			await walkTo(first, "ready");
			first.menu().handleInput("\x1b[D"); // back to the Relay account step, which is not counted twice
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("relay"));
			skipRelay(first);
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("ready"));
			first.menu().handleInput("\r"); // Start coding
			await expect(first.run).resolves.toBe(true);
			expect(counts()).toEqual([
				"relay.first_run.step:CONNECT",
				"relay.first_run.step:CHOOSE",
				"relay.first_run.step:CAP",
				"relay.first_run.step:RELAY",
				"relay.first_run.step:READY",
				"relay.first_run.end:COMPLETED",
			]);
		});

		it("leaving part-way is an end and a blocker", async () => {
			const counts = countInto(agentDir);
			const first = await start(false);
			await walkTo(first, "choose");
			first.menu().handleInput("\x03");
			await expect(first.run).resolves.toBe(true);
			expect(counts()).toEqual([
				"relay.first_run.step:CONNECT",
				"relay.first_run.step:CHOOSE",
				"relay.first_run.end:LEFT",
				"relay.blocked:ONBOARDING_LEFT",
			]);
		});

		it("not now is an end and a blocker", async () => {
			const counts = countInto(agentDir);
			const first = await start(false);
			first.menu().handleInput("\x1b");
			await expect(first.run).resolves.toBe(true);
			expect(counts()).toEqual([
				"relay.first_run.step:CONNECT",
				"relay.first_run.end:NOT_NOW",
				"relay.blocked:ONBOARDING_NOT_NOW",
			]);
		});

		it("a provider that could not be connected is ONBOARDING_CONNECT_FAILED; the ChatGPT plan counts its own", async () => {
			const counts = countInto(agentDir);
			const first = await start(false);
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
			const resumed = await start(true, {}, COUNTS_NOTICE);
			expect(resumed.menu().getActiveStep()).toBe("connect");
			resumed.menu().handleInput("\x03");
			await resumed.run;
			const later = await start(true, {}, undefined);
			expect(screen(later)).not.toContain(COUNTS_NOTICE);
			later.menu().handleInput("\x03");
			await later.run;
		});
	});
});
