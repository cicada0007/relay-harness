/**
 * THE ENVIRONMENT STORE (Connections §4): the environment variables a person's own product needs while Relay works on
 * it (DATABASE_URL, STRIPE_SECRET_KEY…), for every repository or for one.
 *
 * ── WHERE, AND IN WHAT SHAPE ──
 *
 * `<agentDir>/environment.json`, mode 0600, replaced atomically under a lock:
 *   { "global": { NAME: value }, "repos": { "owner/name": { NAME: value } }, "updatedAt": { same shape, ISO times } }
 * `updatedAt` is what `relay env list` and relayevals.com show as "set"; it never holds a value.
 *
 * ── WHO GETS THEM ──
 *
 * Everything the agent runs, for the session's repository (its folder's GitHub `owner/name`): the Python kernel and every
 * process it starts (bash, stdio MCP servers, and the `bearerTokenEnvVar` an http MCP server reads), `!command` in the
 * terminal, and the checks of an unattended queue run for that repository. The repository's value wins over the global
 * one, and either wins over what the process inherited. The kernel reads the file again before each cell, so a change
 * reaches a running session's next command without a restart (`relay-runtime/src/rlm/environment.py`).
 *
 * NEVER a sandbox: a check that would run in one with these values runs on this machine instead, and says why
 * (`core/sandbox/check-runner.ts`). NEVER Relay's own provider sign-in: those keys live in auth.json, and this store is
 * not read for them.
 *
 * A value is never printed, logged or sent anywhere: `relay env list` and the snapshot carry names, scopes and times.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseGitHubRemote } from "@relay/supervisor";
import { lockSync } from "proper-lockfile";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";

export const ENVIRONMENT_FILE = "environment.json";

/** A variable's name, as a shell takes it, and as relayevals.com bounds it. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
export const MAX_ENV_NAME = 64;
/** A repository scope, `owner/name`, as GitHub names one. */
export const REPO_SCOPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
export const MAX_REPO_SCOPE = 120;
/** Longer than any database URL or key; a value this long is something pasted by mistake. */
export const MAX_ENV_VALUE = 32 * 1024;
/** How many variables the store keeps across every scope; the snapshot lists at most this many. */
export const MAX_ENV_ENTRIES = 200;

/**
 * Names Relay or the shell the agent runs in depend on. Replacing them from here would break the agent rather than help
 * the product, so they are refused with the reason.
 */
const RESERVED_NAMES = new Set(["PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "TMPDIR", "SHLVL", "IFS"]);
/**
 * Names that change how a program STARTS rather than what the product reads: a value saved here, from a terminal or
 * from relayevals.com, would run inside every command Relay starts (a preload, a startup file, interpreter options).
 * Refused whoever asks; the web form refuses the same names before sending.
 */
const STARTUP_NAMES = new Set([
	"NODE_OPTIONS",
	"BASH_ENV",
	"ENV",
	"ZDOTDIR",
	"PROMPT_COMMAND",
	"PYTHONSTARTUP",
	"PYTHONHOME",
	"PERL5OPT",
	"RUBYOPT",
]);
const STARTUP_PREFIXES = ["DYLD_", "LD_"];
/**
 * The name an MCP server's bearer token is kept under (`mcpTokenEnvName`). Relay writes it when a server is added from
 * relayevals.com; a person never sets a RELAY_ name, this one included.
 */
const MCP_TOKEN_NAME = /^RELAY_MCP_[A-Z0-9_]+_TOKEN$/u;

export type EnvScope = "global" | string;

export interface EnvironmentStore {
	global: Record<string, string>;
	repos: Record<string, Record<string, string>>;
	updatedAt: { global: Record<string, string>; repos: Record<string, Record<string, string>> };
}

export interface EnvironmentEntry {
	name: string;
	scope: EnvScope;
	/** ISO time it was last set; the file's own time when an older file did not say. */
	updatedAt: string;
}

export function environmentPath(agentDir: string): string {
	return join(agentDir, ENVIRONMENT_FILE);
}

/**
 * Why `name` cannot be stored, in plain words, or undefined when it can. `mcpToken` lets through the one RELAY_ name
 * Relay itself keeps here (an MCP server's token); `relay env set` and `env.set` never pass it.
 */
export function envNameProblem(name: string, options: { mcpToken?: boolean } = {}): string | undefined {
	if (!name) return "Give the variable a name.";
	if (name.length > MAX_ENV_NAME) return `A variable's name is at most ${MAX_ENV_NAME} characters.`;
	if (!ENV_NAME.test(name)) {
		return `${name} is not a variable name: use letters, digits and underscores, not starting with a digit.`;
	}
	if (RESERVED_NAMES.has(name)) return `${name} belongs to this machine's shell; Relay does not replace it.`;
	if (STARTUP_NAMES.has(name) || STARTUP_PREFIXES.some((prefix) => name.startsWith(prefix))) {
		return `${name} changes how programs start; Relay does not set it for you.`;
	}
	if (name.startsWith("RELAY_") || name.startsWith("PI_")) {
		if (options.mcpToken && MCP_TOKEN_NAME.test(name)) return undefined;
		return `${name} is one of Relay's own settings, not your product's; set it in your shell instead.`;
	}
	return undefined;
}

/** Why `scope` is not one, or undefined: "global", or a repository as `owner/name`. */
export function envScopeProblem(scope: string): string | undefined {
	if (scope === "global") return undefined;
	if (
		scope.length > MAX_REPO_SCOPE ||
		!REPO_SCOPE.test(scope) ||
		scope.split("/").some((part) => /^\.+$/u.test(part))
	) {
		return `${scope} is not a repository: name it as owner/name.`;
	}
	return undefined;
}

/** Why `value` cannot be stored, or undefined. It is never quoted back. */
export function envValueProblem(value: string): string | undefined {
	if (value.length === 0) return "The value is empty. Give a value, or remove the variable instead.";
	if (value.length > MAX_ENV_VALUE) return `The value is longer than ${MAX_ENV_VALUE / 1024} KB.`;
	if (value.includes("\0")) return "The value holds a NUL character, which no environment variable can.";
	return undefined;
}

/** The variable an MCP server's bearer token sent from relayevals.com is kept under: `RELAY_MCP_<NAME>_TOKEN`. */
export function mcpTokenEnvName(server: string): string {
	return `RELAY_MCP_${server.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}_TOKEN`;
}

function emptyStore(): EnvironmentStore {
	return { global: {}, repos: {}, updatedAt: { global: {}, repos: {} } };
}

function stringMap(value: unknown, keep: (name: string, value: string) => boolean): Record<string, string> {
	const result: Record<string, string> = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return result;
	for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string" && keep(name, entry)) result[name] = entry;
	}
	return result;
}

/** What a stored name may be: what a person may set, and the MCP token Relay keeps. */
const validName = (name: string) => envNameProblem(name, { mcpToken: true }) === undefined;

/** The store as it is on disk; a missing or damaged file reads as empty, and a bad entry is left out. */
export function readEnvironmentStore(agentDir: string): EnvironmentStore {
	const path = environmentPath(agentDir);
	if (!existsSync(path)) return emptyStore();
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return emptyStore();
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyStore();
	const record = parsed as Record<string, unknown>;
	const store = emptyStore();
	store.global = stringMap(record.global, (name, value) => validName(name) && !envValueProblem(value));
	const repos = record.repos && typeof record.repos === "object" ? (record.repos as Record<string, unknown>) : {};
	for (const [scope, values] of Object.entries(repos)) {
		if (envScopeProblem(scope) || scope === "global") continue;
		const kept = stringMap(values, (name, value) => validName(name) && !envValueProblem(value));
		if (Object.keys(kept).length > 0) store.repos[scope] = kept;
	}
	const updated =
		record.updatedAt && typeof record.updatedAt === "object" ? (record.updatedAt as Record<string, unknown>) : {};
	const isTime = (_name: string, value: string) => Number.isFinite(Date.parse(value));
	store.updatedAt.global = stringMap(updated.global, isTime);
	const updatedRepos =
		updated.repos && typeof updated.repos === "object" ? (updated.repos as Record<string, unknown>) : {};
	for (const [scope, values] of Object.entries(updatedRepos)) {
		if (store.repos[scope]) store.updatedAt.repos[scope] = stringMap(values, isTime);
	}
	return store;
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Reads, changes and writes the store under a lock, so `relay env` and a change from relayevals.com at the same moment
 * both land. The write is atomic and 0600.
 */
function changeStore<T>(agentDir: string, change: (store: EnvironmentStore) => T): T {
	mkdirSync(agentDir, { recursive: true });
	const path = environmentPath(agentDir);
	let release: (() => void) | undefined;
	for (let attempt = 0; ; attempt++) {
		try {
			release = lockSync(path, { realpath: false, lockfilePath: `${path}.lock`, stale: 10_000 });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt >= 200) throw error;
			sleepSync(10);
		}
	}
	try {
		const store = readEnvironmentStore(agentDir);
		const result = change(store);
		writeFileAtomicSync(path, `${JSON.stringify(store, null, "\t")}\n`, 0o600);
		return result;
	} finally {
		release?.();
	}
}

function countEntries(store: EnvironmentStore): number {
	return (
		Object.keys(store.global).length +
		Object.values(store.repos).reduce((total, values) => total + Object.keys(values).length, 0)
	);
}

/**
 * Saves `value` as `name` for `scope`. Throws an Error in plain words when the name, scope or value cannot be stored;
 * the message never holds the value.
 */
export function setEnvironmentValue(
	agentDir: string,
	input: {
		scope: EnvScope;
		name: string;
		value: string;
		now?: number;
		/** Relay saving an MCP server's token as `RELAY_MCP_<NAME>_TOKEN`; never a person's own variable. */
		mcpToken?: boolean;
	},
): { replaced: boolean } {
	const problem =
		envScopeProblem(input.scope) ??
		envNameProblem(input.name, { mcpToken: input.mcpToken === true }) ??
		envValueProblem(input.value);
	if (problem) throw new Error(problem);
	const at = new Date(input.now ?? Date.now()).toISOString();
	return changeStore(agentDir, (store) => {
		if (input.scope !== "global") {
			store.repos[input.scope] ??= {};
			store.updatedAt.repos[input.scope] ??= {};
		}
		const values = input.scope === "global" ? store.global : (store.repos[input.scope] ?? {});
		const replaced = input.name in values;
		if (!replaced && countEntries(store) >= MAX_ENV_ENTRIES) {
			throw new Error(`This machine keeps at most ${MAX_ENV_ENTRIES} variables. Remove one first.`);
		}
		values[input.name] = input.value;
		const times = input.scope === "global" ? store.updatedAt.global : (store.updatedAt.repos[input.scope] ?? {});
		times[input.name] = at;
		return { replaced };
	});
}

/** Removes `name` from `scope`. Resolves whether it was there. */
export function removeEnvironmentValue(agentDir: string, input: { scope: EnvScope; name: string }): boolean {
	const problem = envScopeProblem(input.scope) ?? (ENV_NAME.test(input.name) ? undefined : envNameProblem(input.name));
	if (problem) throw new Error(problem);
	if (!existsSync(environmentPath(agentDir))) return false;
	return changeStore(agentDir, (store) => {
		if (input.scope === "global") {
			const had = input.name in store.global;
			delete store.global[input.name];
			delete store.updatedAt.global[input.name];
			return had;
		}
		const values = store.repos[input.scope];
		const had = values !== undefined && input.name in values;
		if (values) {
			delete values[input.name];
			delete store.updatedAt.repos[input.scope]?.[input.name];
			if (Object.keys(values).length === 0) {
				delete store.repos[input.scope];
				delete store.updatedAt.repos[input.scope];
			}
		}
		return had;
	});
}

/** Every variable's name, scope and time, global first, then each repository; never a value. */
export function listEnvironment(agentDir: string, fallbackTime?: string): EnvironmentEntry[] {
	const store = readEnvironmentStore(agentDir);
	const fileTime = fallbackTime ?? new Date(0).toISOString();
	const entries: EnvironmentEntry[] = Object.keys(store.global)
		.sort()
		.map((name) => ({ name, scope: "global", updatedAt: store.updatedAt.global[name] ?? fileTime }));
	for (const scope of Object.keys(store.repos).sort()) {
		for (const name of Object.keys(store.repos[scope] ?? {}).sort()) {
			entries.push({ name, scope, updatedAt: store.updatedAt.repos[scope]?.[name] ?? fileTime });
		}
	}
	return entries;
}

/** The variables for a process working on `repo` (`owner/name`, or none): the global ones, then the repository's. */
export function environmentFor(agentDir: string, repo: string | undefined): Record<string, string> {
	const store = readEnvironmentStore(agentDir);
	const scoped = repo ? (store.repos[repo] ?? caseInsensitiveRepo(store, repo)) : undefined;
	return { ...store.global, ...(scoped ?? {}) };
}

/** GitHub names are not case-sensitive; a store written as Octo/App still serves octo/app. */
function caseInsensitiveRepo(store: EnvironmentStore, repo: string): Record<string, string> | undefined {
	const wanted = repo.toLowerCase();
	const key = Object.keys(store.repos).find((scope) => scope.toLowerCase() === wanted);
	return key ? store.repos[key] : undefined;
}

const REPO_CACHE_MS = 60_000;
const repoCache = new Map<string, { at: number; repo: string | undefined }>();

/**
 * The GitHub `owner/name` of the repository a folder belongs to (its `origin` remote), or undefined when it has none.
 * Read with git, and kept for a minute per folder, since a session asks before every command it starts.
 */
export function repoOfFolder(cwd: string, now: number = Date.now()): string | undefined {
	const cached = repoCache.get(cwd);
	if (cached && now - cached.at < REPO_CACHE_MS) return cached.repo;
	let repo: string | undefined;
	try {
		const result = spawnSync("git", ["--no-optional-locks", "remote", "get-url", "origin"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		const parsed = result.status === 0 ? parseGitHubRemote(String(result.stdout)) : undefined;
		repo = parsed ? `${parsed.owner}/${parsed.name}` : undefined;
	} catch {
		repo = undefined;
	}
	repoCache.set(cwd, { at: now, repo });
	return repo;
}

/** The store's variables for whatever runs in `cwd`. Never throws: a store that cannot be read gives none. */
export function environmentForFolder(agentDir: string, cwd: string): Record<string, string> {
	try {
		if (!existsSync(environmentPath(agentDir))) return {};
		return environmentFor(agentDir, repoOfFolder(cwd));
	} catch {
		return {};
	}
}

/** What a kernel is told so it can read the store itself before each cell (`rlm/environment.py`). */
export function kernelEnvironmentPointer(agentDir: string, cwd: string): Record<string, string> {
	const repo = repoOfFolder(cwd);
	return {
		RELAY_ENVIRONMENT_FILE: environmentPath(agentDir),
		...(repo ? { RELAY_ENVIRONMENT_REPO: repo } : {}),
	};
}
