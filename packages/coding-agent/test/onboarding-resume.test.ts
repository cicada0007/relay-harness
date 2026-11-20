/**
 * First run, end to end in the terminal, as redesigned on 30 Oct 2026 (O03–O08): sign in to Relay (required, no
 * skip), connect claude and codex with stand-in CLIs, Connect AI for Relay's own chat only when it still has no AI,
 * pick a repo and run its proof commands on main (stand-in ports), then the rules in .relay/config.toml and the one
 * telemetry notice. Before that (D-81, amended 24 Oct 2026; PROV-07, PROV-08): sign in to Relay first, with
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
import { ENV_AGENT_DIR } from "../src/config.js";
import { COUNTS_NOTICE, countsNoticeShownAt } from "../src/core/counts/sender.js";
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
import type { AgentStatus, OnboardingAgentsPorts } from "../src/modes/interactive/onboarding-agents.js";
import type { BaselineResult, OnboardingRepoPorts } from "../src/modes/interactive/onboarding-repo.js";
import { firstRunPutOffLine } from "../src/modes/interactive/onboarding-steps.js";
import { RelaySignInDriver } from "../src/modes/interactive/relay-sign-in-flow.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { CI_VARIABLES, detectNoBrowser } from "../src/utils/headless.js";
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
	firstRunAgentsPorts(): OnboardingAgentsPorts;
	firstRunRepoPorts(): OnboardingRepoPorts;
}

/** Stand-in claude and codex: claude signed in on Claude Max, codex not installed. Nothing is run. */
function standInAgents(relayModels?: OnboardingAgentsPorts["relayModels"]): OnboardingAgentsPorts {
	const statuses: Record<string, AgentStatus> = {
		claude: { name: "claude", installed: true, version: "2.1.3", signedIn: true, plan: "Claude Max" },
		codex: { name: "codex", installed: false, signedIn: false },
	};
	return {
		detect: async (name) => ({ ...(statuses[name] as AgentStatus) }),
		install: async () => ({ ok: true, ms: 1000 }),
		login: async () => {},
		check: async () => ({ ok: true, model: "opus-5.5", ms: 1200 }),
		planUsage: async (name) => ({ provider: name, fiveHourPct: 12, weekPct: 30, resetsAt: undefined }),
		envKey: () => undefined,
		...(relayModels ? { relayModels } : {}),
	};
}

/** A stand-in repo picker: one repo, its proof command, and a run on main that is green unless `red`. */
function standInRepo(path: string, red = false): OnboardingRepoPorts {
	return {
		scan: async () => [{ name: "acme-api", path, branch: "main", dirty: 0, lastCommitMs: Date.now() - 3_600_000 }],
		proofCommands: async () => ({
			commands: [{ kind: "test", command: "npm test", origin: "package.json scripts.test" }],
			source: "package.json",
		}),
		baseline: async (_repo, commands, onRow): Promise<BaselineResult> => {
			const rows = commands.map((command) => ({
				command: command.command,
				kind: command.kind,
				state: red ? ("failed" as const) : ("passed" as const),
				exitCode: red ? 1 : 0,
				ms: 900,
				passed: red ? 10 : 12,
				failed: red ? 2 : 0,
				...(red ? { failing: ["test/login.test.ts"] } : {}),
			}));
			onRow(rows);
			return { base: "main", commit: "a41e1c", rows, green: !red, ms: 900 };
		},
	};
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
		// The banner's frames would take the first key (any key skips it); onboarding-menu.test.ts covers them.
		vi.stubEnv("RELAY_MOTION", "reduced");
	});

	afterEach(() => {
		stopCounting();
		vi.unstubAllEnvs();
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
		repo: { red?: boolean } = {},
		relayModels?: OnboardingAgentsPorts["relayModels"],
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
		host.showInlineFirstRun = (component) => host.showFullPaneOverlay(component, 0);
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
		host.firstRunAgentsPorts = () => standInAgents(relayModels);
		host.firstRunRepoPorts = () => standInRepo(projectDir, repo.red);
		void countsNotice;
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

	/** The agents step, with codex skipped: the summary, then on. */
	async function throughAgents(first: Start): Promise<void> {
		const menu = first.menu();
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("agents"));
		await vi.waitFor(() => expect(screen(first)).toContain("codex · not installed · how should codex sign in?"));
		menu.handleInput("3"); // Skip codex for now
		await vi.waitFor(() =>
			expect(screen(first)).toContain("✓ claude · opus-5.5 · Claude Max · 5h 12% · wk 30% · answered in 1.2s"),
		);
		menu.handleInput("\r");
	}

	/** The repo step: pick it, run main, continue; then the rules and the notice. */
	async function throughRepo(first: Start, telemetry: "1" | "2" = "1", counting = true): Promise<void> {
		const menu = first.menu();
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("repo"));
		await vi.waitFor(() => expect(screen(first)).toContain("acme-api"));
		menu.handleInput("\r"); // pick
		await vi.waitFor(() => expect(screen(first)).toContain("Run them once on main to check they pass?"));
		menu.handleInput("\r"); // Run them now
		await vi.waitFor(() => expect(screen(first)).toContain("main is green · 12 tests passed"));
		menu.handleInput("\r"); // Continue
		await vi.waitFor(() => expect(menu.getActiveStep()).toBe("prefs"));
		expect(screen(first)).toContain("a task may use up to 25% of a 5-hour window, then it pauses");
		menu.handleInput("\r"); // save
		// The notice and its one question come only while the counts are on (countInto) and it was not shown yet.
		if (!counting) return;
		await vi.waitFor(() =>
			expect(screen(first)).toContain("One question, asked once: share anonymous usage with Relay?"),
		);
		menu.handleInput(telemetry);
	}

	describe("sign in first, the default", () => {
		it("walks the four stages: sign in, agents, Connect AI, the repo green on main, the rules and the notice", async () => {
			const counts = countInto(agentDir);
			const first = await start(false, { responses: [CHALLENGE, STARTED, GRANTED] });
			const menu = first.menu();
			expect(menu.getActiveStep()).toBe("relay");
			const flat = screen(first);
			expect(flat).toContain("● Sign in ○ Connect agents ○ Pick a repo ○ First task step 1 of 4 · about 2 min");
			// O03 (12 Nov 2026): the ways in are listed by name, and Enter takes the one the cursor is on.
			expect(flat).toContain("Sign in to start. It's free.");
			expect(flat).not.toContain("Not now");
			expect(savedStep()).toBe("relay");

			menu.handleInput("G"); // Google
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("agents"));
			expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4&via=google"]);
			expect(loadRelayAccount()).toMatchObject({ githubLogin: "octocat" });
			expect(screen(first)).toContain("claude ✓ installed 2.1.3 ✓ signed in · Claude Max");
			expect(screen(first)).toContain("codex ✗ not installed");
			await throughAgents(first);

			// No Claude plan route in this stand-in: Relay's own chat still needs an AI, so Connect AI asks.
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			await shortList(first);
			menu.handleInput("\r"); // ChatGPT
			await throughRepo(first);
			await expect(first.run).resolves.toBe(true);
			expect(first.loginProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "openai-codex" }));
			expect(first.settings.getOnboardingShown()).toBe(true);
			expect(savedStep()).toBeUndefined();
			const config = readFileSync(join(projectDir, ".relay", "config.toml"), "utf8");
			expect(config).toContain('commands = ["npm test"]');
			expect(config).toContain("task_five_hour_pct = 25");
			expect(countsNoticeShownAt({ agentDir })).toBeDefined();
			expect(counts().filter((count) => count.startsWith("relay.first_run"))).toEqual([
				"relay.first_run.step:RELAY",
				"relay.first_run.step:CONNECT",
				"relay.first_run.step:READY",
				"relay.first_run.end:COMPLETED",
			]);
		});

		it("never skips signing in: Esc does nothing on the ways in, and only stops a wait", async () => {
			// A desktop with a browser, as a person's own terminal is: under CI or SSH, or on Linux with no display, the
			// wait says "Open … on any device" instead (headless-sign-in.test.ts), and the release suite runs with CI=true.
			for (const name of [...CI_VARIABLES, "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "MOSH_CONNECTION"]) {
				vi.stubEnv(name, "");
			}
			vi.stubEnv("DISPLAY", ":0");
			expect(detectNoBrowser()).toBeUndefined();
			const first = await start(false, { responses: [CHALLENGE, STARTED], hold: true });
			const menu = first.menu();
			menu.handleInput("\x1b");
			expect(menu.getActiveStep()).toBe("relay");
			menu.handleInput("\r"); // GitHub
			await vi.waitFor(() => expect(screen(first)).toContain("│ code RLAY-A1B2-C3D4"));
			menu.handleInput("\x1b"); // stops the wait
			await vi.waitFor(() => expect(screen(first)).toContain("Sign in to start. It's free."));
			expect(menu.getActiveStep()).toBe("relay");
			expect(loadRelayAccount()).toBeUndefined();
			menu.handleInput("\x03");
			await first.run;
			expect(savedStep()).toBe("relay");
		});

		it("asks one question after the agents when this computer already has an AI, and Enter uses it", async () => {
			signInToRelay();
			const first = await start(false, {}, undefined, { kind: "chatgpt", source: "codex" });
			await throughAgents(first);
			await vi.waitFor(() => expect(screen(first)).toContain("Found ChatGPT (Codex) signed in on this computer."));
			first.menu().handleInput("\r");
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("repo"));
			expect(first.loginProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "openai-codex" }));
			first.menu().handleInput("\x03");
			await first.run;
		});

		it("skips Connect AI when the chat's AI is ready, and goes from the agents to the repo", async () => {
			signInToRelay();
			const first = await start(true);
			expect(first.run).toBeUndefined();
			// Signed in with a model ready: no first run at all. Left on the agents, it resumes there and goes to the repo.
			const settings = SettingsManager.create(projectDir, agentDir);
			settings.setOnboardingStep("agents");
			await settings.flush();
			const resumed = await start(true);
			await throughAgents(resumed);
			await vi.waitFor(() => expect(resumed.menu().getActiveStep()).toBe("repo"));
			resumed.menu().handleInput("\x03");
			await resumed.run;
		});

		it("stays on the sign-in when relayevals.com cannot be reached, says so, and Try again uses the same way", async () => {
			const first = await start(false, {
				responses: [{ status: 503 }, CHALLENGE, STARTED, GRANTED],
			});
			const menu = first.menu();
			menu.handleInput("a"); // Agent ID
			await vi.waitFor(() => expect(screen(first)).toContain("enter try again"));
			expect(screen(first)).toContain("Could not reach https://relay.test");
			expect(screen(first)).not.toContain("Not now");
			menu.handleInput("\r"); // Try again
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("agents"));
			expect(first.opened).toEqual(["https://relay.test/device?code=RLAY-A1B2-C3D4&via=agentid"]);
			menu.handleInput("\x03");
			await first.run;
		});

		it("opens on the sign-in again when the terminal closed there, and on the agents once signed in since", async () => {
			const first = await start(false);
			first.menu().handleInput("\x03");
			await expect(first.run).resolves.toBe(true);
			expect(first.statuses.at(-1)).toContain("Setup paused. It opens at the same step the next time");
			expect(savedStep()).toBe("relay");
			expect((await start(false)).menu().getActiveStep()).toBe("relay");
			signInToRelay();
			expect((await start(false)).menu().getActiveStep()).toBe("agents");
		});

		it("is not shown at all to a machine signed in with a model ready", async () => {
			signInToRelay();
			expect((await start(true)).run).toBeUndefined();
		});

		it("stops on a red main when asked, says which tests fail, and opens on the repo next time", async () => {
			signInToRelay();
			const first = await start(false, {}, undefined, { kind: "chatgpt", source: "codex" }, { red: true });
			await throughAgents(first);
			await vi.waitFor(() => expect(screen(first)).toContain("Found ChatGPT"));
			first.menu().handleInput("\r");
			const menu = first.menu();
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("repo"));
			await vi.waitFor(() => expect(screen(first)).toContain("acme-api"));
			menu.handleInput("\r");
			await vi.waitFor(() => expect(screen(first)).toContain("Run them once on main"));
			menu.handleInput("\r");
			await vi.waitFor(() =>
				expect(screen(first)).toContain("main is red · npm test failed (exit 1) · 2 tests failed"),
			);
			expect(screen(first)).toContain("✗ test/login.test.ts");
			expect(screen(first)).toContain("It can't prove changes on a red main");
			menu.handleInput("1"); // Stop here and fix main
			await expect(first.run).resolves.toBe(true);
			expect(first.statuses).toContain(
				"Main is red in acme-api. Fix it, then run relay: setup opens at Pick a repo.",
			);
			expect(savedStep()).toBe("repo");
		});

		it("keeps a cap somebody set; Esc (not now) on Connect AI leaves that step only, and Pick a repo follows", async () => {
			signInToRelay();
			writeFileSync(orgPolicyPath(agentDir), JSON.stringify({ version: 1, maxUsdPerTask: 5 }));
			const first = await start(false);
			await throughAgents(first);
			await shortList(first);
			first.menu().handleInput("\x1b");
			// 20 Nov 2026: Esc here skipped Pick a repo and the first task too, straight into the chat.
			await vi.waitFor(() => expect(first.menu().getActiveStep()).toBe("repo"));
			expect(first.menu().isStepComplete("connect")).toBe(false);
			await throughRepo(first, "1", false);
			await expect(first.run).resolves.toBe(true);
			expect(first.statuses).not.toContain(firstRunPutOffLine(false));
			expect(first.settings.getOnboardingShown()).toBe(true);
			// claude is connected with Claude Max, so a task's budget is a plan share (decision 4): the cap somebody set is
			// kept as it is, and no dollar cap is added (first-run fixes, 30 Oct 2026).
			expect(policy()).toMatchObject({ maxUsdPerTask: 5 });
			expect(policy()).not.toHaveProperty("maxUsdPerDay");
			expect((await start(false)).run).toBeUndefined();
		});

		it("offers Relay's models with no credits yet beside claude and codex, and keeps the way to them above Connect AI", async () => {
			signInToRelay();
			const first = await start(false, {}, undefined, undefined, {}, async () => "needs-credits");
			const menu = first.menu();
			await vi.waitFor(() => expect(screen(first)).toContain("codex · not installed · how should codex sign in?"));
			// Not "Ready to work": nothing can run on them yet. Not hidden either (20 Nov 2026).
			expect(screen(first)).toContain("Connect your agents");
			expect(screen(first)).toContain("Relay's models ✗ no credits yet → no key needed · add credits: relay topup");
			await throughAgents(first);
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("connect"));
			await shortList(first);
			expect(screen(first)).toContain("✗ Relay's models · no key needed · add credits: relay topup");
			expect(screen(first)).toContain(
				"Use an AI you already have. This uses your own account, so Relay bills nothing for it.",
			);
			menu.handleInput("\x03");
			await first.run;
		});

		it("opens the key providers from the API-key row, and goes on as a sign-in does", async () => {
			signInToRelay();
			const first = await start(false);
			await throughAgents(first);
			await shortList(first);
			const menu = first.menu();
			for (let row = 0; row < 2; row++) menu.handleInput("\x1b[B");
			menu.handleInput("\r");
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("repo"));
			expect(first.loginProvider).not.toHaveBeenCalled();
			expect(first.runLogin).toHaveBeenCalledWith(
				expect.objectContaining({ authType: "api_key", modelProvidersOnly: true }),
			);
			menu.handleInput("\x03");
			await first.run;
		});

		it("Don't share turns the anonymous counts off on this machine", async () => {
			signInToRelay();
			countInto(agentDir);
			const first = await start(false, {}, undefined, { kind: "chatgpt", source: "codex" });
			await throughAgents(first);
			await vi.waitFor(() => expect(screen(first)).toContain("Found ChatGPT"));
			first.menu().handleInput("\r");
			await throughRepo(first, "2");
			await expect(first.run).resolves.toBe(true);
			expect(SettingsManager.create(projectDir, agentDir).getTelemetryEnabled()).toBe(false);
		});
	});

	/* RELAY_SIGN_IN_FIRST=0: D-71's order. The agents and Connect AI first, the optional Relay account last ("Later"). */
	describe("sign in first off", () => {
		beforeEach(() => {
			process.env.RELAY_SIGN_IN_FIRST = "0";
		});

		it("opens on the agents, then Connect AI, the repo and its rules, then the optional Relay account", async () => {
			const first = await start(false);
			const menu = first.menu();
			await throughAgents(first);
			await shortList(first);
			menu.handleInput("\r");
			await throughRepo(first, "1", false);
			await vi.waitFor(() => expect(menu.getActiveStep()).toBe("relay"));
			expect(screen(first)).toContain("Sign in with GitHub now");
			menu.handleInput("\x1b[B");
			menu.handleInput("\r"); // Later
			await expect(first.run).resolves.toBe(true);
			expect(first.settings.getOnboardingShown()).toBe(true);
		});

		it("leaves a machine whose model is already set up out of first run, as before", async () => {
			expect((await start(true)).run).toBeUndefined();
		});
	});

	describe("anonymous counts (D-72)", () => {
		it("leaving part-way is an end and a blocker", async () => {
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

		it("the notice is not on the sign-in any more; first run's last step shows it", async () => {
			countInto(agentDir);
			const first = await start(false, {}, COUNTS_NOTICE);
			expect(screen(first)).not.toContain(COUNTS_NOTICE);
			first.menu().handleInput("\x03");
			await first.run;
			expect(countsNoticeShownAt({ agentDir })).toBeUndefined();
		});
	});
});
