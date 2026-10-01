/**
 * The Claude plan route's delegated sign-in (core/claude-plan/auth.ts), its provider and model list
 * (core/claude-plan/provider.ts) and its kill switch, against a stand-in Claude Code binary (stub-claude.ts) passed as
 * the `claude.executable` override. Nothing runs a real Claude Code, a real login or a model call.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getApiProvider, resetApiProviders } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage, EXTERNAL_CREDENTIAL_API_KEY } from "../../src/core/auth-storage.js";
import {
	CLAUDE_PLAN_ADOPT_DECLINED,
	CLAUDE_PLAN_CREDENTIAL,
	CLAUDE_PLAN_SUBSCRIPTION_ONLY,
	type ClaudeInteractiveRunner,
	type ClaudePlanInitializer,
	checkClaudePlanConnection,
	claudePlanAccountProblem,
	claudePlanAdoptQuestion,
	claudePlanInstallConsent,
	describeRuntimeInstall,
	findClaudePlanExecutable,
	hasClaudePlanMarker,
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
	type RuntimeInstallRequest,
} from "../../src/core/claude-plan/runtime.js";
import { CLAUDE_AGENT_SDK_BINARIES } from "../../src/core/claude-plan/runtime-lock.generated.js";
import { configureClaudePlanStream } from "../../src/core/claude-plan/stream.js";
import { readModelCatalogClaudePlanEnabled } from "../../src/core/model-catalog-cache.js";
import { describeUnavailableModel, ModelRegistry } from "../../src/core/model-registry.js";
import { checkProviderConnection, PROVIDER_CHECKS_FILE } from "../../src/core/provider-check.js";
import { CANNED_AUTH_STATUS, writeStubClaude } from "./stub-claude.js";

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

	it("gives up after the timeout instead of hanging", async () => {
		const stub = writeStubClaude(dir, { state: "hang" });
		await expect(
			readClaudeAuthStatus(stub.path, { agentDir, env: parentEnv(dir), timeoutMs: 300 }),
		).rejects.toMatchObject({ code: "status_failed", message: expect.stringContaining("did not answer") });
	});
});

describe("signInToClaudePlan", () => {
	function signIn(stubPath: string, overrides: Partial<Parameters<typeof signInToClaudePlan>[0]> = {}) {
		const confirm = vi.fn(async () => true);
		const runLogin = vi.fn(runLoginQuietly);
		const consent = vi.fn((_request: RuntimeInstallRequest) => true);
		const authStorage = AuthStorage.create(authPath);
		const result = signInToClaudePlan({
			authStorage,
			agentDir,
			env: parentEnv(dir),
			executableOverride: stubPath,
			consent,
			confirmExistingLogin: confirm,
			runLogin,
			...overrides,
		});
		return { result, confirm, runLogin, consent, authStorage };
	}

	it("uses an existing Max login once the person says so, and stores only the marker at 0600", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const { result, confirm, runLogin, consent, authStorage } = signIn(stub.path);
		await expect(result).resolves.toMatchObject({ kind: "connected", signedInNow: false });
		expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ subscriptionType: "max" }));
		expect(runLogin).not.toHaveBeenCalled();
		// The override needs no runtime download.
		expect(consent).not.toHaveBeenCalled();
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toEqual(CLAUDE_PLAN_CREDENTIAL);
		const onDisk = readFileSync(authPath, "utf8");
		expect(JSON.parse(onDisk)).toEqual({ "claude-plan": { type: "external", source: "claude-code" } });
		expect(onDisk).not.toContain("person@example.com");
		expect(statSync(authPath).mode & 0o777).toBe(0o600);
	});

	it("asks before using the login, naming the plan, and connects nothing when the answer is no", async () => {
		expect(claudePlanAdoptQuestion({ subscriptionType: "max" })).toBe(
			"Use your Claude Code sign-in (Max) for Claude models in Relay? It is shared with your Claude Code.",
		);
		const stub = writeStubClaude(dir, { state: "max" });
		const { result, authStorage } = signIn(stub.path, { confirmExistingLogin: async () => false });
		await expect(result).resolves.toEqual({ kind: "declined", message: CLAUDE_PLAN_ADOPT_DECLINED });
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("runs `claude auth login --claudeai` when Claude Code is signed out, then checks again", async () => {
		const stub = writeStubClaude(dir, { state: "loggedOut", afterLogin: "max" });
		const { result, confirm, runLogin, authStorage } = signIn(stub.path);
		await expect(result).resolves.toMatchObject({ kind: "connected", signedInNow: true });
		expect(runLogin).toHaveBeenCalledTimes(1);
		expect(runLogin.mock.calls[0]?.[1]).toEqual(["auth", "login", "--claudeai"]);
		expect(runLogin.mock.calls[0]?.[2].env).not.toHaveProperty("ANTHROPIC_API_KEY");
		expect(confirm).not.toHaveBeenCalled();
		expect(stub.calls().map((call) => call.args.slice(0, 2).join(" "))).toEqual([
			"--version",
			"auth status",
			"auth login",
			"auth status",
		]);
		expect(hasClaudePlanMarker(authStorage)).toBe(true);
	});

	it("says so when `claude auth login` did not finish", async () => {
		const stub = writeStubClaude(dir, { state: "loggedOut" });
		const { result, authStorage } = signIn(stub.path, { runLogin: async () => 1 });
		await expect(result).rejects.toMatchObject({ code: "login_failed" });
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it.each([
		["an API key", "apiKey", "Claude Code is using an API key (ANTHROPIC_API_KEY)."],
		["an API key helper", "apiKeyHelper", "Claude Code is using an API key (apiKeyHelper)."],
		["a gateway", "gateway", "Claude Code is signed in to an enterprise gateway, not to claude.ai."],
		["a cloud provider", "bedrock", "Claude Code is set up to use bedrock, not a claude.ai login."],
	] as const)("refuses a Claude Code signed in with %s", async (_label, state, what) => {
		const stub = writeStubClaude(dir, { state });
		const { result, confirm, authStorage } = signIn(stub.path);
		await expect(result).rejects.toMatchObject({
			code: "wrong_credential",
			message: `${what} ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		});
		expect(confirm).not.toHaveBeenCalled();
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("refuses a login that turns out to be an API key after `claude auth login`", async () => {
		const stub = writeStubClaude(dir, { state: "loggedOut", afterLogin: "apiKey" });
		const { result, authStorage } = signIn(stub.path);
		await expect(result).rejects.toMatchObject({ code: "wrong_credential" });
		expect(authStorage.get(CLAUDE_PLAN_PROVIDER)).toBeUndefined();
	});

	it("is off with the opt-out RELAY_CLAUDE_PLAN=0 (or false, off), and runs nothing", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		for (const value of ["0", "false", "off"]) {
			const { result } = signIn(stub.path, { env: { ...parentEnv(dir), RELAY_CLAUDE_PLAN: value } });
			await expect(result).rejects.toMatchObject({ code: "disabled" });
		}
		expect(stub.calls()).toEqual([]);
	});

	it("asks before downloading the runtime, with versions, platform, folder and size, and installs nothing on no", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const platform = detectClaudeCodePlatform();
		if (!platform) return;
		const consent = vi.fn((_request: RuntimeInstallRequest) => false);
		const { result } = signIn(stub.path, { executableOverride: undefined, consent });
		await expect(result).rejects.toBeInstanceOf(ClaudePlanRuntimeError);
		await expect(result).rejects.toMatchObject({ code: "consent_refused" });
		const request = consent.mock.calls[0]?.[0];
		expect(request).toMatchObject({
			sdkVersion: CLAUDE_AGENT_SDK_VERSION,
			claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
			platform,
			installDir: join(agentDir, "runtimes", "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION),
		});
		const lines = describeRuntimeInstall(request!).join("\n");
		expect(lines).toContain(`Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION}`);
		expect(lines).toContain(`Claude Code ${CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION}, for ${platform}`);
		expect(lines).toContain(request!.installDir);
		expect(lines).toMatch(/about \d+ MB on disk/);
		expect(lines).toContain("https://code.claude.com/docs/en/legal-and-compliance");
		expect(stub.calls()).toEqual([]);
	});

	it("asks the same install question mid-session through a yes/no dialog", async () => {
		const request: RuntimeInstallRequest = {
			sdkVersion: CLAUDE_AGENT_SDK_VERSION,
			claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
			platform: "darwin-arm64",
			installDir: join(agentDir, "runtimes", "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION),
			binaryBytes: 200 * 1024 * 1024,
		};
		const confirm = vi.fn(async () => true);
		await expect(claudePlanInstallConsent(confirm)(request)).resolves.toBe(true);
		expect(confirm).toHaveBeenCalledWith(
			"Download Anthropic's Claude Agent SDK?",
			describeRuntimeInstall(request).join("\n"),
		);
		await expect(claudePlanInstallConsent(async () => false)(request)).resolves.toBe(false);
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
		expect(unavailable.map((model) => [model.id, model.unavailableReason])).toEqual([["claude-sonnet-5-5", reason]]);
		expect(older.getUnavailableReason({ provider: CLAUDE_PLAN_PROVIDER, id: "claude-sonnet-5-5" })).toBe(reason);
		expect(describeUnavailableModel({ provider: CLAUDE_PLAN_PROVIDER, id: "claude-sonnet-5-5" }, reason)).toBe(
			`claude-plan/claude-sonnet-5-5 ${reason}.`,
		);
		// Without the marker nothing is listed as unavailable: the machine has no credential for the route.
		expect(registry({ marker: false }).getUnavailableModels()).toEqual([]);
	});

	it("registers the claude-agent-sdk api with the Claude plan stream, which without a runtime says how to install it", async () => {
		vi.stubEnv("RELAY_CLAUDE_PLAN", "1");
		const model = registry().find(CLAUDE_PLAN_PROVIDER, "claude-opus-5-5")!;
		const provider = getApiProvider(CLAUDE_PLAN_API);
		expect(provider).toBeDefined();
		// No consent (a non-interactive run): nothing is installed, and the call fails with the one-line fix.
		configureClaudePlanStream({ agentDir, env: { RELAY_CLAUDE_PLAN: "1" } });
		try {
			for (const stream of [provider!.stream, provider!.streamSimple]) {
				const result = await stream(model, { messages: [{ role: "user", content: "q", timestamp: 0 }] }).result();
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain("not installed. Run relay login claude");
			}
			expect(existsSync(join(agentDir, "runtimes"))).toBe(false);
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
				consent: () => true,
				confirmExistingLogin: () => true,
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

	it("asks Claude Code's start-up answer through the SDK and passes a claude.ai login", async () => {
		if (!fakeInstalledRuntime()) return;
		const stub = writeStubClaude(dir, { state: "max" });
		const initialize = vi.fn(async (_input: Parameters<ClaudePlanInitializer>[0]) => ({
			account: { tokenSource: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" },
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
		// The SDK path never runs `auth status`.
		expect(stub.calls().map((call) => call.args[0])).toEqual(["--version"]);
	});

	it.each([
		[{ tokenSource: "none", apiProvider: "firstParty" }, "Claude Code is not signed in."],
		[
			{ tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
			`Claude Code is using an API key (ANTHROPIC_API_KEY). ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		],
		[
			{ apiProvider: "gateway" },
			`Claude Code is signed in to an enterprise gateway, not to claude.ai. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		],
	])("fails the check for the account %j", async (account, error) => {
		expect(claudePlanAccountProblem(account)).toBe(error);
		if (!fakeInstalledRuntime()) return;
		const stub = writeStubClaude(dir, { state: "max" });
		const check = await checkClaudePlanConnection({
			agentDir,
			env: parentEnv(dir),
			executableOverride: stub.path,
			initialize: async () => ({ account, models: [] }),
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
			error: `Claude Code is using an API key (apiKeyHelper). ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`,
		});
		stub.setState("loggedOut");
		await expect(run()).resolves.toMatchObject({ outcome: "failed", error: "Claude Code is not signed in." });
		await expect(run({ PATH: process.env.PATH, RELAY_CLAUDE_PLAN: "0" })).resolves.toMatchObject({
			outcome: "failed",
			error: expect.stringContaining("RELAY_CLAUDE_PLAN"),
		});
	});

	it("says the runtime is missing when there is neither a runtime nor an override", async () => {
		await expect(checkClaudePlanConnection({ agentDir, env: parentEnv(dir) })).resolves.toMatchObject({
			outcome: "failed",
			error: expect.stringContaining("not installed"),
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

describe("signing Claude Code out", () => {
	it("runs `claude auth logout` only when asked to, through the same binary", async () => {
		const stub = writeStubClaude(dir, { state: "max" });
		const result = await signOutOfClaudeCode({ agentDir, env: parentEnv(dir), executableOverride: stub.path });
		expect(result).toEqual({ ok: true, message: "Claude Code is signed out on this machine." });
		expect(stub.calls().map((call) => call.args.join(" "))).toEqual(["--version", "auth logout"]);
	});

	it("says what to run when Relay has no binary", async () => {
		const result = await signOutOfClaudeCode({ agentDir, env: parentEnv(dir) });
		expect(result.ok).toBe(false);
		expect(result.message).toContain("claude auth logout");
	});
});
