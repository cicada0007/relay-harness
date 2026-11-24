/**
 * The Claude plan route's delegated sign-in (core/claude-plan/auth.ts), its provider and model list
 * (core/claude-plan/provider.ts) and its kill switch, against a stand-in Claude Code binary (stub-claude.ts) passed as
 * the `claude.executable` override. Nothing runs a real Claude Code, a real login or a model call.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getApiProvider, resetApiProviders } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage, EXTERNAL_CREDENTIAL_API_KEY } from "../../src/core/auth-storage.js";
import {
	CLAUDE_NOT_SIGNED_IN,
	CLAUDE_PLAN_CREDENTIAL,
	CLAUDE_PLAN_INSTALLED_LINE,
	CLAUDE_PLAN_SIGN_IN_NEEDS_TERMINAL,
	CLAUDE_PLAN_SUBSCRIPTION_ONLY,
	type ClaudeInteractiveRunner,
	type ClaudePlanInitializer,
	checkClaudePlanConnection,
	classifyClaudePlanAccount,
	claudePlanAccountProblem,
	claudePlanCredentialProblem,
	claudePlanInstallLine,
	claudePlanSignedInLine,
	describeClaudePlanFailure,
	describeSubscription,
	findClaudePlanExecutable,
	hasClaudePlanMarker,
	isClaudeAccountLogin,
	parseClaudeAuthStatus,
	readClaudeAuthStatus,
	removeClaudePlanMarker,
	signInToClaudePlan,
	signOutOfClaudeCode,
} from "../../src/core/claude-plan/auth.js";
import {
	CLAUDE_PLAN_API,
	CLAUDE_PLAN_PROVIDER,
	CLAUDE_PLAN_REMOTE_OFF_MESSAGE,
	claudePlanClaudeCodeVersion,
	claudePlanSwitch,
	forgetClaudePlanExecutable,
} from "../../src/core/claude-plan/provider.js";
import {
	CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
	CLAUDE_AGENT_SDK_VERSION,
	ClaudePlanRuntimeError,
	detectClaudeCodePlatform,
	type EnsureClaudeAgentSdkRuntimeOptions,
	type RuntimeInstallRequest,
} from "../../src/core/claude-plan/runtime.js";
import { CLAUDE_AGENT_SDK_BINARIES } from "../../src/core/claude-plan/runtime-lock.generated.js";
import { configureClaudePlanStream } from "../../src/core/claude-plan/stream.js";
import { readModelCatalogClaudePlanEnabled } from "../../src/core/model-catalog-cache.js";
import { describeUnavailableModel, ModelRegistry } from "../../src/core/model-registry.js";
import { checkProviderConnection, PROVIDER_CHECKS_FILE } from "../../src/core/provider-check.js";
import { CANNED_AUTH_STATUS, CLAUDE_CODE_UPDATE_REFUSAL, REAL_SDK_ACCOUNT, writeStubClaude } from "./stub-claude.js";

/** What Relay says for a `claude.executable` too old to run, and for its own pinned Claude. */
const OWN_CLAUDE_UPDATE = "Your Claude Code needs an update: run `claude update`.";
const RELAY_CLAUDE_UPDATE = "Claude needs an update. Run `relay update` to get the newer Claude this Relay uses.";

const ON = { RELAY_CLAUDE_PLAN: "1" };

/**
 * The parent environment a test hands the sign-in: no RELAY_CLAUDE_PLAN (the route is on by default), a PATH, and
 * credentials that must never reach Claude Code.
 */
function parentEnv(home: string): NodeJS.ProcessEnv {
	return {
		HOME: home,
		PATH: process.env.PATH,
		ANTHROPIC_API_KEY: "fake-anthropic-key",
		ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
		CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token",
		OPENAI_API_KEY: "fake-openai-key",
	};
}

/** Runs the stub's `auth login` the way the terminal would, with stdio captured instead of inherited. */
const runLoginQuietly: ClaudeInteractiveRunner = (binary, args, options) =>
	new Promise((resolve) => {
		execFile(binary, [...args], { env: options.env, cwd: options.cwd }, (error) =>
			resolve(error ? ((error as { code?: number }).code ?? 1) : 0),
		);
	});

let dir: string;
let agentDir: string;
let authPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "rl-cp-"));
	agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	authPath = join(agentDir, "auth.json");
	forgetClaudePlanExecutable();
	resetApiProviders();
});

afterEach(() => {
	vi.unstubAllEnvs();
	forgetClaudePlanExecutable();
	resetApiProviders();
	rmSync(dir, { recursive: true, force: true });
});

describe("claude auth status", () => {
	it("keeps loggedIn, the method and the plan, and never the email or organization", () => {
		const status = parseClaudeAuthStatus(JSON.stringify(CANNED_AUTH_STATUS.max, null, 2));
		expect(status).toEqual({
			loggedIn: true,
			authMethod: "claude.ai",
			apiProvider: "firstParty",
			subscriptionType: "max",
		});
		expect(JSON.stringify(status)).not.toContain("person@example.com");
		expect(JSON.stringify(status)).not.toContain("Example Org");
		expect(parseClaudeAuthStatus("Not logged in · Please run /login")).toBeUndefined();
	});

	it("runs `auth status --json` in the scrubbed environment, with no Anthropic or provider credential", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const status = await readClaudeAuthStatus(stub.path, { agentDir, env: parentEnv(dir) });
		expect(status.loggedIn).toBe(true);
		const [call] = stub.calls();
		expect(call?.args).toEqual(["auth", "status", "--json"]);
		for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"]) {
			expect(call?.envNames).not.toContain(name);
		}
		expect(call?.envNames).toContain("HOME");
	});

	it("a Claude Code too old to run is said as an update, never as signed out or as no answer", async () => {
		const stub = writeStubClaude(dir, { state: "tooOld" });
		await expect(
			readClaudeAuthStatus(stub.path, { agentDir, env: parentEnv(dir), source: "own" }),
		).rejects.toMatchObject({ code: "update_required", message: OWN_CLAUDE_UPDATE });
		// Relay's own pinned Claude is updated by updating Relay, never with `claude update`.
		await expect(
			readClaudeAuthStatus(stub.path, { agentDir, env: parentEnv(dir), source: "bundled" }),
		).rejects.toMatchObject({ code: "update_required", message: RELAY_CLAUDE_UPDATE });
		// Exit 1 with nothing it recognises stays "did not say".
		stub.setState("hang");
		await expect(
			readClaudeAuthStatus(stub.path, { agentDir, env: parentEnv(dir), timeoutMs: 300 }),
		).rejects.toMatchObject({ code: "status_failed" });
	});

	it("gives up after the timeout instead of hanging", async () => {
		const stub = writeStubClaude(dir, { state: "hang" });
		await expect(
			readClaudeAuthStatus(stub.path, { agentDir, env: parentEnv(dir), timeoutMs: 300 }),
		).rejects.toMatchObject({ code: "status_failed", message: expect.stringContaining("did not answer") });
	});
});

describe("signInToClaudePlan", () => {
	function signIn(stubPath: string | undefined, overrides: Partial<Parameters<typeof signInToClaudePlan>[0]> = {}) {
		const runLogin = vi.fn(runLoginQuietly);
		const progress = vi.fn((_line: string) => {});
		const authStorage = AuthStorage.create(authPath);
		const result = signInToClaudePlan({
			authStorage,
			agentDir,
			env: parentEnv(dir),
			...(stubPath ? { executableOverride: stubPath } : {}),
			runLogin,
			progress,
			...overrides,
		});
		return { result, runLogin, progress, authStorage };
	}

	it("uses an existing Max login with no question, and stores only the marker at 0600", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const { result, runLogin, progress, authStorage } = signIn(stub.path);
		await expect(result).resolves.toMatchObject({
			kind: "connected",
			signedInNow: false,
			installed: false,
			status: { subscriptionType: "max" },
		});
		expect(runLogin).not.toHaveBeenCalled();
		// The override needs no download, so nothing is said about one.
		expect(progress).not.toHaveBeenCalled();
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toEqual(CLAUDE_PLAN_CREDENTIAL);
		const onDisk = readFileSync(authPath, "utf8");
		expect(JSON.parse(onDisk)).toEqual({ "claude-plan": { type: "external", source: "claude-code" } });
		expect(onDisk).not.toContain("person@example.com");
		expect(statSync(authPath).mode & 0o777).toBe(0o600);
		expect(claudePlanSignedInLine("max")).toBe("Signed in with your Claude Max plan.");
	});

	it("opens the browser sign-in (`claude auth login --claudeai`) when Claude is signed out, then checks again", async () => {
		const stub = writeStubClaude(dir, { state: "loggedOut", afterLogin: "max" });
		const { result, runLogin, progress, authStorage } = signIn(stub.path);
		await expect(result).resolves.toMatchObject({ kind: "connected", signedInNow: true });
		expect(runLogin).toHaveBeenCalledTimes(1);
		expect(runLogin.mock.calls[0]?.[1]).toEqual(["auth", "login", "--claudeai"]);
		expect(runLogin.mock.calls[0]?.[2].env).not.toHaveProperty("ANTHROPIC_API_KEY");
		expect(progress).toHaveBeenCalledWith("Opening the Claude sign-in page in your browser…");
		expect(stub.calls().map((call) => call.args.slice(0, 2).join(" "))).toEqual([
			"--version",
			"auth status",
			"auth login",
			"auth status",
		]);
		expect(hasClaudePlanMarker(authStorage)).toBe(true);
	});

	it("says what happened and what to do when the browser sign-in did not finish", async () => {
		const stub = writeStubClaude(dir, { state: "loggedOut" });
		const { result, authStorage } = signIn(stub.path, { runLogin: async () => 1 });
		await expect(result).rejects.toMatchObject({
			code: "login_failed",
			message:
				"The Claude sign-in didn't finish (exit code 1). Try again, and finish signing in on the page that opens.",
		});
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("a Claude Code too old to run asks for an update: no browser sign-in, no marker", async () => {
		const stub = writeStubClaude(dir, { state: "tooOld" });
		const { result, runLogin, authStorage } = signIn(stub.path);
		const error = await result.catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: "update_required", message: OWN_CLAUDE_UPDATE });
		expect(describeClaudePlanFailure(error)).toBe(OWN_CLAUDE_UPDATE);
		expect(runLogin).not.toHaveBeenCalled();
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("with nobody to open the sign-in page (a script), a signed-out Claude says what to run", async () => {
		const stub = writeStubClaude(dir, { state: "loggedOut" });
		const { result, authStorage } = signIn(stub.path, { runLogin: undefined });
		await expect(result).rejects.toMatchObject({
			code: "not_signed_in",
			message: CLAUDE_PLAN_SIGN_IN_NEEDS_TERMINAL,
		});
		expect(CLAUDE_PLAN_SIGN_IN_NEEDS_TERMINAL).toBe(
			"Claude isn't signed in. Run relay login claude in a terminal to open the sign-in page.",
		);
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
		expect(stub.calls().map((call) => call.args.slice(0, 2).join(" "))).not.toContain("auth login");
	});

	it.each([
		["an API key", "apiKey", "Claude on this computer is set up with an API key, not your Claude account."],
		[
			"an API key helper",
			"apiKeyHelper",
			"Claude on this computer is set up with an API key, not your Claude account.",
		],
		["a gateway", "gateway", "Claude on this computer is set up to use a company gateway, not your Claude account."],
		["a cloud provider", "bedrock", "Claude on this computer is set up to use bedrock, not your Claude account."],
	] as const)("refuses a Claude signed in with %s, saying the one thing to do", async (_label, state, what) => {
		const stub = writeStubClaude(dir, { state });
		const { result, runLogin, authStorage } = signIn(stub.path);
		await expect(result).rejects.toMatchObject({
			code: "wrong_credential",
			message: `${what} ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		});
		expect(runLogin).not.toHaveBeenCalled();
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("refuses a login that turns out to be an API key after the browser sign-in", async () => {
		const stub = writeStubClaude(dir, { state: "loggedOut", afterLogin: "apiKey" });
		const { result, authStorage } = signIn(stub.path);
		await expect(result).rejects.toMatchObject({ code: "wrong_credential" });
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("is off with the opt-out RELAY_CLAUDE_PLAN=0 (or false, off): runs nothing and downloads nothing", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const ensureRuntime = vi.fn();
		for (const value of ["0", "false", "off"]) {
			const { result } = signIn(undefined, { env: { ...parentEnv(dir), RELAY_CLAUDE_PLAN: value }, ensureRuntime });
			await expect(result).rejects.toMatchObject({ code: "disabled" });
		}
		expect(ensureRuntime).not.toHaveBeenCalled();
		expect(stub.calls()).toEqual([]);
	});

	it("downloads Claude without a question when it is missing: one line, then a tick", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const platform = detectClaudeCodePlatform() ?? "darwin-arm64";
		let request: RuntimeInstallRequest | undefined;
		const ensureRuntime = vi.fn(async (options: EnsureClaudeAgentSdkRuntimeOptions) => {
			request = {
				sdkVersion: CLAUDE_AGENT_SDK_VERSION,
				claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
				platform,
				installDir: join(agentDir, "runtimes", "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION),
				binaryBytes: 225_167_728,
			};
			// The real install asks consent only when nothing is installed; every sign-in answers yes.
			expect(await options.consent(request)).toBe(true);
			throw new ClaudePlanRuntimeError("npm_failed", "npm exit 1");
		});
		const { result, progress } = signIn(undefined, { ensureRuntime });
		await expect(result).rejects.toMatchObject({ code: "npm_failed" });
		expect(progress.mock.calls.map(([line]) => line)).toEqual([claudePlanInstallLine(request!)]);
		expect(claudePlanInstallLine({ platform: "darwin-arm64" })).toBe(
			"Getting Claude ready (one-time, about 165 MB)…",
		);
		expect(describeClaudePlanFailure(await result.catch((error: unknown) => error))).toBe(
			"Couldn't get Claude ready. Check your internet connection and try again.\nnpm exit 1",
		);
		expect(stub.calls()).toEqual([]);
	});

	it("says the done tick once a download it started is in place", async () => {
		writeStubClaude(dir, { state: "max" });
		const ensureRuntime = vi.fn(async (options: EnsureClaudeAgentSdkRuntimeOptions) => {
			await options.consent({
				sdkVersion: CLAUDE_AGENT_SDK_VERSION,
				claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
				platform: "darwin-arm64",
				installDir: agentDir,
				binaryBytes: 1,
			});
			// Installed, but this test has no real runtime to find afterwards.
			return undefined as never;
		});
		const { result, progress } = signIn(undefined, { ensureRuntime });
		await expect(result).rejects.toMatchObject({ code: "not_installed" });
		expect(progress.mock.calls.map(([line]) => line)).toEqual([
			"Getting Claude ready (one-time, about 165 MB)…",
			CLAUDE_PLAN_INSTALLED_LINE,
		]);
	});
});

describe("reading Claude's sign-in from its real answers", () => {
	it("reads the real `auth status` of a claude.ai Max login as signed in (authMethod is the source of truth)", () => {
		const real = parseClaudeAuthStatus(JSON.stringify(CANNED_AUTH_STATUS.max));
		expect(real).toEqual({
			loggedIn: true,
			authMethod: "claude.ai",
			apiProvider: "firstParty",
			subscriptionType: "max",
		});
		expect(isClaudeAccountLogin(real!)).toBe(true);
		expect(claudePlanCredentialProblem(real!)).toBeUndefined();
		// Claude's own "none" is no key.
		expect(isClaudeAccountLogin({ ...real!, apiKeySource: "none" })).toBe(true);
		expect(isClaudeAccountLogin({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" })).toBe(false);
	});

	it("reads the SDK's real account answer for a claude.ai Max login (no tokenSource) as signed in", () => {
		// Observed 2 Oct 2026 with the real binaries 2.1.283 and 2.1.286; the email and organization are placeholders.
		expect(REAL_SDK_ACCOUNT.claudeAiMax).not.toHaveProperty("tokenSource");
		expect(classifyClaudePlanAccount(REAL_SDK_ACCOUNT.claudeAiMax)).toEqual({
			kind: "signed_in",
			subscriptionType: "Claude Max",
		});
		expect(claudePlanAccountProblem(REAL_SDK_ACCOUNT.claudeAiMax)).toBeUndefined();
		// The plan alone, or the email alone, is enough.
		expect(classifyClaudePlanAccount({ subscriptionType: "Claude Pro", apiProvider: "firstParty" }).kind).toBe(
			"signed_in",
		);
		expect(classifyClaudePlanAccount({ email: "<email>" }).kind).toBe("signed_in");
		expect(classifyClaudePlanAccount({ tokenSource: "claude.ai" }).kind).toBe("signed_in");
	});

	it("reads the SDK's signed-out answer as signed out, and an answer that settles nothing as unknown", () => {
		expect(classifyClaudePlanAccount(REAL_SDK_ACCOUNT.signedOut)).toEqual({ kind: "signed_out" });
		expect(claudePlanAccountProblem(REAL_SDK_ACCOUNT.signedOut)).toBe(CLAUDE_NOT_SIGNED_IN);
		expect(classifyClaudePlanAccount({})).toEqual({ kind: "unknown" });
		expect(classifyClaudePlanAccount({ apiProvider: "firstParty", apiKeySource: "none" })).toEqual({
			kind: "unknown",
		});
	});

	it("refuses only a real API key, gateway or cloud source", () => {
		const refused = (account: Parameters<typeof classifyClaudePlanAccount>[0]) => classifyClaudePlanAccount(account);
		expect(refused(REAL_SDK_ACCOUNT.apiKeyInEnvironment)).toEqual({
			kind: "refused",
			message: `Claude on this computer is set up with an API key, not your Claude account. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		});
		expect(refused({ apiProvider: "gateway" })).toMatchObject({
			kind: "refused",
			message: expect.stringContaining("company gateway"),
		});
		expect(refused({ apiProvider: "bedrock", subscriptionType: "Claude Max" })).toMatchObject({ kind: "refused" });
		expect(refused({ tokenSource: "apiKeyHelper" })).toMatchObject({ kind: "refused" });
		// A claude.ai login with a key it does not use is not a key: `auth status` settles which one Claude signs with.
		expect(refused({ apiProvider: "firstParty", apiKeySource: "none", subscriptionType: "Claude Max" }).kind).toBe(
			"signed_in",
		);
	});

	it.each([
		["max", "Max"],
		["Claude Max", "Max"],
		["pro", "Pro"],
		["Claude Pro", "Pro"],
		["claude_max", "Max"],
		["team", "Team"],
		["enterprise", "Enterprise"],
		["none", undefined],
		[undefined, undefined],
	])("names the plan %j as %j", (raw, plan) => {
		expect(describeSubscription(raw)).toBe(plan);
	});
});

describe("the auth.json marker", () => {
	it("round-trips at 0600 and reads as configured, with the <authenticated> sentinel for the key", async () => {
		const storage = AuthStorage.create(authPath);
		storage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
		expect(statSync(authPath).mode & 0o777).toBe(0o600);
		const reloaded = AuthStorage.create(authPath);
		expect(reloaded.get(CLAUDE_PLAN_PROVIDER)).toEqual({ type: "external", source: "claude-code" });
		expect(reloaded.hasAuth(CLAUDE_PLAN_PROVIDER)).toBe(true);
		expect(reloaded.getAuthStatus(CLAUDE_PLAN_PROVIDER)).toEqual({ configured: true, source: "stored" });
		expect(await reloaded.getApiKey(CLAUDE_PLAN_PROVIDER)).toBe(EXTERNAL_CREDENTIAL_API_KEY);
		expect(EXTERNAL_CREDENTIAL_API_KEY).toBe("<authenticated>");
		removeClaudePlanMarker(reloaded);
		expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({});
		expect(statSync(authPath).mode & 0o777).toBe(0o600);
	});
});

describe("the claude-plan provider in the model registry", () => {
	function registry(options: { marker?: boolean; catalogPath?: string } = {}): ModelRegistry {
		const storage = AuthStorage.inMemory(options.marker === false ? {} : { "claude-plan": CLAUDE_PLAN_CREDENTIAL });
		return ModelRegistry.create(storage, join(dir, "models.json"), options.catalogPath);
	}

	it("lists every anthropic model again under claude-plan, with the minimum Claude Code version", () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		const models = registry().getAll();
		const anthropic = models.filter((model) => model.provider === "anthropic");
		const plan = models.filter((model) => model.provider === CLAUDE_PLAN_PROVIDER);
		expect(plan.map((model) => model.id)).toEqual(anthropic.map((model) => model.id));
		const sonnet = plan.find((model) => model.id === "claude-sonnet-5-5");
		const opus = anthropic.find((model) => model.id === "claude-opus-5-5");
		expect(sonnet).toMatchObject({ api: CLAUDE_PLAN_API, minClaudeCodeVersion: "2.1.284" });
		expect(plan.find((model) => model.id === "claude-opus-5-5")?.name).toBe(`${opus?.name} (Claude plan)`);
		expect(registry().getProviderDisplayName(CLAUDE_PLAN_PROVIDER)).toBe("Claude plan");
	});

	it("runs every model on the pinned Claude Code, and greys out what an older override cannot run", async () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		expect(claudePlanClaudeCodeVersion()).toBe(CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION);
		const pinned = registry();
		const available = (r: ModelRegistry) =>
			r
				.getAvailable()
				.filter((model) => model.provider === CLAUDE_PLAN_PROVIDER)
				.map((model) => model.id);
		expect(available(pinned)).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5"]));
		expect(pinned.getUnavailableModels().filter((model) => model.provider === CLAUDE_PLAN_PROVIDER)).toEqual([]);

		const stub = writeStubClaude(dir, { version: "2.1.282", state: "max" });
		await findClaudePlanExecutable({ agentDir, env: parentEnv(dir), executableOverride: stub.path });
		expect(claudePlanClaudeCodeVersion()).toBe("2.1.282");
		const older = registry();
		expect(available(older)).toContain("claude-opus-5-5");
		expect(available(older)).not.toContain("claude-sonnet-5-5");
		const reason = "needs Claude Code 2.1.284 or newer; Relay's Claude plan runtime has 2.1.282";
		const unavailable = older.getUnavailableModels().filter((model) => model.provider === CLAUDE_PLAN_PROVIDER);
		expect(unavailable.map((model) => [model.id, model.unavailableReason])).toEqual([
			["claude-haiku-5-5", "needs Claude Code 2.1.293 or newer; Relay's Claude plan runtime has 2.1.282"],
			["claude-sonnet-5-5", reason],
		]);
		expect(older.getUnavailableReason({ provider: CLAUDE_PLAN_PROVIDER, id: "claude-sonnet-5-5" })).toBe(reason);
		expect(describeUnavailableModel({ provider: CLAUDE_PLAN_PROVIDER, id: "claude-sonnet-5-5" }, reason)).toBe(
			`claude-plan/claude-sonnet-5-5 ${reason}.`,
		);
		// Without the marker nothing is listed as unavailable: the machine has no credential for the route.
		expect(registry({ marker: false }).getUnavailableModels()).toEqual([]);
	});

	it("registers the claude-agent-sdk api with the Claude plan stream, which downloads a missing Claude with one line", async () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		const model = registry().find(CLAUDE_PLAN_PROVIDER, "claude-opus-5-5")!;
		const provider = getApiProvider(CLAUDE_PLAN_API);
		expect(provider).toBeDefined();
		// A run without a screen: no question, the one line, and the failure in plain words when the download fails.
		const lines: string[] = [];
		const ensureRuntime = vi.fn(async (options: EnsureClaudeAgentSdkRuntimeOptions) => {
			await options.consent({
				sdkVersion: CLAUDE_AGENT_SDK_VERSION,
				claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
				platform: "darwin-arm64",
				installDir: agentDir,
				binaryBytes: 1,
			});
			throw new ClaudePlanRuntimeError("npm_failed", "npm exit 1");
		});
		configureClaudePlanStream({
			agentDir,
			env: { RELAY_CLAUDE_PLAN: "1" },
			ensureRuntime,
			onInstall: (event) => lines.push(`${event.phase}: ${event.line}`),
		});
		try {
			for (const stream of [provider!.stream, provider!.streamSimple]) {
				const result = await stream(model, { messages: [{ role: "user", content: "q", timestamp: 0 }] }).result();
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain(
					"Couldn't get Claude ready. Check your internet connection and try again.",
				);
			}
			expect(ensureRuntime).toHaveBeenCalledTimes(2);
			expect(lines).toEqual([
				"start: Getting Claude ready (one-time, about 165 MB)…",
				"start: Getting Claude ready (one-time, about 165 MB)…",
			]);
		} finally {
			configureClaudePlanStream({});
		}
	});

	it("never downloads in the stream while the route is opted out or switched off remotely", async () => {
		const ensureRuntime = vi.fn();
		configureClaudePlanStream({ agentDir, env: { RELAY_CLAUDE_PLAN: "0" }, ensureRuntime });
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		const model = registry().find(CLAUDE_PLAN_PROVIDER, "claude-opus-5-5")!;
		try {
			const off = await getApiProvider(CLAUDE_PLAN_API)!
				.stream(model, { messages: [{ role: "user", content: "q", timestamp: 0 }] })
				.result();
			expect(off.errorMessage).toContain("RELAY_CLAUDE_PLAN");
			mkdirSync(join(agentDir, "catalog"), { recursive: true });
			writeFileSync(
				join(agentDir, "catalog", "models.json"),
				JSON.stringify({
					version: 1,
					url: "https://example.invalid/models/catalog.v1.json",
					checkedAt: Date.now(),
					payload: { schemaVersion: 1, models: [], claudePlan: { enabled: false } },
				}),
			);
			configureClaudePlanStream({ agentDir, env: { RELAY_CLAUDE_PLAN: "1" }, ensureRuntime });
			const remote = await getApiProvider(CLAUDE_PLAN_API)!
				.stream(model, { messages: [{ role: "user", content: "q", timestamp: 0 }] })
				.result();
			expect(remote.errorMessage).toContain("switched off");
			expect(ensureRuntime).not.toHaveBeenCalled();
		} finally {
			configureClaudePlanStream({});
		}
	});

	it("with RELAY_CLAUDE_PLAN unset lists the claude-plan models: the route is on by default", () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", undefined);
		const models = registry().getAll();
		expect(models.some((model) => model.provider === CLAUDE_PLAN_PROVIDER)).toBe(true);
		expect(
			registry()
				.getAvailable()
				.some((model) => model.provider === CLAUDE_PLAN_PROVIDER),
		).toBe(true);
		expect(getApiProvider(CLAUDE_PLAN_API)).toBeDefined();
	});

	it("with the opt-out RELAY_CLAUDE_PLAN=0 lists nothing, registers nothing, and ignores a stored marker", () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "0");
		const withMarker = registry();
		expect(withMarker.getAll().some((model) => model.provider === CLAUDE_PLAN_PROVIDER)).toBe(false);
		expect(withMarker.getAvailable().some((model) => model.provider === CLAUDE_PLAN_PROVIDER)).toBe(false);
		expect(withMarker.getUnavailableModels()).toEqual([]);
		expect(getApiProvider(CLAUDE_PLAN_API)).toBeUndefined();
		// The rest of the list is exactly what a registry without the marker lists.
		const plain = registry({ marker: false });
		expect(withMarker.getAll().map((model) => `${model.provider}/${model.id}`)).toEqual(
			plain.getAll().map((model) => `${model.provider}/${model.id}`),
		);
	});
});

describe("the kill switch", () => {
	function writeCatalog(claudePlan: unknown): string {
		const path = join(dir, "catalog", "models.json");
		mkdirSync(join(dir, "catalog"), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				url: "https://example.invalid/models/catalog.v1.json",
				checkedAt: Date.now(),
				payload: { schemaVersion: 1, models: [], ...(claudePlan === undefined ? {} : { claudePlan }) },
			}),
		);
		return path;
	}

	it("reads claudePlan.enabled from the downloaded catalogue", () => {
		expect(readModelCatalogClaudePlanEnabled(undefined)).toBeUndefined();
		expect(readModelCatalogClaudePlanEnabled(join(dir, "missing.json"))).toBeUndefined();
		expect(readModelCatalogClaudePlanEnabled(writeCatalog(undefined))).toBeUndefined();
		expect(readModelCatalogClaudePlanEnabled(writeCatalog({ enabled: "no" }))).toBeUndefined();
		expect(readModelCatalogClaudePlanEnabled(writeCatalog({ enabled: false }))).toBe(false);
		expect(readModelCatalogClaudePlanEnabled(writeCatalog({ enabled: true }))).toBe(true);
	});

	it("turns the route off remotely, with an explanation, but never on", () => {
		const off = writeCatalog({ enabled: false });
		expect(claudePlanSwitch({ env: ON, catalogPath: off })).toEqual({
			active: false,
			reason: "remote",
			message: CLAUDE_PLAN_REMOTE_OFF_MESSAGE,
		});
		// The default (no RELAY_CLAUDE_PLAN) is switched off remotely the same way.
		expect(claudePlanSwitch({ env: {}, catalogPath: off })).toMatchObject({ active: false, reason: "remote" });
		const on = writeCatalog({ enabled: true });
		// The catalogue never turns on what the local opt-out turned off.
		expect(claudePlanSwitch({ env: { RELAY_CLAUDE_PLAN: "0" }, catalogPath: on })).toMatchObject({
			active: false,
			reason: "flag",
		});
		expect(claudePlanSwitch({ env: {}, catalogPath: on })).toEqual({ active: true });
		expect(claudePlanSwitch({ env: {}, catalogPath: writeCatalog(undefined) })).toEqual({ active: true });
		expect(claudePlanSwitch({ env: ON, catalogPath: on })).toEqual({ active: true });
	});

	it("keeps the registry's claude-plan models out while switched off remotely", () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		const storage = AuthStorage.inMemory({ "claude-plan": CLAUDE_PLAN_CREDENTIAL });
		const off = ModelRegistry.create(storage, join(dir, "models.json"), writeCatalog({ enabled: false }));
		expect(off.getAll().some((model) => model.provider === CLAUDE_PLAN_PROVIDER)).toBe(false);
		const on = ModelRegistry.create(storage, join(dir, "models.json"), writeCatalog({ enabled: true }));
		expect(on.getAll().some((model) => model.provider === CLAUDE_PLAN_PROVIDER)).toBe(true);
	});

	it("refuses to sign in while switched off remotely", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		await expect(
			signInToClaudePlan({
				authStorage: AuthStorage.create(authPath),
				agentDir,
				env: parentEnv(dir),
				catalogPath: writeCatalog({ enabled: false }),
				executableOverride: stub.path,
				runLogin: runLoginQuietly,
			}),
		).rejects.toMatchObject({ code: "disabled", message: CLAUDE_PLAN_REMOTE_OFF_MESSAGE });
		expect(stub.calls()).toEqual([]);
	});
});

describe("the connection check, with no model call", () => {
	/** A runtime that reads as installed (the marker the installer writes), so the SDK path is taken. */
	function fakeInstalledRuntime(): boolean {
		const platform = detectClaudeCodePlatform();
		const pinned = platform ? CLAUDE_AGENT_SDK_BINARIES[platform] : undefined;
		if (!platform || !pinned) return false;
		const installDir = join(agentDir, "runtimes", "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION);
		const binaryDir = join(installDir, "node_modules", `@anthropic-ai/claude-agent-sdk-${platform}`);
		const sdkDir = join(installDir, "node_modules", "@anthropic-ai/claude-agent-sdk");
		mkdirSync(binaryDir, { recursive: true });
		mkdirSync(sdkDir, { recursive: true });
		writeFileSync(join(binaryDir, pinned.binary), "not a real binary");
		writeFileSync(join(sdkDir, "sdk.mjs"), "export {};\n");
		const info = statSync(join(binaryDir, pinned.binary));
		writeFileSync(
			join(installDir, ".relay-runtime.json"),
			JSON.stringify({
				schema: 1,
				sdkVersion: CLAUDE_AGENT_SDK_VERSION,
				claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
				platform,
				binary: join("node_modules", `@anthropic-ai/claude-agent-sdk-${platform}`, pinned.binary),
				sha256: pinned.sha256,
				size: info.size,
				mtimeMs: info.mtimeMs,
				installedAt: new Date().toISOString(),
			}),
		);
		return true;
	}

	it("asks Claude's start-up answer through the SDK and passes the real claude.ai Max account (no tokenSource)", async () => {
		if (!fakeInstalledRuntime()) return;
		const stub = writeStubClaude(dir, { state: "max" });
		const initialize = vi.fn(async (_input: Parameters<ClaudePlanInitializer>[0]) => ({
			account: { ...REAL_SDK_ACCOUNT.claudeAiMax },
			models: ["claude-opus-5-5"],
		}));
		const check = await checkClaudePlanConnection({
			agentDir,
			env: parentEnv(dir),
			executableOverride: stub.path,
			initialize,
		});
		expect(check).toMatchObject({ provider: CLAUDE_PLAN_PROVIDER, outcome: "ok" });
		expect(initialize).toHaveBeenCalledTimes(1);
		const input = initialize.mock.calls[0]?.[0];
		expect(input?.executable.path).toBe(stub.path);
		expect(input?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
		expect(input?.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
		// The same folder chat runs Claude in.
		expect(input?.cwd).toBe(join(agentDir, "claude-plan", "workspace"));
		// A signed-in account answer settles it: `auth status` is not asked.
		expect(stub.calls().map((call) => call.args[0])).toEqual(["--version"]);
	});

	it("never fails the check while `auth status` says Claude is signed in with a Claude account", async () => {
		if (!fakeInstalledRuntime()) return;
		const stub = writeStubClaude(dir, { state: "max" });
		// Account answers that do not settle it, or that disagree with `auth status`: the source of truth wins.
		for (const account of [{}, { apiProvider: "firstParty" }, { ...REAL_SDK_ACCOUNT.signedOut }]) {
			const check = await checkClaudePlanConnection({
				agentDir,
				env: parentEnv(dir),
				executableOverride: stub.path,
				initialize: async () => ({ account, models: [] }),
			});
			expect(check).toMatchObject({ outcome: "ok" });
		}
		expect(stub.calls().map((call) => call.args.slice(0, 2).join(" "))).toContain("auth status");
	});

	it.each([
		[REAL_SDK_ACCOUNT.signedOut, "loggedOut", CLAUDE_NOT_SIGNED_IN],
		[
			REAL_SDK_ACCOUNT.apiKeyInEnvironment,
			"max",
			`Claude on this computer is set up with an API key, not your Claude account. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		],
		[
			{ apiProvider: "gateway" },
			"max",
			`Claude on this computer is set up to use a company gateway, not your Claude account. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		],
	] as const)("fails the check for the account %j when it is really so", async (account, state, error) => {
		if (!fakeInstalledRuntime()) return;
		const stub = writeStubClaude(dir, { state });
		const check = await checkClaudePlanConnection({
			agentDir,
			env: parentEnv(dir),
			executableOverride: stub.path,
			initialize: async () => ({ account: { ...account }, models: [] }),
		});
		expect(check).toMatchObject({ outcome: "failed", error });
	});

	it("uses `claude auth status` where an override runs without the SDK runtime", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const run = (env: NodeJS.ProcessEnv = parentEnv(dir)) =>
			checkClaudePlanConnection({ agentDir, env, executableOverride: stub.path });
		await expect(run()).resolves.toMatchObject({ outcome: "ok" });
		stub.setState("apiKeyHelper");
		await expect(run()).resolves.toMatchObject({
			outcome: "failed",
			error: `Claude on this computer is set up with an API key, not your Claude account. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		});
		stub.setState("loggedOut");
		await expect(run()).resolves.toMatchObject({ outcome: "failed", error: CLAUDE_NOT_SIGNED_IN });
		await expect(run({ PATH: process.env.PATH, RELAY_CLAUDE_PLAN: "0" })).resolves.toMatchObject({
			outcome: "failed",
			error: expect.stringContaining("RELAY_CLAUDE_PLAN"),
		});
	});

	it("a Claude Code too old to run fails the check with the update, never as not signed in", async () => {
		const stub = writeStubClaude(dir, { state: "tooOld" });
		// Without the SDK runtime: `auth status` refuses.
		await expect(
			checkClaudePlanConnection({ agentDir, env: parentEnv(dir), executableOverride: stub.path }),
		).resolves.toMatchObject({ outcome: "failed", error: OWN_CLAUDE_UPDATE });
		if (!fakeInstalledRuntime()) return;
		// Through the SDK: the process exits at start-up and the SDK's error carries what it printed.
		const check = await checkClaudePlanConnection({
			agentDir,
			env: parentEnv(dir),
			executableOverride: stub.path,
			initialize: async () => {
				throw new Error(`Claude Code process exited with code 1. stderr: ${CLAUDE_CODE_UPDATE_REFUSAL}`);
			},
		});
		expect(check).toMatchObject({ outcome: "failed", error: OWN_CLAUDE_UPDATE });
		expect(check?.error).not.toBe(CLAUDE_NOT_SIGNED_IN);
	});

	it("says the runtime is missing when there is neither a runtime nor an override", async () => {
		await expect(checkClaudePlanConnection({ agentDir, env: parentEnv(dir) })).resolves.toMatchObject({
			outcome: "failed",
			error: expect.stringContaining("Claude isn't set up on this computer yet."),
		});
	});

	it("times out instead of waiting on a Claude Code that does not answer", async () => {
		const stub = writeStubClaude(dir, { state: "hang" });
		await expect(
			checkClaudePlanConnection({ agentDir, env: parentEnv(dir), executableOverride: stub.path, timeoutMs: 1500 }),
		).resolves.toMatchObject({ outcome: "timeout" });
	});

	it("replaces the provider test's model call for claude-plan, and records the result", async () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		const storage = AuthStorage.inMemory({ "claude-plan": CLAUDE_PLAN_CREDENTIAL });
		const registry = ModelRegistry.create(storage, join(dir, "models.json"));
		const complete = vi.fn();
		const checkClaudePlan = vi.fn(async () => ({
			provider: CLAUDE_PLAN_PROVIDER,
			outcome: "ok" as const,
			latencyMs: 40,
			checkedAt: new Date(0).toISOString(),
		}));
		const check = await checkProviderConnection({
			registry,
			provider: CLAUDE_PLAN_PROVIDER,
			agentDir,
			complete,
			claudeExecutable: "/opt/claude",
			checkClaudePlan,
		});
		expect(check).toMatchObject({ provider: CLAUDE_PLAN_PROVIDER, outcome: "ok" });
		expect(complete).not.toHaveBeenCalled();
		expect(checkClaudePlan).toHaveBeenCalledWith(
			expect.objectContaining({ agentDir, executableOverride: "/opt/claude" }),
		);
		expect(JSON.parse(readFileSync(join(agentDir, PROVIDER_CHECKS_FILE), "utf8")).providers).toHaveProperty(
			CLAUDE_PLAN_PROVIDER,
		);
	});
});

describe("signing out of Claude", () => {
	it("runs `claude auth logout` only when asked to, through the same binary", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const result = await signOutOfClaudeCode({ agentDir, env: parentEnv(dir), executableOverride: stub.path });
		expect(result).toEqual({ ok: true, message: "Signed out of Claude on this computer." });
		expect(stub.calls().map((call) => call.args.join(" "))).toEqual(["--version", "auth logout"]);
	});

	it("says what to run when Relay has no binary", async () => {
		const result = await signOutOfClaudeCode({ agentDir, env: parentEnv(dir) });
		expect(result.ok).toBe(false);
		expect(result.message).toContain("claude auth logout");
	});
});
