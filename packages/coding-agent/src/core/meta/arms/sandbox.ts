/**
 * AN ARM'S SANDBOX ON THIS MACHINE (D-98, amended 30 Oct 2026, the redesign's E8): what each Claude Code, Codex or
 * declared arm gets from this machine, and what it is kept from. The design's promise for every agent here is "its own
 * sandboxed copy · own port and env · no internet, no ~ or .env".
 *
 * **Its environment is an allow-list** (`armEnvironment`). An arm starts with nothing of Relay's own environment but:
 * - what any command needs to run: `PATH`, `HOME`, the user's name and shell, the language and time zone, the temp
 *   folder, the XDG folders, and on Windows the system's own folders (`ARM_ENV_BASE`);
 * - how this machine reaches the internet and trusts certificates (the proxy variables, `SSL_CERT_FILE`,
 *   `NODE_EXTRA_CA_CERTS`), so the harness can reach its own provider from behind a company proxy;
 * - the harness's own login, never an API key: Claude Code's config folder and its subscription token
 *   (`CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`), Codex's home (`CODEX_HOME`), a declared harness's own `env`
 *   names (`ARM_ENV_HARNESS`);
 * - the names the person allowed in their own global settings (`meta.armEnv`), a name or a prefix ending in `*`;
 * - and what Relay sets for it: `PORT`, its own port, and `RELAY_ARM_PORTS`, the block of ten that is its own
 *   (`ports.ts`).
 * So no token, key or socket of the person's shell reaches an arm unless they allowed it: no `GITHUB_TOKEN`, no
 * `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` (a Claude Code arm here runs on the person's Claude login, so nothing is
 * billed to a key behind their back, as the router already requires), no cloud credentials, no `SSH_AUTH_SOCK`. Relay
 * reads no `.env` file for an arm: a value Relay's own process holds that is not on the list stays out, wherever it
 * came from, and an arm's copy is a fresh worktree, so a `.env` the repository does not track is not in it.
 *
 * **Claude Code's own sandbox** (`claudeSandboxSettings`, passed with `--settings`): its commands run in Claude Code's
 * sandbox (Seatbelt on macOS, bubblewrap on Linux), which lets them write only in its copy and the temp folders, keeps
 * them off the network (no domain is allowed), lets a dev server listen on its own port, and never lets a command run
 * outside it. Reading the person's credential files is refused to its commands and its Read tool, and so is any
 * `.env` file in its copy. Web fetches and searches are refused (`--disallowedTools`). Where Claude Code finds no
 * sandbox to use (Linux without bubblewrap), it runs its commands unconfined, as it says; the environment and the
 * read rules still hold.
 *
 * **Codex's own sandbox**: `--sandbox workspace-write` lets its commands write only in its copy and the temp folders
 * (Seatbelt on macOS, Landlock on Linux), and `sandbox_workspace_write.network_access` is `false` unless the person
 * set `meta.armNetwork` in their own global settings, never a repository's. Codex can still read outside its copy.
 *
 * **A declared harness** has no sandbox Relay can ask for: it gets the clean environment and its own port, and
 * nothing more.
 */

import type { ArmPorts } from "./ports.js";

/** What any command needs to run, on any system. A name ending in `*` is a prefix. */
export const ARM_ENV_BASE: readonly string[] = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"LANGUAGE",
	"LC_*",
	"TZ",
	"TERM",
	"TMPDIR",
	"TMP",
	"TEMP",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
	// How this machine reaches the internet and which certificates it trusts.
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	// Windows' own folders.
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
];

/** Each harness's own login, by its id: where it keeps it, never an API key. */
export const ARM_ENV_HARNESS: Readonly<Partial<Record<string, readonly string[]>>> = {
	"claude-code": ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"],
	codex: ["CODEX_HOME"],
};

/** What Relay sets in every arm's environment. */
export const ARM_ENV_SET = ["PORT", "RELAY_ARM_PORTS"] as const;

export interface ArmEnvironmentInput {
	/** The environment the arm's would be taken from: Relay's own, or the one a caller gives. */
	from: NodeJS.ProcessEnv;
	/** The harness's own names (`ARM_ENV_HARNESS`, a declaration's `env`). */
	harness?: readonly string[];
	/** The names the person allowed (`meta.armEnv`). */
	allowed?: readonly string[];
	/** The arm's own ports, when it has a block of them. */
	ports?: ArmPorts;
}

/** An arm's environment: the allow-list's names that `from` has, and the arm's own port. */
export function armEnvironment(input: ArmEnvironmentInput): NodeJS.ProcessEnv {
	const allow = [...ARM_ENV_BASE, ...(input.harness ?? []), ...(input.allowed ?? [])];
	const windows = process.platform === "win32";
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(input.from)) {
		if (value === undefined) continue;
		if (allow.some((each) => nameMatches(each, name, windows))) env[name] = value;
	}
	// Relay's own word for these: a port the person's shell holds never takes the arm's place.
	for (const name of ARM_ENV_SET) delete env[name];
	if (input.ports) {
		env.PORT = String(input.ports.port);
		env.RELAY_ARM_PORTS = `${input.ports.port}-${input.ports.last}`;
	}
	return env;
}

/** Whether `name` is on the list as `entry`: the same name, or one that starts with a prefix ending in `*`. */
export function nameMatches(entry: string, name: string, ignoreCase = false): boolean {
	const left = ignoreCase ? entry.toUpperCase() : entry;
	const right = ignoreCase ? name.toUpperCase() : name;
	if (left.endsWith("*")) {
		const prefix = left.slice(0, -1);
		return prefix.length > 0 && right.startsWith(prefix);
	}
	return left === right;
}

/** The names a person may allow: a name of letters, digits and underscores, or such a prefix ending in `*`. */
export function armEnvNames(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(each): each is string => typeof each === "string" && /^[A-Za-z_][A-Za-z0-9_()]*\*?$/u.test(each),
	);
}

/**
 * The person's folders and files that hold credentials, which no arm's command may read: under the home folder, as
 * Claude Code's sandbox and its read rules write it (`~/...`).
 */
export const CREDENTIAL_FOLDERS: readonly string[] = [
	"~/.ssh",
	"~/.aws",
	"~/.azure",
	"~/.config/gcloud",
	"~/.config/gh",
	"~/.kube",
	"~/.gnupg",
];
export const CREDENTIAL_FILES: readonly string[] = [
	"~/.docker/config.json",
	"~/.netrc",
	"~/.npmrc",
	"~/.pypirc",
	"~/.git-credentials",
	"~/.claude/.credentials.json",
	"~/.codex/auth.json",
	"~/.relay/agent/auth.json",
];

/** The tools a Claude Code arm is never given here: nothing of the web, since the design keeps arms off it. */
export const CLAUDE_DENIED_TOOLS = ["WebFetch", "WebSearch"] as const;

/**
 * Claude Code's settings for an unattended arm, passed with `--settings` (Claude Code 2.1.303's names): its sandbox
 * on, its commands kept in it, no domain allowed, its own port allowed to listen, and reading credentials and `.env`
 * files refused, to its commands and to its Read tool.
 */
export function claudeSandboxSettings(): Record<string, unknown> {
	return {
		sandbox: {
			enabled: true,
			autoAllowBashIfSandboxed: true,
			allowUnsandboxedCommands: false,
			network: { allowLocalBinding: true },
			filesystem: { denyRead: [...CREDENTIAL_FOLDERS, ...CREDENTIAL_FILES] },
		},
		permissions: {
			deny: [
				...CLAUDE_DENIED_TOOLS,
				...CREDENTIAL_FOLDERS.map((folder) => `Read(${folder}/**)`),
				...CREDENTIAL_FILES.map((file) => `Read(${file})`),
				"Read(**/.env)",
				"Read(**/.env.*)",
			],
		},
	};
}

/** What an arm is told of its port, when it has one: one sentence for its prompt or its brief. */
export function portWords(ports: ArmPorts | undefined): string | undefined {
	if (!ports) return undefined;
	return `Other copies of this repository are working beside you, so if you start a server, listen on port ${ports.port} (it is in $PORT); ports ${ports.port} to ${ports.last} are yours for anything else that listens.`;
}
