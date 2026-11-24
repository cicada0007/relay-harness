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
 *   would ask for API billing instead. `auth logout` signs Claude Code out. `auth login` needs no terminal: the Relay
 *   window runs it with its output read instead (login-without-terminal.ts, D-85).
 * - The SDK's `initializationResult()` answers with the account and the model list without sending a prompt, so the
 *   connection check makes no model call. OBSERVED on a real claude.ai Max login (2 Oct 2026, binaries 2.1.283 and
 *   2.1.286): the account is {email, organization, subscriptionType: "Claude Max", apiProvider: "firstParty"}, with NO
 *   tokenSource. Signed out it is {tokenSource: "none", apiProvider: "firstParty"}; with a key in the environment
 *   {tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty"}. `auth status` for the same
 *   real login is {loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max"}, and it
 *   is the source of truth: anything the account answer does not settle is read from it.
 *
 * GUARD. The route is for a Claude subscription login only. Where Claude Code's credential is an API key, an API key
 * helper, a gateway, a cloud provider or a token from the environment, the sign-in and the connection check refuse, so
 * nothing is billed to a key or a gateway behind the person's back.
 */
import { execFile, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { APP_NAME, getAgentDir, VERSION } from "../../config.js";
import type { AuthSaveResult, AuthStorage, ExternalCredential } from "../auth-storage.js";
import type { ProviderCheck } from "../provider-check.js";
import { buildClaudePlanEnv } from "./env.js";
import {
	type ClaudeCodeSource,
	claudeCodeExitError,
	claudeCodeUpdateMessage,
	isClaudeCodeUpdateRequired,
} from "./errors.js";
import {
	CLAUDE_PLAN_LOGIN_COMMAND,
	CLAUDE_PLAN_PROVIDER,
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

/** What the refusal says whatever Claude's credential on this computer turned out to be: the one thing to do. */
export const CLAUDE_PLAN_SUBSCRIPTION_ONLY =
	"Claude Pro/Max needs Claude signed in with your Claude account. To use an Anthropic API key instead, choose Anthropic in /connect.";

/** Said when Claude on this computer has no login: what happened. The screens add the one thing to do. */
export const CLAUDE_NOT_SIGNED_IN = "Claude isn't signed in.";

/** Where Anthropic's terms for the SDK and Claude Code are (the SDK's own LICENSE.md points there). */
export const CLAUDE_AGENT_SDK_TERMS_URL = "https://code.claude.com/docs/en/legal-and-compliance";

export type ClaudePlanAuthErrorCode =
	| "status_failed"
	| "not_signed_in"
	| "wrong_credential"
	| "login_failed"
	| "no_terminal"
	/** Claude Code refused to run: it is below the minimum version Anthropic requires. Never a sign-in problem. */
	| "update_required";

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

/** A field that names something: set, and not Claude Code's own "none". */
function presentString(value: unknown): string | undefined {
	const text = optionalString(value)?.trim();
	return text && text.toLowerCase() !== "none" ? text : undefined;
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

/** What Claude on this computer is signed in with, when it is not a Claude account. Undefined when it is one. */
function describeOtherCredential(credential: {
	authMethod?: string;
	apiProvider?: string;
	apiKeySource?: string;
	tokenSource?: string;
}): string | undefined {
	const provider = presentString(credential.apiProvider) ?? "firstParty";
	if (provider === "gateway")
		return "Claude on this computer is set up to use a company gateway, not your Claude account.";
	if (provider !== "firstParty")
		return `Claude on this computer is set up to use ${provider}, not your Claude account.`;
	// The method Claude reports is what it signs requests with: a claude.ai login is used as such.
	if (credential.authMethod === "claude.ai") return undefined;
	if (presentString(credential.apiKeySource))
		return "Claude on this computer is set up with an API key, not your Claude account.";
	switch (credential.authMethod) {
		case undefined:
			return undefined;
		case "api_key":
		case "api_key_helper":
			return "Claude on this computer is set up with an API key, not your Claude account.";
		case "oauth_token":
			return "Claude on this computer is using a token from the environment, not your Claude account.";
		case "third_party":
			return "Claude on this computer is set up for a cloud provider, not your Claude account.";
		default:
			return `Claude on this computer reports the sign-in method ${JSON.stringify(credential.authMethod)}, not your Claude account.`;
	}
}

/**
 * Why `claude auth status` rules the route out, or undefined when it is a claude.ai login (authMethod "claude.ai", the
 * source of truth). Signed out is not a refusal; the sign-in runs `claude auth login` for that.
 */
export function claudePlanCredentialProblem(status: ClaudeAuthStatus): string | undefined {
	if (!status.loggedIn) return undefined;
	const other = describeOtherCredential(status);
	if (other) return `${other} ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`;
	return status.authMethod === "claude.ai"
		? undefined
		: `Claude on this computer is not signed in with a Claude account. ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}`;
}

/** Whether `claude auth status` says Claude is signed in with a Claude account (Pro, Max, Team, ...). */
export function isClaudeAccountLogin(status: ClaudeAuthStatus): boolean {
	return status.loggedIn && claudePlanCredentialProblem(status) === undefined;
}

/** What the SDK's account answer settles: a Claude account, no login, a credential the route refuses, or nothing. */
export type ClaudePlanAccountState =
	| { kind: "signed_in"; subscriptionType?: string }
	| { kind: "signed_out" }
	| { kind: "refused"; message: string }
	| { kind: "unknown" };

/** Token sources that are a key or a gateway token, never a Claude account (Claude Code's own names). */
const KEY_TOKEN_SOURCES: ReadonlySet<string> = new Set(["apiKeyHelper", "ANTHROPIC_AUTH_TOKEN"]);

/**
 * Reads the SDK's `initializationResult().account` as it really is (see the header): a claude.ai login has
 * subscriptionType and email and no tokenSource; a signed-out one has tokenSource "none" and nothing else. Only a real
 * API key, gateway or cloud source is refused. What it cannot settle is "unknown", and the caller asks `auth status`.
 */
export function classifyClaudePlanAccount(account: SdkAccountInfo): ClaudePlanAccountState {
	const apiProvider = presentString(account.apiProvider);
	const apiKeySource = presentString(account.apiKeySource);
	const tokenSource = presentString(account.tokenSource);
	if (
		(apiProvider && apiProvider !== "firstParty") ||
		apiKeySource ||
		(tokenSource && KEY_TOKEN_SOURCES.has(tokenSource))
	) {
		const other =
			describeOtherCredential({ apiProvider, apiKeySource: apiKeySource ?? tokenSource }) ??
			"Claude on this computer is set up with an API key, not your Claude account.";
		return { kind: "refused", message: `${other} ${CLAUDE_PLAN_SUBSCRIPTION_ONLY}` };
	}
	const subscriptionType = presentString(account.subscriptionType);
	if (subscriptionType || presentString(account.email) || tokenSource === "claude.ai") {
		return { kind: "signed_in", ...(subscriptionType ? { subscriptionType } : {}) };
	}
	if (optionalString(account.tokenSource)?.toLowerCase() === "none") return { kind: "signed_out" };
	return { kind: "unknown" };
}

/**
 * Why the SDK's account answer rules the route out, or undefined when it does not (a Claude account, or an answer only
 * `auth status` can settle). Kept for callers that read one account answer; the connection check also asks `auth status`.
 */
export function claudePlanAccountProblem(account: SdkAccountInfo): string | undefined {
	const state = classifyClaudePlanAccount(account);
	if (state.kind === "refused") return state.message;
	if (state.kind === "signed_out") return CLAUDE_NOT_SIGNED_IN;
	return undefined;
}

/**
 * The plan's name as people say it: "Max" for `auth status`'s "max" and for the SDK's "Claude Max"; "Pro", "Team",
 * "Enterprise" likewise. Undefined when Claude did not say.
 */
export function describeSubscription(subscriptionType: string | undefined): string | undefined {
	const raw = subscriptionType
		?.trim()
		.replace(/^claude[\s_-]*/i, "")
		.replace(/[_-]+/g, " ")
		.trim();
	if (!raw || raw.toLowerCase() === "none") return undefined;
	return raw
		.split(/\s+/)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
		.join(" ");
}

/** "Signed in with your Claude Max plan." — the line every sign-in ends on, before the model it now uses. */
export function claudePlanSignedInLine(subscriptionType: string | undefined): string {
	const plan = describeSubscription(subscriptionType);
	return plan ? `Signed in with your Claude ${plan} plan.` : "Signed in with your Claude account.";
}

/**
 * Approximate download per platform for the pinned runtime: the SDK's and the platform binary's npm tarballs, in MiB,
 * rounded to 5 (0.3.331, measured 24 Nov 2026; 0.3.286 was 95–105).
 */
const RUNTIME_DOWNLOAD_MB: Readonly<Record<string, number>> = {
	"darwin-arm64": 165,
	"darwin-x64": 175,
	"linux-x64": 180,
	"linux-arm64": 180,
	"linux-x64-musl": 170,
	"linux-arm64-musl": 170,
	"win32-x64": 180,
	"win32-arm64": 175,
};

/** Said for a platform the table does not name. */
const RUNTIME_DOWNLOAD_MB_DEFAULT = 180;

/** The one line said while Claude is downloaded, the first time only: "Getting Claude ready (one-time, about 165 MB)…". */
export function claudePlanInstallLine(request: Pick<RuntimeInstallRequest, "platform">): string {
	return `Getting Claude ready (one-time, about ${RUNTIME_DOWNLOAD_MB[request.platform] ?? RUNTIME_DOWNLOAD_MB_DEFAULT} MB)…`;
}

/** The pinned runtime on disk once installed (0.3.331 on macOS arm64, measured 24 Nov 2026; 0.3.286 was 220). */
const RUNTIME_DISK_MB = 370;

/**
 * What a person is asked before Claude Pro/Max downloads Claude's runtime and may open the browser (first-run fixes,
 * 30 Oct 2026; amends the 2 Oct "no question" decision for the download). Without a runtime the sign-in says the size
 * and the time first; Enter goes on, Esc stops before anything is downloaded or opened.
 */
export function claudePlanConfirmLines(request: Pick<RuntimeInstallRequest, "platform"> | undefined): string[] {
	if (!request) {
		return [
			"Claude isn't signed in on this computer, so Claude's sign-in page opens in your browser.",
			"Finish signing in there, then come back here.",
		];
	}
	return [
		"Claude Pro/Max runs through Claude's own runtime, which isn't on this computer yet.",
		`One-time download: about ${RUNTIME_DOWNLOAD_MB[request.platform] ?? RUNTIME_DOWNLOAD_MB_DEFAULT} MB (about ${RUNTIME_DISK_MB} MB on disk), usually under a minute.`,
		"Then, if Claude isn't signed in here, Claude's sign-in page opens in your browser.",
	];
}

/** Said once the download is in place. */
export const CLAUDE_PLAN_INSTALLED_LINE = "✓ Claude is ready.";

/**
 * The install consent every caller now gives: Claude is downloaded without a question (the founder's decision, 2 Oct
 * 2026), and `tell` says so in one line. RELAY_CLAUDE_PLAN=0 and the remote switch still stop it before this is asked.
 */
export function claudePlanAutoInstall(tell: (line: string) => void): (request: RuntimeInstallRequest) => true {
	return (request) => {
		tell(claudePlanInstallLine(request));
		return true;
	};
}

/** What using the plan means, said beside the route in the panel and under the sign-in; never a question. */
export const CLAUDE_PLAN_NOTICE = [
	"Usage counts against your Claude plan's limits, shared with your other Claude apps.",
	"Programmatic and unattended use drains those limits faster.",
	"Anthropic may treat Relay as a third-party app.",
	"Relay never sees your Claude password or tokens: Claude keeps the login.",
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
	/** Whose Claude Code `binary` is, so a refusal for being too old names the fix that works (errors.ts). */
	source?: ClaudeCodeSource;
	/** The flag and the parent environment the child's allowlist is copied from. Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	runCommand?: ClaudeCommandRunner;
	timeoutMs?: number;
	signal?: AbortSignal;
}

/** Whose Claude Code a resolved binary is: Relay's own pinned one, or the person's (`claude.executable`). */
export function sourceOf(executable: Pick<ClaudeCodeExecutable, "source">): ClaudeCodeSource {
	return executable.source === "override" ? "own" : "bundled";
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
			`Claude did not answer within ${Math.round(timeoutMs / 1000)} s when asked whether it is signed in. Try again.`,
		);
	}
	const status = parseClaudeAuthStatus(result.stdout);
	if (!status && isClaudeCodeUpdateRequired(`${result.stderr}\n${result.stdout}`)) {
		// Claude Code below Anthropic's minimum exits 1 for every subcommand: too old, not signed out.
		throw new ClaudePlanAuthError("update_required", claudeCodeUpdateMessage(options.source));
	}
	if (!status) {
		// The output may name the account, so none of it is repeated here.
		throw new ClaudePlanAuthError(
			"status_failed",
			`Claude did not say whether it is signed in (\`claude auth status\` exit code ${String(result.code)}). Try again.`,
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
	/**
	 * Runs `claude auth login --claudeai` on the person's terminal (the TUI handed over where there is one), which opens
	 * the browser sign-in. Unset where nobody can finish a browser sign-in (a script): a signed-out Claude then fails
	 * with not_signed_in.
	 */
	runLogin?: ClaudeInteractiveRunner;
	/** One line at a time: the one-time download, its done tick, the browser sign-in. */
	progress?: (message: string) => void;
	/** Stops the runtime install and `claude auth status` (Esc on the sign-in screen). */
	signal?: AbortSignal;
	runCommand?: ClaudeCommandRunner;
	/** Test seam for the runtime install. */
	ensureRuntime?: typeof ensureClaudeAgentSdkRuntime;
	/**
	 * Asked before the runtime is downloaded (with its request) and before the browser opens (without one): true goes
	 * on. Unset, nothing is asked, as before. Added 30 Oct 2026 (first-run fixes).
	 */
	confirm?: (request: RuntimeInstallRequest | undefined) => Promise<boolean>;
}

export interface ClaudePlanSignInResult {
	kind: "connected";
	status: ClaudeAuthStatus;
	executable: ClaudeCodeExecutable;
	/** The browser sign-in ran (Claude was signed out). */
	signedInNow: boolean;
	/** Claude was downloaded by this sign-in. */
	installed: boolean;
	/** The marker works for this process but could not be written to auth.json; the caller says so. */
	saveFailure?: Error;
}

/** Said when Claude on this computer is signed out and nobody is at a terminal to open the sign-in page. */
// APP_NAME rather than provider.ts's CLAUDE_PLAN_LOGIN_COMMAND: provider.ts loads this module, so its constants are
// not set yet while this one is.
export const CLAUDE_PLAN_SIGN_IN_NEEDS_TERMINAL = `${CLAUDE_NOT_SIGNED_IN} Run ${APP_NAME} login claude in a terminal to open the sign-in page.`;

/**
 * Signs in to Claude Pro/Max in one step, with no question: Claude is downloaded when missing (one line, then a tick;
 * not when `claude.executable` names a binary), Claude's own login on this computer is used when it is a Claude
 * account, and the browser sign-in opens when there is none. An API key, gateway or cloud login is refused. Only then is
 * the marker written. Throws ClaudePlanRuntimeError or ClaudePlanAuthError.
 */
export async function signInToClaudePlan(options: ClaudePlanSignInOptions): Promise<ClaudePlanSignInResult> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const routeSwitch = claudePlanSwitch({ env, catalogPath: options.catalogPath });
	if (!routeSwitch.active) throw new ClaudePlanRuntimeError("disabled", routeSwitch.message);

	let installed = false;
	// Whether the person already said yes to what follows: the install's question names the browser too.
	let asked = false;
	if (options.executableOverride === undefined) {
		await (options.ensureRuntime ?? ensureClaudeAgentSdkRuntime)({
			agentDir,
			env,
			consent: async (request) => {
				if (options.confirm && !(await options.confirm(request))) return false;
				asked = true;
				installed = true;
				options.progress?.(claudePlanInstallLine(request));
				return true;
			},
			...(options.npmCommand ? { npmCommand: options.npmCommand } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (installed) options.progress?.(CLAUDE_PLAN_INSTALLED_LINE);
	}
	const found = await findClaudePlanExecutable({ ...options, agentDir, env });
	if (!found) {
		throw new ClaudePlanRuntimeError("not_installed", "Claude isn't set up on this computer yet.");
	}
	const { executable } = found;
	const commandOptions: ClaudeAuthCommandOptions = {
		agentDir,
		env,
		source: sourceOf(executable),
		runCommand: options.runCommand,
		...(options.signal ? { signal: options.signal } : {}),
	};

	let status = await readClaudeAuthStatus(executable.path, commandOptions);
	let signedInNow = false;
	if (status.loggedIn) {
		const problem = claudePlanCredentialProblem(status);
		if (problem) throw new ClaudePlanAuthError("wrong_credential", problem);
	} else {
		if (!options.runLogin) throw new ClaudePlanAuthError("not_signed_in", CLAUDE_PLAN_SIGN_IN_NEEDS_TERMINAL);
		if (!asked && options.confirm && !(await options.confirm(undefined))) {
			throw new ClaudePlanRuntimeError("consent_refused", "Signing in to Claude was put off.");
		}
		options.progress?.("Opening the Claude sign-in page in your browser…");
		const code = await options.runLogin(executable.path, ["auth", "login", "--claudeai"], {
			env: childEnv(env),
			cwd: ensureWorkspace(agentDir),
		});
		status = await readClaudeAuthStatus(executable.path, commandOptions);
		if (!status.loggedIn) {
			throw new ClaudePlanAuthError(
				"login_failed",
				`The Claude sign-in didn't finish${code === 0 || code === null ? "" : ` (exit code ${String(code)})`}. Try again, and finish signing in on the page that opens.`,
			);
		}
		const problem = claudePlanCredentialProblem(status);
		if (problem) throw new ClaudePlanAuthError("wrong_credential", problem);
		signedInNow = true;
	}
	const saved = options.authStorage.set(CLAUDE_PLAN_PROVIDER, { ...CLAUDE_PLAN_CREDENTIAL });
	return {
		kind: "connected",
		status,
		executable,
		signedInNow,
		installed,
		...(saved.saved ? {} : { saveFailure: saved.error }),
	};
}

/**
 * Opens Claude's browser sign-in again (`claude auth login --claudeai`) with the binary, environment and folder the
 * sign-in uses: the one fix when the check after a sign-in finds Claude signed out. Resolves the runner's exit code.
 */
export async function openClaudeSignInPage(
	options: ClaudePlanExecutableOptions & { runLogin: ClaudeInteractiveRunner },
): Promise<number | null> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const found = await findClaudePlanExecutable({ ...options, agentDir, env });
	if (!found) throw new ClaudePlanRuntimeError("not_installed", "Claude isn't set up on this computer yet.");
	return options.runLogin(found.executable.path, ["auth", "login", "--claudeai"], {
		env: childEnv(env),
		cwd: ensureWorkspace(agentDir),
	});
}

/**
 * A failed Claude Pro/Max sign-in or check in plain words: what happened, and the one thing to do. The runtime's own
 * detail (npm's last lines, a checksum) follows on its own lines for a bug report.
 */
export function describeClaudePlanFailure(error: unknown): string {
	if (error instanceof ClaudePlanAuthError) return error.message;
	if (error instanceof ClaudePlanRuntimeError) {
		switch (error.code) {
			case "disabled":
				return error.message;
			case "npm_failed":
			case "lock_failed":
				return `Couldn't get Claude ready. Check your internet connection and try again.\n${error.message}`;
			case "unsupported_platform":
				return `Claude Pro/Max isn't available on this computer yet. ${error.message}`;
			default:
				return `Couldn't get Claude ready. Try again; if it keeps failing, report this:\n${error.message}`;
		}
	}
	return error instanceof Error ? error.message : String(error);
}

/** Whether auth.json holds the route's marker. */
export function hasClaudePlanMarker(authStorage: Pick<AuthStorage, "get">): boolean {
	const credential = authStorage.get(CLAUDE_PLAN_PROVIDER);
	return credential?.type === "external" && credential.source === "claude-code";
}

/** Stops Relay using the Claude Code login. Claude Code itself stays signed in. */
export function removeClaudePlanMarker(authStorage: AuthStorage): AuthSaveResult {
	return authStorage.remove(CLAUDE_PLAN_PROVIDER);
}

export const CLAUDE_CODE_LOGOUT_QUESTION =
	"Also sign out of Claude on this computer? Your other Claude apps here share that sign-in and would be signed out too.";

/** `claude auth logout`, run only after the person said yes to CLAUDE_CODE_LOGOUT_QUESTION. */
export async function signOutOfClaudeCode(
	options: ClaudePlanExecutableOptions & { runCommand?: ClaudeCommandRunner },
): Promise<{ ok: boolean; message: string }> {
	const agentDir = options.agentDir ?? getAgentDir();
	const found = await findClaudePlanExecutable({ ...options, agentDir }).catch(() => undefined);
	if (!found) {
		return {
			ok: false,
			message: "Relay has no Claude to sign out here. Run `claude auth logout` yourself to sign out of Claude.",
		};
	}
	const result = await (options.runCommand ?? defaultClaudeCommandRunner)(found.executable.path, ["auth", "logout"], {
		env: childEnv(options.env),
		cwd: ensureWorkspace(agentDir),
		timeoutMs: CLAUDE_AUTH_LOGOUT_TIMEOUT_MS,
	});
	return result.code === 0
		? { ok: true, message: "Signed out of Claude on this computer." }
		: {
				ok: false,
				message: `Signing out of Claude didn't finish (exit code ${String(result.code)}). Run \`claude auth logout\` yourself.`,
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

	// The same binary, environment and folder chat uses (stream.ts createDefaultClaudePlanStreamDeps): the runtime's own
	// binary or `claude.executable`, buildClaudePlanEnv over the same parent environment, and the route's workspace.
	const attempt = async (): Promise<string | undefined> => {
		const found = await findClaudePlanExecutable({ ...options, agentDir, env });
		if (!found) {
			return `Claude isn't set up on this computer yet. Run ${CLAUDE_PLAN_LOGIN_COMMAND}, or choose Claude Pro/Max in /connect.`;
		}
		const authStatus = async (): Promise<string | undefined> => {
			const status = await readClaudeAuthStatus(found.executable.path, {
				agentDir,
				env,
				source: sourceOf(found.executable),
				runCommand: options.runCommand,
				signal: controller.signal,
			});
			return status.loggedIn ? claudePlanCredentialProblem(status) : CLAUDE_NOT_SIGNED_IN;
		};
		if (!found.runtime) return authStatus();
		let init: ClaudePlanInitialization;
		try {
			init = await (options.initialize ?? initializeClaudeCodeWithSdk)({
				runtime: found.runtime,
				executable: found.executable,
				env: childEnv(env),
				cwd: ensureWorkspace(agentDir),
				flagEnv: env,
				signal: controller.signal,
			});
		} catch (error) {
			// Claude Code that refuses to start for being too old: the SDK's exit error carries what it printed.
			if (claudeCodeExitError(error instanceof Error ? error.message : String(error))) {
				return claudeCodeUpdateMessage(sourceOf(found.executable));
			}
			throw error;
		}
		const account = classifyClaudePlanAccount(init.account);
		if (account.kind === "signed_in") return undefined;
		if (account.kind === "refused") return account.message;
		// Signed out or not settled by the account answer: `auth status` is the source of truth, so the check never says
		// "not signed in" while the next request would work.
		return authStatus();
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
