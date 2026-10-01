/**
 * Signing in to the Claude plan route, delegated to the person's own, unmodified Claude Code: Relay runs
 * `claude auth status` and `claude auth login` and stores only a marker that says to use that login
 * ({type: "external", source: "claude-code"} under `claude-plan` in auth.json). Relay never sees, stores or prints the
 * Claude credential or the account's email address.
 *
 * Confirmed against Claude Code 2.1.286 (the binary the pinned SDK ships):
 * - `auth status` prints JSON by default (`--json`; `--text` for prose) and exits 0 when logged in, 1 when not. The JSON
 *   carries loggedIn, authMethod ("claude.ai", "api_key", "api_key_helper", "oauth_token", "third_party" or "none"),
 *   apiProvider ("firstParty", "bedrock", "vertex", "foundry", ..., "gateway"), apiKeySource when a key is in play, and
 *   for a claude.ai login email, orgId, orgName and subscriptionType. Relay keeps loggedIn, authMethod, apiProvider,
 *   apiKeySource and subscriptionType only.
 * - `auth login` signs in through the browser; `--claudeai` (the default) asks for the Claude subscription, `--console`
 *   would ask for API billing instead. `auth logout` signs Claude Code out.
 * - The SDK's `initializationResult()` answers with the account (tokenSource, apiKeySource, apiProvider,
 *   subscriptionType) and the model list without sending a prompt, so the connection check makes no model call.
 *
 * GUARD. The route is for a Claude subscription login only. Where Claude Code's credential is an API key, an API key
 * helper, a gateway, a cloud provider or a token from the environment, the sign-in and the connection check refuse, so
 * nothing is billed to a key or a gateway behind the person's back.
 */
import { execFile, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, VERSION } from "../../config.js";
import type { AuthStorage, ExternalCredential } from "../auth-storage.js";
import type { ProviderCheck } from "../provider-check.js";
import { buildClaudePlanEnv } from "./env.js";
import {
	CLAUDE_PLAN_PROVIDER,
	CLAUDE_PLAN_PROVIDER_NAME,
	claudePlanSwitch,
	rememberClaudePlanExecutable,
} from "./provider.js";
import {
	type ClaudeAgentSdkRuntime,
	type ClaudeCodeExecutable,
	ClaudePlanRuntimeError,
	ensureClaudeAgentSdkRuntime,
	getInstalledClaudeAgentSdkRuntime,
	loadClaudeAgentSdk,
	type ResolveClaudeCodeExecutableOptions,
	type RuntimeInstallRequest,
	resolveClaudeCodeExecutable,
} from "./runtime.js";
import type { SdkAccountInfo, SdkUserMessage } from "./sdk-types.js";

/** The marker auth.json holds for the route: no secret, only where the login lives. */
export const CLAUDE_PLAN_CREDENTIAL: ExternalCredential = { type: "external", source: "claude-code" };

export const CLAUDE_AUTH_STATUS_TIMEOUT_MS = 5_000;
const CLAUDE_AUTH_LOGOUT_TIMEOUT_MS = 30_000;

/** What the refusal says whatever Claude Code's credential turned out to be. */
export const CLAUDE_PLAN_SUBSCRIPTION_ONLY =
	"The Claude plan route uses your Claude subscription login; for an API key use the Anthropic provider.";

/** Where Anthropic's terms for the SDK and Claude Code are (the SDK's own LICENSE.md points there). */
export const CLAUDE_AGENT_SDK_TERMS_URL = "https://code.claude.com/docs/en/legal-and-compliance";

export type ClaudePlanAuthErrorCode =
	| "status_failed"
	| "not_signed_in"
	| "wrong_credential"
	| "login_failed"
	| "no_terminal";

export class ClaudePlanAuthError extends Error {
	readonly code: ClaudePlanAuthErrorCode;

	constructor(code: ClaudePlanAuthErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "ClaudePlanAuthError";
		this.code = code;
	}
}

/** `claude auth status`, less everything that names the person (email, organization). */
export interface ClaudeAuthStatus {
	loggedIn: boolean;
	authMethod: string;
	apiProvider?: string;
	apiKeySource?: string;
	subscriptionType?: string;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Reads `claude auth status --json` output. Keeps loggedIn, authMethod, apiProvider, apiKeySource and
 * subscriptionType; the email, organization and paths are dropped here, before anything else sees them.
 */
export function parseClaudeAuthStatus(stdout: string): ClaudeAuthStatus | undefined {
	const start = stdout.indexOf("{");
	const end = stdout.lastIndexOf("}");
	if (start < 0 || end < start) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.slice(start, end + 1));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const raw = parsed as Record<string, unknown>;
	if (typeof raw.loggedIn !== "boolean") return undefined;
	const apiProvider = optionalString(raw.apiProvider);
	const apiKeySource = optionalString(raw.apiKeySource);
	const subscriptionType = optionalString(raw.subscriptionType);
	return {
		loggedIn: raw.loggedIn,
		authMethod: optionalString(raw.authMethod) ?? "none",
		...(apiProvider ? { apiProvider } : {}),
		...(apiKeySource ? { apiKeySource } : {}),
		...(subscriptionType ? { subscriptionType } : {}),
	};
}

/** What Claude Code is signed in with, when it is not a claude.ai login. Undefined for a claude.ai login. */
function describeOtherCredential(credential: {
	authMethod?: string;
	apiProvider?: string;
	apiKeySource?: string;
}): string | undefined {
	const provider = credential.apiProvider ?? "firstParty";
	if (provider === "gateway") return "Claude Code is signed in to an enterprise gateway, not to claude.ai.";
	if (provider !== "firstParty") return `Claude Code is set up to use ${provider}, not a claude.ai login.`;
	if (credential.apiKeySource) return `Claude Code is using an API key (${credential.apiKeySource}).`;
	switch (credential.authMethod) {
		case "claude.ai":
			return undefined;
		case "api_key":
		case "api_key_helper":
			return "Claude Code is using an API key.";
		case "oauth_token":
			return "Claude Code is using a token from its environment, not a claude.ai login.";
		case "third_party":
			return "Claude Code is set up for a cloud provider, not a claude.ai login.";
		default:
			return `Claude Code reports the sign-in method ${JSON.stringify(credential.authMethod ?? "unknown")}, not a claude.ai login.`;
	}
}

/**
 * Why `claude auth status` rules the route out, or undefined when it is a claude.ai login. A signed-out Claude Code is
 * not a refusal; the sign-in runs `claude auth login` for that.
 */
export function claudePlanCredentialProblem(status: ClaudeAuthStatus): string | undefined {
	if (!status.loggedIn) return undefined;
	const other = describeOtherCredential(status);
	return other ? `${other} ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}` : undefined;
}

/** The same guard for the SDK's account answer (tokenSource is "claude.ai" for a claude.ai login). */
export function claudePlanAccountProblem(account: SdkAccountInfo): string | undefined {
	const tokenSource = optionalString(account.tokenSource);
	if (account.apiKeySource || (account.apiProvider && account.apiProvider !== "firstParty")) {
		return `${describeOtherCredential({ apiProvider: account.apiProvider, apiKeySource: optionalString(account.apiKeySource) })} ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`;
	}
	if (!tokenSource || tokenSource === "none") {
		return "Claude Code is not signed in.";
	}
	if (tokenSource !== "claude.ai") {
		return `Claude Code's sign-in comes from ${tokenSource}, not a claude.ai login. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`;
	}
	return undefined;
}

/** "Max" for subscriptionType "max"; undefined when Claude Code did not say. */
export function describeSubscription(subscriptionType: string | undefined): string | undefined {
	if (!subscriptionType) return undefined;
	return subscriptionType.charAt(0).toUpperCase() + subscriptionType.slice(1);
}

/** The question asked before Relay uses a Claude Code login that already exists, which may be another account. */
export function claudePlanAdoptQuestion(status: Pick<ClaudeAuthStatus, "subscriptionType">): string {
	const plan = describeSubscription(status.subscriptionType);
	return `Use your Claude Code sign-in${plan ? ` (${plan})` : ""} for Claude models in Relay? It is shared with your Claude Code.`;
}

/** The install question's lines: what, which versions, for which platform, where, and how big. */
export function describeRuntimeInstall(request: RuntimeInstallRequest): string[] {
	const megabytes = Math.round(request.binaryBytes / (1024 * 1024));
	return [
		`The Claude plan route needs Anthropic's Claude Agent SDK ${request.sdkVersion}, with Claude Code ${request.claudeCodeVersion}, for ${request.platform}.`,
		`Relay downloads it from npm into ${request.installDir} (about ${megabytes} MB on disk).`,
		`It is Anthropic's software, under Anthropic's terms: ${CLAUDE_AGENT_SDK_TERMS_URL}`,
	];
}

/** The install question S6's sign-in asks, for a session that needs the runtime mid-run: asked as a yes/no dialog. */
export function claudePlanInstallConsent(
	confirm: (title: string, message: string) => Promise<boolean>,
): (request: RuntimeInstallRequest) => Promise<boolean> {
	return (request) => confirm("Download Anthropic's Claude Agent SDK?", describeRuntimeInstall(request).join("\n"));
}

/** What the person agrees to by connecting, said before the sign-in and beside the route in the panel. */
export const CLAUDE_PLAN_NOTICE = [
	"Usage counts against your Claude plan's limits, shared with your own Claude Code.",
	"Programmatic and unattended use drains those limits faster.",
	"Anthropic may treat Relay as a third-party app.",
	"Relay never sees your Claude credentials: Claude Code keeps the login.",
	'Dollar figures are an "estimate at API list price".',
].join(" ");

// Running the binary

export interface ClaudeCommandResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

/** Runs a Claude Code subcommand with its output captured. Injected in tests. */
export type ClaudeCommandRunner = (
	binary: string,
	args: readonly string[],
	options: { env: Record<string, string>; cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<ClaudeCommandResult>;

/** Runs a Claude Code subcommand on the person's terminal (stdio inherited). Resolves its exit code. */
export type ClaudeInteractiveRunner = (
	binary: string,
	args: readonly string[],
	options: { env: Record<string, string>; cwd: string },
) => Promise<number | null>;

export const defaultClaudeCommandRunner: ClaudeCommandRunner = (binary, args, options) =>
	new Promise((resolve) => {
		const child = execFile(
			binary,
			[...args],
			{
				env: options.env,
				cwd: options.cwd,
				timeout: options.timeoutMs,
				killSignal: "SIGKILL",
				maxBuffer: 256 * 1024,
				windowsHide: true,
				signal: options.signal,
			},
			(error, stdout, stderr) => {
				const failure = error as (NodeJS.ErrnoException & { killed?: boolean; code?: unknown }) | null;
				resolve({
					code: failure ? (typeof failure.code === "number" ? failure.code : null) : 0,
					stdout: String(stdout),
					stderr: String(stderr),
					timedOut: failure?.killed === true && options.signal?.aborted !== true,
				});
			},
		);
		child.stdin?.end();
	});

export const defaultClaudeInteractiveRunner: ClaudeInteractiveRunner = (binary, args, options) =>
	new Promise((resolve) => {
		const child = spawn(binary, [...args], { env: options.env, cwd: options.cwd, stdio: "inherit" });
		child.on("error", () => resolve(null));
		child.on("close", (code) => resolve(code));
	});

/** The fixed folder Claude Code runs in for the route, so nothing it writes lands in a project. */
export function claudePlanWorkspaceDir(agentDir: string = getAgentDir()): string {
	return join(agentDir, "claude-plan", "workspace");
}

function ensureWorkspace(agentDir: string): string {
	const dir = claudePlanWorkspaceDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/** The child's environment: the allowlist, without any Anthropic or provider credential (env.ts). */
function childEnv(parentEnv: NodeJS.ProcessEnv | undefined): Record<string, string> {
	return buildClaudePlanEnv({ relayVersion: VERSION, parentEnv: parentEnv ?? process.env });
}

export interface ClaudeAuthCommandOptions {
	agentDir?: string;
	/** The flag and the parent environment the child's allowlist is copied from. Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	runCommand?: ClaudeCommandRunner;
	timeoutMs?: number;
	signal?: AbortSignal;
}

/** `<binary> auth status --json`, within 5 s, in the scrubbed environment. */
export async function readClaudeAuthStatus(
	binary: string,
	options: ClaudeAuthCommandOptions = {},
): Promise<ClaudeAuthStatus> {
	const timeoutMs = options.timeoutMs ?? CLAUDE_AUTH_STATUS_TIMEOUT_MS;
	const result = await (options.runCommand ?? defaultClaudeCommandRunner)(binary, ["auth", "status", "--json"], {
		env: childEnv(options.env),
		cwd: ensureWorkspace(options.agentDir ?? getAgentDir()),
		timeoutMs,
		signal: options.signal,
	});
	if (result.timedOut) {
		throw new ClaudePlanAuthError(
			"status_failed",
			`Claude Code did not answer \`claude auth status\` within ${Math.round(timeoutMs / 1000)} s.`,
		);
	}
	const status = parseClaudeAuthStatus(result.stdout);
	if (!status) {
		// The output may name the account, so none of it is repeated here.
		throw new ClaudePlanAuthError(
			"status_failed",
			`\`claude auth status\` did not print the status Relay reads (exit code ${String(result.code)}).`,
		);
	}
	return status;
}

// The binary

export interface ClaudePlanExecutableOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** The `claude.executable` setting. */
	executableOverride?: string;
	/** Test seam for resolveClaudeCodeExecutable's version probe. */
	probeVersion?: ResolveClaudeCodeExecutableOptions["probeVersion"];
}

/**
 * The Claude Code binary to run: the `claude.executable` override, else the installed runtime's own. Undefined when
 * neither is there (the runtime is installed by the sign-in, with consent). Its version is remembered for the model list.
 */
export async function findClaudePlanExecutable(
	options: ClaudePlanExecutableOptions = {},
): Promise<{ executable: ClaudeCodeExecutable; runtime?: ClaudeAgentSdkRuntime } | undefined> {
	const env = options.env ?? process.env;
	const resolveOptions: ResolveClaudeCodeExecutableOptions = {
		env,
		probeEnv: childEnv(env),
		...(options.probeVersion ? { probeVersion: options.probeVersion } : {}),
	};
	const runtime = await getInstalledClaudeAgentSdkRuntime({ agentDir: options.agentDir, env });
	if (options.executableOverride === undefined && !runtime) return undefined;
	const executable = await resolveClaudeCodeExecutable(runtime, {
		...resolveOptions,
		...(options.executableOverride !== undefined ? { override: options.executableOverride } : {}),
	});
	rememberClaudePlanExecutable(executable);
	return { executable, ...(runtime ? { runtime } : {}) };
}

// Signing in

export interface ClaudePlanSignInOptions extends ClaudePlanExecutableOptions {
	authStorage: AuthStorage;
	/** The downloaded catalogue, for the remote switch. */
	catalogPath?: string;
	/** The `npmCommand` setting, for the runtime install. */
	npmCommand?: readonly string[];
	/** Asked before the runtime is downloaded. Nothing is installed unless it answers true. */
	consent: (request: RuntimeInstallRequest) => boolean | Promise<boolean>;
	/** Asked before an existing Claude Code login is used: it may be another account (claudePlanAdoptQuestion). */
	confirmExistingLogin: (status: ClaudeAuthStatus) => boolean | Promise<boolean>;
	/** Runs `claude auth login` on the person's terminal, with the TUI suspended where there is one. */
	runLogin: ClaudeInteractiveRunner;
	/** One line at a time, for a screen to show what is happening. */
	progress?: (message: string) => void;
	/** Stops the runtime install and `claude auth status` (Esc on the sign-in screen). */
	signal?: AbortSignal;
	runCommand?: ClaudeCommandRunner;
	/** Test seam for the runtime install. */
	ensureRuntime?: typeof ensureClaudeAgentSdkRuntime;
}

export type ClaudePlanSignInResult =
	| { kind: "connected"; status: ClaudeAuthStatus; executable: ClaudeCodeExecutable; signedInNow: boolean }
	| { kind: "declined"; message: string };

export const CLAUDE_PLAN_ADOPT_DECLINED =
	"Not connected: Relay did not use your Claude Code sign-in. To use another account, sign Claude Code in to it (claude auth login), then sign in to the Claude plan again.";

/**
 * Connects the route: the runtime (installed with consent, unless `claude.executable` names a binary), then
 * `claude auth status`. An existing claude.ai login is used once the person says so; none runs `claude auth login`. Any
 * other credential is refused. Only then is the marker written. Throws ClaudePlanRuntimeError or ClaudePlanAuthError.
 */
export async function signInToClaudePlan(options: ClaudePlanSignInOptions): Promise<ClaudePlanSignInResult> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const routeSwitch = claudePlanSwitch({ env, catalogPath: options.catalogPath });
	if (!routeSwitch.active) throw new ClaudePlanRuntimeError("disabled", routeSwitch.message);

	if (options.executableOverride === undefined) {
		options.progress?.("Checking the Claude Agent SDK runtime…");
		await (options.ensureRuntime ?? ensureClaudeAgentSdkRuntime)({
			agentDir,
			env,
			consent: options.consent,
			...(options.npmCommand ? { npmCommand: options.npmCommand } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		});
	}
	const found = await findClaudePlanExecutable({ ...options, agentDir, env });
	if (!found) {
		throw new ClaudePlanRuntimeError("not_installed", "The Claude Agent SDK runtime is not installed.");
	}
	const { executable } = found;
	const commandOptions: ClaudeAuthCommandOptions = {
		agentDir,
		env,
		runCommand: options.runCommand,
		...(options.signal ? { signal: options.signal } : {}),
	};

	options.progress?.("Asking Claude Code whether it is signed in…");
	let status = await readClaudeAuthStatus(executable.path, commandOptions);
	let signedInNow = false;
	if (status.loggedIn) {
		const problem = claudePlanCredentialProblem(status);
		if (problem) throw new ClaudePlanAuthError("wrong_credential", problem);
		if (!(await options.confirmExistingLogin(status)))
			return { kind: "declined", message: CLAUDE_PLAN_ADOPT_DECLINED };
	} else {
		const code = await options.runLogin(executable.path, ["auth", "login", "--claudeai"], {
			env: childEnv(env),
			cwd: ensureWorkspace(agentDir),
		});
		status = await readClaudeAuthStatus(executable.path, commandOptions);
		if (!status.loggedIn) {
			throw new ClaudePlanAuthError(
				"login_failed",
				`Claude Code did not finish signing in (\`claude auth login\` exited with ${String(code)}).`,
			);
		}
		const problem = claudePlanCredentialProblem(status);
		if (problem) throw new ClaudePlanAuthError("wrong_credential", problem);
		signedInNow = true;
	}
	options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
	return { kind: "connected", status, executable, signedInNow };
}

/** Whether auth.json holds the route's marker. */
export function hasClaudePlanMarker(authStorage: Pick<AuthStorage, "get">): boolean {
	const credential = authStorage.get(CLAUDE_PLAN_PROVIDER);
	return credential?.type === "external" && credential.source === "claude-code";
}

/** Stops Relay using the Claude Code login. Claude Code itself stays signed in. */
export function removeClaudePlanMarker(authStorage: AuthStorage): void {
	authStorage.remove(CLAUDE_PLAN_PROVIDER);
}

export const CLAUDE_CODE_LOGOUT_QUESTION =
	"Also sign Claude Code out on this machine? This runs `claude auth logout`, which signs out your own Claude Code too.";

/** `claude auth logout`, run only after the person said yes to CLAUDE_CODE_LOGOUT_QUESTION. */
export async function signOutOfClaudeCode(
	options: ClaudePlanExecutableOptions & { runCommand?: ClaudeCommandRunner },
): Promise<{ ok: boolean; message: string }> {
	const agentDir = options.agentDir ?? getAgentDir();
	const found = await findClaudePlanExecutable({ ...options, agentDir }).catch(() => undefined);
	if (!found) {
		return {
			ok: false,
			message: "Relay has no Claude Code binary to run. Run `claude auth logout` yourself to sign Claude Code out.",
		};
	}
	const result = await (options.runCommand ?? defaultClaudeCommandRunner)(found.executable.path, ["auth", "logout"], {
		env: childEnv(options.env),
		cwd: ensureWorkspace(agentDir),
		timeoutMs: CLAUDE_AUTH_LOGOUT_TIMEOUT_MS,
	});
	return result.code === 0
		? { ok: true, message: "Claude Code is signed out on this machine." }
		: {
				ok: false,
				message: `\`claude auth logout\` did not finish (exit code ${String(result.code)}). Run it yourself to sign Claude Code out.`,
			};
}

// The connection check

/** What the CLI says at start-up, before any prompt: the account, and the models it serves. */
export interface ClaudePlanInitialization {
	account: SdkAccountInfo;
	models: string[];
}

/** Starts Claude Code through the SDK with no prompt and returns its initialize answer. Injected in tests. */
export type ClaudePlanInitializer = (input: {
	runtime: ClaudeAgentSdkRuntime;
	executable: ClaudeCodeExecutable;
	env: Record<string, string>;
	cwd: string;
	flagEnv: NodeJS.ProcessEnv;
	signal: AbortSignal;
}) => Promise<ClaudePlanInitialization>;

/**
 * The default initializer: a streaming-input query whose prompt never yields, so Claude Code initializes, answers the
 * SDK's `initialize` request (account and models) and is closed before any model call.
 */
export const initializeClaudeCodeWithSdk: ClaudePlanInitializer = async (input) => {
	const sdk = await loadClaudeAgentSdk(input.runtime, { env: input.flagEnv });
	const abort = new AbortController();
	const stop = () => abort.abort();
	input.signal.addEventListener("abort", stop, { once: true });
	async function* noPrompt(): AsyncGenerator<SdkUserMessage> {
		await new Promise<void>((resolve) => abort.signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	const query = sdk.query({
		prompt: noPrompt(),
		options: {
			pathToClaudeCodeExecutable: input.executable.path,
			env: input.env,
			cwd: input.cwd,
			settingSources: [],
			tools: [],
			persistSession: false,
			maxTurns: 1,
			abortController: abort,
		},
	});
	try {
		const init = await query.initializationResult();
		return {
			account: init.account ?? {},
			models: (init.models ?? []).map((model) => model.resolvedModel ?? model.value),
		};
	} finally {
		abort.abort();
		input.signal.removeEventListener("abort", stop);
		query.close();
	}
};

export interface ClaudePlanConnectionCheckOptions extends ClaudePlanExecutableOptions {
	catalogPath?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	now?: () => number;
	initialize?: ClaudePlanInitializer;
	runCommand?: ClaudeCommandRunner;
}

/**
 * The route's connection check (PROV-03), with no model call: Claude Code's own start-up answer through the SDK
 * (account and models), or `claude auth status` where a `claude.executable` override runs without the SDK runtime.
 * Undefined when the person stopped it.
 */
export async function checkClaudePlanConnection(
	options: ClaudePlanConnectionCheckOptions = {},
): Promise<ProviderCheck | undefined> {
	const now = options.now ?? Date.now;
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const timeoutMs = options.timeoutMs ?? 20_000;
	const startedAt = now();
	const result = (outcome: ProviderCheck["outcome"], error?: string): ProviderCheck => ({
		provider: CLAUDE_PLAN_PROVIDER,
		outcome,
		latencyMs: now() - startedAt,
		...(error ? { error } : {}),
		checkedAt: new Date(now()).toISOString(),
	});
	if (options.signal?.aborted) return undefined;
	const routeSwitch = claudePlanSwitch({ env, catalogPath: options.catalogPath });
	if (!routeSwitch.active) return result("failed", routeSwitch.message);

	const controller = new AbortController();
	const stop = () => controller.abort();
	options.signal?.addEventListener("abort", stop, { once: true });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const deadline = new Promise<"stopped">((resolve) =>
		controller.signal.addEventListener("abort", () => resolve("stopped"), { once: true }),
	);

	const attempt = async (): Promise<string | undefined> => {
		const found = await findClaudePlanExecutable({ ...options, agentDir, env });
		if (!found) {
			return `The Claude Agent SDK runtime is not installed. Sign in to ${CLAUDE_PLAN_PROVIDER_NAME} with /login to install it.`;
		}
		if (found.runtime) {
			const init = await (options.initialize ?? initializeClaudeCodeWithSdk)({
				runtime: found.runtime,
				executable: found.executable,
				env: childEnv(env),
				cwd: ensureWorkspace(agentDir),
				flagEnv: env,
				signal: controller.signal,
			});
			return claudePlanAccountProblem(init.account);
		}
		const status = await readClaudeAuthStatus(found.executable.path, {
			agentDir,
			env,
			runCommand: options.runCommand,
			signal: controller.signal,
		});
		return status.loggedIn ? claudePlanCredentialProblem(status) : "Claude Code is not signed in.";
	};

	try {
		const answer = await Promise.race([attempt(), deadline]);
		if (timedOut) return result("timeout");
		if (answer === "stopped" || controller.signal.aborted) return undefined;
		return answer === undefined ? result("ok") : result("failed", answer);
	} catch (error) {
		if (timedOut) return result("timeout");
		if (controller.signal.aborted) return undefined;
		return result("failed", error instanceof Error ? error.message : String(error));
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", stop);
	}
}
