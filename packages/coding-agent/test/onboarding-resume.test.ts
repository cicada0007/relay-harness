/**
 * First run, end to end in the terminal (PROV-07 items 2, 6 and 7, PROV-08 item 8): the steps are remembered as they
 * open, so a start after the terminal closed opens on the same one; finishing, Skip and "not now" settle it for good;
 * the spend cap lands in policies.json; the API-key row opens the key providers. The sign-in itself is a stand-in, so
 * no provider is called, and settings and policies live in a scratch agent folder.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Component, type OverlayHandle, setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { ModelRegistry } from "../src/core/model-registry.js";
import { orgPolicyPath } from "../src/core/queue/policy.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { AgentConnectionModel } from "../src/modes/agent-connection/types.js";
import type { AuthenticationResult, ProviderLoginOptions } from "../src/modes/interactive/auth-flows.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import type { OnboardingMenuComponent } from "../src/modes/interactive/components/onboarding-menu.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import type { OnboardingStep } from "../src/modes/interactive/onboarding-steps.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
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
}

interface Start {
	host: FirstRunHost;
	settings: SettingsManager;
	/** Resolves when this start's first run ends; stays pending while it is open. */
	run: Promise<boolean> | undefined;
	menu(): OnboardingMenuComponent;
	statuses: string[];
	loginProvider: ReturnType<typeof vi.fn>;
	runLogin: ReturnType<typeof vi.fn>;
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
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		for (const harness of harnesses.splice(0)) harness.cleanup();
		rmSync(root, { recursive: true, force: true });
	});

	/**
	 * One start of `relay` on this machine: settings read afresh from the scratch agent folder, as a new process would.
	 * `signedIn` says whether a provider is already there, as it is after a sign-in that worked before a quit.
	 */
	async function start(signedIn: boolean): Promise<Start> {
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
				{ id: "anthropic", name: "Anthropic", authType: "oauth" },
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
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("ready"));
	}

	it.each(["connect", "choose", "cap", "ready"] as const)(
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
		for (let row = 0; row < 3; row++) menu.handleInput("\x1b[B");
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
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("ready"));
		expect(existsSync(orgPolicyPath(agentDir))).toBe(false);
		await vi.waitFor(() => expect(screen(first)).toContain("spend cap none"));
	});
});
