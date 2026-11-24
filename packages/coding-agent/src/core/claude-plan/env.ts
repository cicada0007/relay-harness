/**
 * The environment the Claude Code child runs with. The SDK's `env` option replaces the child's environment entirely
 * (it is not merged with process.env), so this allowlist is everything the binary sees. It never carries an Anthropic,
 * cloud-provider or other provider credential: the binary must use the person's own Claude Code login and never a key
 * Relay or the shell holds.
 */

/** Names copied from the parent when set. */
const ALLOWED_NAMES: ReadonlySet<string> = new Set([
	"HOME",
	"USER",
	"LOGNAME",
	"PATH",
	"SHELL",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LANGUAGE",
	"TZ",
	"TERM",
	"COLORTERM",
	"NO_COLOR",
	"FORCE_COLOR",
	// Proxies and certificate authorities the person configured for their network.
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	// Where the person's own Claude Code keeps its login. Passed only when they set it; Relay never sets it.
	"CLAUDE_CONFIG_DIR",
	// Windows essentials.
	"SYSTEMROOT",
	"SystemRoot",
	"WINDIR",
	"COMSPEC",
	"ComSpec",
	"PATHEXT",
	"USERPROFILE",
	"USERNAME",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMDATA",
	"ProgramData",
	"PROGRAMFILES",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"COMMONPROGRAMFILES",
	"CommonProgramFiles",
]);

/** Name patterns copied from the parent when set, unless the name looks secret. */
const ALLOWED_PREFIXES: readonly string[] = ["LC_", "XDG_"];

/** A name that looks like it carries a credential. Applied to prefix matches, and to the final result as a backstop. */
const SECRET_LOOKING = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|SIGNATURE/i;

/** Proxy variables may embed the person's own proxy login, which the child needs to reach the network. */
const PROXY_NAMES: ReadonlySet<string> = new Set([
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
]);

/** Claude Code output-token ceiling for the child, whatever the model's own limit. */
export const CLAUDE_PLAN_MAX_OUTPUT_TOKENS_CEILING = 32_000;

export interface ClaudePlanEnvOptions {
	/** Relay's version, sent as `CLAUDE_AGENT_SDK_CLIENT_APP=relay/<version>`. */
	relayVersion: string;
	/** The parent environment to copy allowlisted variables from. Defaults to process.env. */
	parentEnv?: NodeJS.ProcessEnv;
	/** The model's maxTokens; the child gets `CLAUDE_CODE_MAX_OUTPUT_TOKENS=min(maxOutputTokens, 32000)`. */
	maxOutputTokens?: number;
	/** `MAX_MCP_OUTPUT_TOKENS` for Relay-hosted tool results. Unset leaves Claude Code's default. */
	maxMcpOutputTokens?: number;
	/**
	 * Test-only: point the child at a loopback mock Messages API. Never read from the parent environment; only
	 * `http://127.0.0.1`, `http://localhost` and `http://[::1]` are accepted.
	 */
	testAnthropicBaseUrl?: string;
	/** Test-only: the fake key that goes with `testAnthropicBaseUrl`. */
	testAnthropicApiKey?: string;
}

/** The fixed flags every Claude-plan child runs with. */
export function claudePlanFixedEnv(
	options: Pick<ClaudePlanEnvOptions, "relayVersion" | "maxOutputTokens" | "maxMcpOutputTokens">,
): Record<string, string> {
	const fixed: Record<string, string> = {
		CLAUDE_AGENT_SDK_CLIENT_APP: `relay/${options.relayVersion}`,
		CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
		ENABLE_TOOL_SEARCH: "false",
		DISABLE_COMPACT: "1",
		CLAUDE_CODE_MAX_RETRIES: "3",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
		CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		// A Claude Code that refuses to start (a version below Anthropic's minimum, say) writes a typed result first
		// (`startup_failure_reason`), so Relay can name the fix instead of a bare "exited with code 1".
		CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
	};
	if (options.maxOutputTokens !== undefined && options.maxOutputTokens > 0) {
		fixed.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(
			Math.min(Math.floor(options.maxOutputTokens), CLAUDE_PLAN_MAX_OUTPUT_TOKENS_CEILING),
		);
	}
	if (options.maxMcpOutputTokens !== undefined && options.maxMcpOutputTokens > 0) {
		fixed.MAX_MCP_OUTPUT_TOKENS = String(Math.floor(options.maxMcpOutputTokens));
	}
	return fixed;
}

function isAllowedParentName(name: string): boolean {
	if (ALLOWED_NAMES.has(name)) return true;
	return ALLOWED_PREFIXES.some((prefix) => name.startsWith(prefix)) && !SECRET_LOOKING.test(name);
}

function assertLoopbackUrl(url: string): void {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`testAnthropicBaseUrl is not a URL: ${url}`);
	}
	if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
		throw new Error(`testAnthropicBaseUrl must be a loopback http URL, got ${url}`);
	}
}

/**
 * The complete environment for a Claude Code child: allowlisted variables from the parent plus the fixed flags.
 * Everything else, including ANTHROPIC_*, CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_USE_BEDROCK/VERTEX/FOUNDRY,
 * CLAUDE_CODE_EXTRA_BODY, CLAUDECODE, OPENAI_API_KEY and any other provider key, is dropped.
 */
export function buildClaudePlanEnv(options: ClaudePlanEnvOptions): Record<string, string> {
	const parent = options.parentEnv ?? process.env;
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(parent)) {
		if (value === undefined || !isAllowedParentName(name)) continue;
		env[name] = value;
	}
	for (const name of Object.keys(env)) {
		if (SECRET_LOOKING.test(name) && !PROXY_NAMES.has(name)) delete env[name];
	}
	Object.assign(env, claudePlanFixedEnv(options));
	if (options.testAnthropicBaseUrl !== undefined) {
		assertLoopbackUrl(options.testAnthropicBaseUrl);
		env.ANTHROPIC_BASE_URL = options.testAnthropicBaseUrl;
		if (options.testAnthropicApiKey !== undefined) env.ANTHROPIC_API_KEY = options.testAnthropicApiKey;
	}
	return env;
}
