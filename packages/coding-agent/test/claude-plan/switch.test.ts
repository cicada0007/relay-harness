/**
 * Moving people who used Relay's old Claude Pro/Max sign-in onto the Claude plan route, as close to automatic as it
 * can be without presenting Relay as Claude Code:
 * 1. the first interactive start asks one Y/n question, Yes first; Yes runs the one-step Claude Pro/Max sign-in, which
 *    moves saved anthropic/<id> choices and the session's model with no further question;
 * 2. the question names the Claude plan when Claude is already signed in with a Claude account;
 * 3. runs without a terminal keep working once the machine signed in to the plan, and otherwise fail fast with
 *    `relay login claude`;
 * 4. `relay update` and the installer say what to run when the old sign-in is still there.
 * A stub Claude Code binary and a scratch agent dir stand in for everything; nothing reaches a network or a real login.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runClaudePlanLoginCommand } from "../../src/cli/claude-plan-login.js";
import { ENV_AGENT_DIR } from "../../src/config.js";
import {
	ANTHROPIC_SIGN_IN_REMOVED,
	ANTHROPIC_SIGN_IN_REMOVED_FILE,
	ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
} from "../../src/core/anthropic-subscription.js";
import { AuthStorage } from "../../src/core/auth-storage.js";
import { CLAUDE_PLAN_CREDENTIAL, CLAUDE_PLAN_NOTICE } from "../../src/core/claude-plan/auth.js";
import {
	ANTHROPIC_SIGN_IN_REPLACED_NOTICE,
	CLAUDE_PLAN_REMAP_ASKED_FILE,
	CLAUDE_PLAN_SWITCH_QUESTION,
	claudePlanSwitchQuestion,
	claudePlanUpdateReminder,
	readExistingClaudePlanLogin,
	remapAfterClaudePlanSwitch,
} from "../../src/core/claude-plan/migrate.js";
import { CLAUDE_PLAN_PROVIDER, forgetClaudePlanExecutable } from "../../src/core/claude-plan/provider.js";
import { ModelRegistry } from "../../src/core/model-registry.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.js";
import { cleanupIsolatedCli, createIsolatedCliWorkspace, readLines, runIsolatedCli } from "../fixtures/isolated-cli.js";
import { writeStubClaude } from "./stub-claude.js";

let dir: string;
let agentDir: string;
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
	if (!(name in saved)) saved[name] = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "rl-sw-"));
	agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	setEnv(ENV_AGENT_DIR, agentDir);
	setEnv("RELAY_CLAUDE_PLAN", undefined);
	setEnv("ANTHROPIC_API_KEY", undefined);
	setEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
	forgetClaudePlanExecutable();
});

afterEach(async () => {
	await cleanupIsolatedCli();
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
		delete saved[name];
	}
	forgetClaudePlanExecutable();
	rmSync(dir, { recursive: true, force: true });
});

/** The migration deleted the old sign-in on this machine; `shown` is whether the first start already came. */
function markRemoved(shown = false): void {
	writeFileSync(
		join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE),
		`${JSON.stringify({ removedAt: "2026-10-01T00:00:00.000Z", noticeShown: shown })}\n`,
	);
}

const anthropicDefaults = () =>
	SettingsManager.inMemory({
		defaultProvider: "anthropic",
		defaultModel: "claude-opus-5-5",
		models: { tiers: { strong: "anthropic/claude-sonnet-5-5" } },
	});

describe("1-2. the first interactive start after the old sign-in was removed", () => {
	/** An InteractiveMode stand-in with what the start-up switch touches. */
	function startHost(options: { answer: boolean; executable?: string; connects?: boolean }) {
		const authStorage = AuthStorage.inMemory();
		const settingsManager = anthropicDefaults();
		if (options.executable) settingsManager.setClaudeExecutable(options.executable);
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const current = modelRegistry.find("anthropic", "claude-opus-5-5");
		const self: any = {
			settingsManager,
			modelRegistry,
			showExtensionConfirm: vi.fn(async () => options.answer),
			showWarning: vi.fn(),
			showStatus: vi.fn(),
			moveSavedChoicesToClaudePlan: vi.fn(async () => {}),
			getCurrentModel: () => current,
			applySelectedModel: vi.fn(async () => {}),
		};
		self.adoptClaudePlan = (InteractiveMode as any).prototype.adoptClaudePlan;
		// The one-step sign-in as auth-flows runs it: the marker, then the model switch, then the line.
		const connect = vi.fn(async () => {
			if (options.connects === false) return { status: "failed" as const };
			authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
			modelRegistry.refresh();
			const adopted = await self.adoptClaudePlan();
			const line = `Signed in with your Claude Max plan.${adopted.using ? ` Using ${adopted.using}.` : ""}`;
			self.showStatus(adopted.moved ? `${line}\n${adopted.moved}` : line);
			return { status: "success" as const, providerId: CLAUDE_PLAN_PROVIDER, providerName: "Claude plan" };
		});
		self.createAuthFlows = () => ({ connectClaudePlanConfirmed: connect });
		const start = () => (InteractiveMode as any).prototype.continueOnClaudePlanAfterSignInRemoval.call(self);
		return { self, start, connect, settingsManager, authStorage };
	}

	it("asks once, naming the Claude plan, and a yes signs in and moves every saved choice with no second question", async () => {
		markRemoved();
		const stub = writeStubClaude(dir, { state: "max" });
		const { self, start, connect, settingsManager } = startHost({ answer: true, executable: stub.path });

		await start();

		expect(self.showExtensionConfirm).toHaveBeenCalledTimes(1);
		expect(self.showExtensionConfirm).toHaveBeenCalledWith(
			"Relay's Claude sign-in changed. Use your Claude Max plan?",
			CLAUDE_PLAN_NOTICE,
		);
		expect(connect).toHaveBeenCalledTimes(1);
		expect(settingsManager.getDefaultProvider()).toBe(CLAUDE_PLAN_PROVIDER);
		expect(settingsManager.getDefaultModel()).toBe("claude-opus-5-5");
		expect(settingsManager.getGlobalSettings().models?.tiers?.strong).toBe("claude-plan/claude-sonnet-5-5");
		expect(self.applySelectedModel).toHaveBeenCalledWith(
			expect.objectContaining({ provider: CLAUDE_PLAN_PROVIDER, id: "claude-opus-5-5" }),
		);
		expect(self.showStatus.mock.calls.map(([line]: [string]) => line)).toEqual([
			"Signed in with your Claude Max plan. Using Claude Opus 5.5.\nSaved model choices now use your Claude plan: default model: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5; models.tiers.strong: anthropic/claude-sonnet-5-5 -> claude-plan/claude-sonnet-5-5",
		]);
		expect(self.showWarning).not.toHaveBeenCalled();
		expect(existsSync(join(agentDir, CLAUDE_PLAN_REMAP_ASKED_FILE))).toBe(true);
		// Only `--version` and `auth status`: Relay never ran a login or a model call of its own here.
		expect(stub.calls().every((call) => call.args[0] === "--version" || call.args[1] === "status")).toBe(true);

		// The next start does not ask again; it moves whatever is left, with no question.
		const next = startHost({ answer: true, executable: stub.path });
		await next.start();
		expect(next.self.showExtensionConfirm).not.toHaveBeenCalled();
		expect(next.self.moveSavedChoicesToClaudePlan).toHaveBeenCalledTimes(1);
	});

	it("after a sign-in, leaves a session model that runs, and moves a missing one to Claude Sonnet 5.5", async () => {
		const authStorage = AuthStorage.inMemory({
			[CLAUDE_PLAN_PROVIDER]: { ...CLAUDE_PLAN_CREDENTIAL },
			openai: { type: "api_key", key: "test-openai-key" },
		});
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const adopt = (InteractiveMode as any).prototype.adoptClaudePlan;
		const runs = modelRegistry.getAvailable().find((model) => model.provider === "openai")!;
		const kept: any = {
			settingsManager: SettingsManager.inMemory({ defaultProvider: runs.provider, defaultModel: runs.id }),
			modelRegistry,
			getCurrentModel: () => runs,
			applySelectedModel: vi.fn(async () => {}),
		};
		await expect(adopt.call(kept)).resolves.toEqual({});
		expect(kept.applySelectedModel).not.toHaveBeenCalled();

		// A session that started with no model (its anthropic default could not run) takes the moved default.
		const movedDefault: any = {
			settingsManager: SettingsManager.inMemory({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-5" }),
			modelRegistry,
			getCurrentModel: () => undefined,
			applySelectedModel: vi.fn(async () => {}),
		};
		await expect(adopt.call(movedDefault)).resolves.toMatchObject({ using: "Claude Opus 5.5" });
		expect(movedDefault.applySelectedModel).toHaveBeenCalledWith(
			expect.objectContaining({ provider: CLAUDE_PLAN_PROVIDER, id: "claude-opus-5-5" }),
		);

		const none: any = {
			settingsManager: SettingsManager.inMemory(),
			modelRegistry,
			getCurrentModel: () => undefined,
			applySelectedModel: vi.fn(async () => {}),
		};
		await expect(adopt.call(none)).resolves.toEqual({ using: "Claude Sonnet 5.5" });
		expect(none.applySelectedModel).toHaveBeenCalledWith(
			expect.objectContaining({ provider: CLAUDE_PLAN_PROVIDER, id: "claude-sonnet-5-5" }),
		);
		expect(`${none.settingsManager.getDefaultProvider()}/${none.settingsManager.getDefaultModel()}`).toBe(
			"claude-plan/claude-sonnet-5-5",
		);
	});

	it("asks the general question when Claude's login cannot be read yet (Claude not downloaded)", async () => {
		markRemoved();
		const { self, start } = startHost({ answer: true });
		await start();
		expect(self.showExtensionConfirm).toHaveBeenCalledWith(CLAUDE_PLAN_SWITCH_QUESTION, CLAUDE_PLAN_NOTICE);
		expect(CLAUDE_PLAN_SWITCH_QUESTION).toBe(
			"Relay's Claude sign-in changed. Sign in with your Claude Pro/Max plan now?",
		);
	});

	it("on no, shows the notice with `relay login claude` and changes nothing", async () => {
		markRemoved();
		const { self, start, connect, settingsManager } = startHost({ answer: false });
		await start();
		expect(connect).not.toHaveBeenCalled();
		expect(self.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_REPLACED_NOTICE);
		expect(ANTHROPIC_SIGN_IN_REPLACED_NOTICE).toContain("`relay login claude`");
		expect(settingsManager.getDefaultProvider()).toBe("anthropic");
		expect(self.applySelectedModel).not.toHaveBeenCalled();
	});

	it("shows the notice when the sign-in does not finish, and moves nothing", async () => {
		markRemoved();
		const { self, start, settingsManager } = startHost({ answer: true, connects: false });
		await start();
		expect(self.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_REPLACED_NOTICE);
		expect(settingsManager.getDefaultProvider()).toBe("anthropic");
	});

	it("does not ask with the route opted out (RELAY_CLAUDE_PLAN=0); the notice leaves the plan out", async () => {
		markRemoved();
		setEnv("RELAY_CLAUDE_PLAN", "0");
		const { self, start } = startHost({ answer: true });
		await start();
		expect(self.showExtensionConfirm).not.toHaveBeenCalled();
		expect(self.showWarning).toHaveBeenCalledWith(ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN);
	});

	it("names the plan in one keypress' question, from Claude's own `auth status`", async () => {
		expect(claudePlanSwitchQuestion({ subscriptionType: "pro" })).toBe(
			"Relay's Claude sign-in changed. Use your Claude Pro plan?",
		);
		expect(claudePlanSwitchQuestion({})).toBe("Relay's Claude sign-in changed. Use your Claude account?");
		expect(claudePlanSwitchQuestion(undefined)).toBe(CLAUDE_PLAN_SWITCH_QUESTION);

		const stub = writeStubClaude(dir, { state: "max" });
		await expect(readExistingClaudePlanLogin({ agentDir, executableOverride: stub.path })).resolves.toMatchObject({
			loggedIn: true,
			subscriptionType: "max",
		});
		for (const state of ["loggedOut", "apiKey", "gateway"] as const) {
			stub.setState(state);
			await expect(
				readExistingClaudePlanLogin({ agentDir, executableOverride: stub.path }),
			).resolves.toBeUndefined();
		}
		// No binary yet: nothing is installed to find out.
		await expect(readExistingClaudePlanLogin({ agentDir })).resolves.toBeUndefined();
		expect(existsSync(join(agentDir, "runtimes"))).toBe(false);
	});
});

describe("3. runs without a terminal", () => {
	it("move saved choices once the machine signed in to the Claude plan, and only then", () => {
		markRemoved(true);
		const marker = () => AuthStorage.inMemory({ [CLAUDE_PLAN_PROVIDER]: { ...CLAUDE_PLAN_CREDENTIAL } });

		// Not signed in to the plan yet: nothing moves (the run fails fast with `relay login claude`).
		expect(remapAfterClaudePlanSwitch({ settings: anthropicDefaults(), authStorage: AuthStorage.inMemory() })).toBe(
			undefined,
		);
		// An Anthropic API key keeps its own models.
		const withKey = AuthStorage.inMemory({
			[CLAUDE_PLAN_PROVIDER]: { ...CLAUDE_PLAN_CREDENTIAL },
			anthropic: { type: "api_key", key: "test-anthropic-key" },
		});
		expect(remapAfterClaudePlanSwitch({ settings: anthropicDefaults(), authStorage: withKey })).toBeUndefined();
		// The route opted out.
		expect(
			remapAfterClaudePlanSwitch({
				settings: anthropicDefaults(),
				authStorage: marker(),
				env: { RELAY_CLAUDE_PLAN: "0" },
			}),
		).toBeUndefined();

		const settings = anthropicDefaults();
		expect(remapAfterClaudePlanSwitch({ settings, authStorage: marker() })).toEqual([
			"default model: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5",
			"models.tiers.strong: anthropic/claude-sonnet-5-5 -> claude-plan/claude-sonnet-5-5",
		]);
		expect(settings.getDefaultProvider()).toBe(CLAUDE_PLAN_PROVIDER);
		// Once: the record stands, as does a no given at a terminal.
		expect(remapAfterClaudePlanSwitch({ settings: anthropicDefaults(), authStorage: marker() })).toBeUndefined();
	});

	it("never moves anything on a machine that did not use the old sign-in", () => {
		const authStorage = AuthStorage.inMemory({ [CLAUDE_PLAN_PROVIDER]: { ...CLAUDE_PLAN_CREDENTIAL } });
		expect(remapAfterClaudePlanSwitch({ settings: anthropicDefaults(), authStorage })).toBeUndefined();
	});

	it("say `relay login claude` before signing in to the plan, and the claude-plan model after", () => {
		markRemoved(true);
		expect(ANTHROPIC_SIGN_IN_REMOVED).toContain("Run `relay login claude` once to keep using your Claude plan.");
		const before = ModelRegistry.inMemory(AuthStorage.inMemory());
		expect(before.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5-5" })).toContain(
			"run `relay login claude` once to keep using your Claude plan",
		);
		const after = ModelRegistry.inMemory(
			AuthStorage.inMemory({ [CLAUDE_PLAN_PROVIDER]: { ...CLAUDE_PLAN_CREDENTIAL } }),
		);
		expect(after.getUnavailableReason({ provider: "anthropic", id: "claude-opus-5-5" })).toBe(
			"has no credential since Relay's old Claude Pro/Max sign-in was replaced: use claude-plan/claude-opus-5-5, on your Claude plan",
		);
	});

	it("`relay login claude` finishes the switch: saved choices move, said in one line", async () => {
		markRemoved(true);
		const settings = anthropicDefaults();
		settings.setClaudeExecutable("/fake/claude");
		const authStorage = AuthStorage.inMemory();
		const logs: string[] = [];
		const code = await runClaudePlanLoginCommand({
			interactive: true,
			env: {},
			agentDir,
			authStorage,
			settings,
			log: (line) => logs.push(line),
			error: (line) => logs.push(`error: ${line}`),
			signIn: async (options) => {
				options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
				return {
					kind: "connected",
					status: { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" },
					executable: { path: "/fake/claude", claudeCodeVersion: "2.1.286", source: "override" },
					signedInNow: false,
					installed: false,
				};
			},
			checkConnection: async () => ({
				provider: CLAUDE_PLAN_PROVIDER,
				outcome: "ok",
				latencyMs: 100,
				checkedAt: new Date(0).toISOString(),
			}),
		});
		expect(code).toBe(0);
		expect(logs.slice(-2)).toEqual([
			"Signed in with your Claude Max plan.",
			"Saved model choices now use your Claude plan: default model: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5; models.tiers.strong: anthropic/claude-sonnet-5-5 -> claude-plan/claude-sonnet-5-5",
		]);
		expect(settings.getDefaultProvider()).toBe(CLAUDE_PLAN_PROVIDER);
	});

	/** A machine as 0.6.102 left it: the old sign-in stored, and Claude Opus 5.5 as the default model. */
	function oldMachine(withMarker: boolean) {
		const workspace = createIsolatedCliWorkspace("relay-switch-");
		writeFileSync(
			join(workspace.agentDir, "auth.json"),
			JSON.stringify({
				anthropic: {
					type: "oauth",
					access: "fake-access",
					refresh: "fake-refresh",
					expires: Date.now() + 3_600_000,
				},
				...(withMarker ? { [CLAUDE_PLAN_PROVIDER]: { ...CLAUDE_PLAN_CREDENTIAL } } : {}),
			}),
		);
		writeFileSync(
			join(workspace.agentDir, "settings.json"),
			JSON.stringify({
				defaultProvider: "anthropic",
				defaultModel: "claude-opus-5-5",
				// The download a missing Claude starts: a stand-in npm that fails at once, so nothing reaches npm.
				npmCommand: [process.execPath, "-e", "process.exit(1)"],
				// M04's waits (8 s, 16 s, then 30 s) would outlast the CLI's timeout; the failure is the point here.
				retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 10 },
			}),
		);
		return workspace;
	}

	it("`relay -p` before the switch fails fast with `relay login claude`, before any request", async () => {
		const workspace = oldMachine(false);
		const result = await runIsolatedCli(
			workspace,
			["--print", "--provider", "anthropic", "--model", "claude-opus-5-5", "hello"],
			{
				daemon: false,
			},
		);
		expect(result.code, result.stderr).toBe(1);
		expect(result.stderr).toContain("run `relay login claude` once to keep using your Claude plan");
		// Nothing moved: the machine has not signed in to the plan.
		expect(JSON.parse(readFileSync(join(workspace.agentDir, "settings.json"), "utf8"))).toMatchObject({
			defaultProvider: "anthropic",
		});
		expect(readLines(workspace.requestLog)).toEqual([]);
		expect(readLines(workspace.networkLog)).toEqual([]);
	}, 60_000);

	it("`relay -p` after the switch moves the saved default to the Claude plan and runs it there", async () => {
		const workspace = oldMachine(true);
		const result = await runIsolatedCli(workspace, ["--print", "hello"], { daemon: false });
		expect(result.stderr).toContain(
			"Saved model choices now use your Claude plan: default model: anthropic/claude-opus-5-5 -> claude-plan/claude-opus-5-5",
		);
		const settings = JSON.parse(readFileSync(join(workspace.agentDir, "settings.json"), "utf8"));
		expect(settings).toMatchObject({ defaultProvider: CLAUDE_PLAN_PROVIDER, defaultModel: "claude-opus-5-5" });
		// The scratch machine has no Claude runtime: the run reaches the route, which downloads it with no question and
		// one line on stderr (here a stand-in npm fails at once), rather than the old sign-in's refusal. Nothing went out.
		expect(result.stderr + result.stdout).not.toContain("Run `relay login claude` once to keep using");
		expect(result.stderr).toMatch(/Getting Claude ready \(one-time, about \d+ MB\)…/);
		expect(result.stderr).toContain("Couldn't get Claude ready.");
		expect(readLines(workspace.networkLog)).toEqual([]);
	}, 60_000);
});

describe("4. after an update", () => {
	it("`relay update` says what to run while the old sign-in is stored or the first start has not asked yet", () => {
		const line =
			"Your old Claude Pro/Max sign-in was replaced. Run `relay login claude` once to keep using your Claude plan, or start relay and it will ask.";
		expect(claudePlanUpdateReminder(agentDir, {})).toBeUndefined();

		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ anthropic: { type: "oauth", access: "fake", refresh: "fake", expires: 1 } }),
		);
		expect(claudePlanUpdateReminder(agentDir, {})).toBe(line);
		expect(claudePlanUpdateReminder(agentDir, { RELAY_CLAUDE_PLAN: "0" })).toBeUndefined();

		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "test-key" } }));
		expect(claudePlanUpdateReminder(agentDir, {})).toBeUndefined();

		markRemoved(false);
		expect(claudePlanUpdateReminder(agentDir, {})).toBe(line);
		markRemoved(true);
		expect(claudePlanUpdateReminder(agentDir, {})).toBeUndefined();
	});

	it("the installer says the same, reading only the shape of auth.json", () => {
		const installer = readFileSync(resolve(__dirname, "../../../../install.sh"), "utf8");
		const functions = ["relay_has_old_claude_sign_in", "print_relay_claude_plan_reminder"].map((name) => {
			const match = installer.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m"));
			expect(match, name).not.toBeNull();
			return match![0];
		});
		const run = () =>
			execFileSync("sh", ["-c", `relay_cmd=relay\n${functions.join("\n")}\nprint_relay_claude_plan_reminder`], {
				env: { PATH: process.env.PATH, HOME: dir, RELAY_CODING_AGENT_DIR: agentDir },
				encoding: "utf8",
			});
		const line =
			"Your old Claude Pro/Max sign-in was replaced. Run `relay login claude` once to keep using your Claude plan, or start relay and it will ask.";

		expect(run()).toBe("");
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify(
				{ anthropic: { type: "oauth", access: "fake", refresh: "fake", expires: 1 }, openai: { type: "api_key" } },
				null,
				2,
			),
		);
		expect(run()).toBe(`\n${line}\n`);
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ anthropic: { type: "api_key", key: "test" } }, null, 2),
		);
		expect(run()).toBe("");
		markRemoved(false);
		expect(run()).toBe(`\n${line}\n`);
		markRemoved(true);
		expect(run()).toBe("");
	});
});
