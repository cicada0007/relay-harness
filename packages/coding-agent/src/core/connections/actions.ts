/**
 * THE EIGHT CONNECTION COMMANDS FROM relayevals.com (Connections §3), applied by the sync agent.
 *
 *   connection.key.set    {provider, sealed}            open → save the API key → ask the provider's model list
 *   connection.key.remove {provider}                    remove the saved API key, never a sign-in
 *   connection.signin     {provider}                    open the provider's sign-in in this machine's browser
 *   mcp.add               {name, url, auth, sealed?}    save the server (a bearer token goes to the environment store)
 *   mcp.signin            {name}                        open the server's OAuth sign-in in this machine's browser
 *   mcp.remove            {name}                        remove the server and its token
 *   env.set               {scope, name, sealed}         open → save in the environment store
 *   env.remove            {scope, name}                 remove it
 *
 * Every one is refused while control is off (by `actions.ts`, before any of this runs), and none is plan-gated. The
 * arguments are checked again here whatever the site checked. A secret arrives sealed to this machine (`seal.ts`) and is
 * opened only for the action and target it was sealed for; its plaintext lives in a local variable until it is in its
 * store, and is never in an ack, a notice, the audit log or an error. The ack says what happened in plain words, and the
 * same words, after "relayevals.com: ", reach every running terminal as a notice (`notices.ts`).
 */

import { hostname } from "node:os";
import { createMcpOAuthProvider, getCatalogEntry } from "@relay/ai/mcp";
import { registerOAuthProvider, scrubSecrets } from "@relay/ai/oauth";
import { APP_NAME } from "../../config.js";
import { anthropicSignInRemovedMessage, isAnthropicSubscriptionToken } from "../anthropic-subscription.js";
import type { AuthStorage } from "../auth-storage.js";
import { CLAUDE_PLAN_LOGIN_COMMAND, CLAUDE_PLAN_PROVIDER } from "../claude-plan/provider.js";
import type { FleetCommand } from "../fleet/snapshot.js";
import type { ModelRegistry } from "../model-registry.js";
import { forgetProviderCheck } from "../provider-check.js";
import type { McpServerConfig, SettingsManager } from "../settings-manager.js";
import {
	ENV_NAME,
	envNameProblem,
	envScopeProblem,
	envValueProblem,
	MAX_ENV_NAME,
	mcpTokenEnvName,
	removeEnvironmentValue,
	setEnvironmentValue,
} from "./environment.js";
import { checkMcpServer, forgetMcpCheck, type McpCheck, mcpTargetOf } from "./mcp-probe.js";
import { appendNotice, type NoticeKind } from "./notices.js";
import { checkProviderKey } from "./provider-key-check.js";
import { loadConnectionsKey, openSealed, readSealedSecret, SEAL_REFUSAL, SealError } from "./seal.js";
import { type BackgroundSignIns, canSignInFromHere, noBrowserHere, type SignInEnd } from "./signins.js";
import { canSetKeyFor, MAX_MCP_NAME, MCP_NAME, providerName } from "./snapshot.js";
import { forgetBuiltin, markBuiltinAdded } from "./state.js";

export const CONNECTION_ACTIONS = [
	"connection.key.set",
	"connection.key.remove",
	"connection.signin",
	"mcp.add",
	"mcp.signin",
	"mcp.remove",
	"env.set",
	"env.remove",
] as const;

export type ConnectionAction = (typeof CONNECTION_ACTIONS)[number];

export function isConnectionAction(action: string): action is ConnectionAction {
	return (CONNECTION_ACTIONS as readonly string[]).includes(action);
}

/** What a connection command reaches on this machine. The sync agent passes its own; tests pass theirs. */
export interface ConnectionCommandDeps {
	agentDir: string;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settingsManager: SettingsManager;
	/** One per sync agent, so a sign-in outlives the sync that started it. */
	signIns: BackgroundSignIns;
	/** How this machine is named in an ack: its label, else its host name. */
	machine?: string;
	/** Wakes a sync, so the dashboard hears how a sign-in ended without waiting for the timer. */
	nudge?: () => void;
	fetch?: typeof globalThis.fetch;
	env?: NodeJS.ProcessEnv;
}

export interface ConnectionResult {
	status: "applied" | "refused";
	message: string;
	/** Tokens of the message the ack keeps as they are, though they look like paths: a repository's owner/name. */
	keep?: string[];
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const MAX_KEY_LENGTH = 1024;
const MAX_TOKEN_LENGTH = 8 * 1024;
const MAX_URL = 2048;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const applied = (message: string, keep?: string[]): ConnectionResult => ({
	status: "applied",
	message,
	...(keep ? { keep } : {}),
});
const refused = (message: string, keep?: string[]): ConnectionResult => ({
	status: "refused",
	message,
	...(keep ? { keep } : {}),
});

/** This machine as an ack names it: "studio". */
export function machineName(label?: string): string {
	if (label?.trim()) return label.trim();
	return hostname().replace(/\.local$/u, "") || "this machine";
}

/** The audit log's target for a connection command: names only, never a value, a URL or a sealed blob. */
export function connectionAuditTarget(command: FleetCommand): string | undefined {
	const { args } = command;
	const text = (value: unknown, pattern: RegExp, max: number) =>
		typeof value === "string" && value.length <= max && pattern.test(value) ? value : undefined;
	switch (command.action as string) {
		case "connection.key.set":
		case "connection.key.remove":
		case "connection.signin":
			return text(args.provider, PROVIDER_ID, 64);
		case "mcp.add":
		case "mcp.signin":
		case "mcp.remove":
			return text(args.name, MCP_NAME, MAX_MCP_NAME);
		case "env.set":
		case "env.remove": {
			const scope = typeof args.scope === "string" && !envScopeProblem(args.scope) ? args.scope : undefined;
			const name =
				typeof args.name === "string" && args.name.length <= MAX_ENV_NAME && ENV_NAME.test(args.name)
					? args.name
					: undefined;
			return scope && name ? `${scope} ${name}` : undefined;
		}
		default:
			return undefined;
	}
}

/** The contract's limits on what a connection command carries, checked again here: the site is not the only line. */
export function checkConnectionArgs(command: FleetCommand): string | undefined {
	const { args } = command;
	const sealed = () =>
		readSealedSecret(args.sealed) ? undefined : "The secret is missing or not sealed as Relay seals one.";
	const provider = () =>
		typeof args.provider === "string" && PROVIDER_ID.test(args.provider)
			? undefined
			: "provider is not one this machine knows.";
	const server = () =>
		typeof args.name === "string" && args.name.length <= MAX_MCP_NAME && MCP_NAME.test(args.name)
			? undefined
			: `An MCP server's name is up to ${MAX_MCP_NAME} lowercase letters, digits, - and _, starting with a letter or digit.`;
	const envTarget = (removing: boolean) => {
		if (typeof args.scope !== "string") return "Say which repository the variable is for, or global.";
		if (typeof args.name !== "string") return "Give the variable a name.";
		// Anything stored may be removed, the MCP token Relay keeps included; only what a person may set can be set.
		return envScopeProblem(args.scope) ?? envNameProblem(args.name, { mcpToken: removing });
	};
	switch (command.action as ConnectionAction) {
		case "connection.key.set":
			return provider() ?? sealed();
		case "connection.key.remove":
		case "connection.signin":
			return provider();
		case "mcp.add": {
			const problem = server();
			if (problem) return problem;
			if (args.auth !== "oauth" && args.auth !== "bearer" && args.auth !== "none") {
				return "auth is oauth, bearer or none.";
			}
			if (args.url !== undefined && (typeof args.url !== "string" || args.url.length > MAX_URL)) {
				return `url is an address of at most ${MAX_URL} characters.`;
			}
			if (args.auth === "bearer") return sealed();
			return args.sealed === undefined ? undefined : "Only a server signed in with a token takes a secret.";
		}
		case "mcp.signin":
		case "mcp.remove":
			return server();
		case "env.set":
			return envTarget(false) ?? sealed();
		case "env.remove":
			return envTarget(true);
		default:
			return undefined;
	}
}

/** Opens a command's sealed secret for its own action and target, or throws the plain refusal. */
function openCommandSecret(agentDir: string, command: FleetCommand, target: string): string {
	const sealed = readSealedSecret(command.args.sealed);
	const key = loadConnectionsKey(agentDir);
	if (!sealed || !key) throw new SealError();
	return openSealed(key, sealed, command.action, target);
}

function notice(agentDir: string, kind: NoticeKind, message: string): void {
	appendNotice(agentDir, { kind, text: `relayevals.com: ${message.replace(/\.$/u, "")}` });
}

/**
 * Applies one connection command. Resolves what happened in plain words; throws only for a refusal whose words are its
 * message, as the other commands do.
 */
export async function applyConnectionCommand(
	command: FleetCommand,
	deps: ConnectionCommandDeps,
): Promise<ConnectionResult> {
	const problem = checkConnectionArgs(command);
	if (problem) return refused(problem);
	const machine = deps.machine ?? machineName();
	try {
		switch (command.action as ConnectionAction) {
			case "connection.key.set":
				return await setProviderKey(command, deps);
			case "connection.key.remove":
				return removeProviderKey(command, deps, machine);
			case "connection.signin":
				return await signInProvider(command, deps, machine);
			case "mcp.add":
				return await addMcpServer(command, deps, machine);
			case "mcp.signin":
				return await signInMcpServer(String(command.args.name), deps, machine, "");
			case "mcp.remove":
				return await removeMcpServer(String(command.args.name), deps, machine);
			case "env.set":
				return setEnv(command, deps);
			case "env.remove":
				return removeEnv(command, deps);
			default:
				return refused(`The action ${command.action} is not one this machine applies.`);
		}
	} catch (error) {
		if (error instanceof SealError) return refused(SEAL_REFUSAL);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// AI providers
// ---------------------------------------------------------------------------

async function setProviderKey(command: FleetCommand, deps: ConnectionCommandDeps): Promise<ConnectionResult> {
	const provider = String(command.args.provider);
	const name = providerName(deps, provider);
	if (!canSetKeyFor(deps, provider)) {
		return refused(
			`A key for ${name} cannot be saved from relayevals.com. Use /login in ${APP_NAME} on that machine.`,
		);
	}
	const key = openCommandSecret(deps.agentDir, command, provider).trim();
	if (!key) return refused("The key was empty. Paste the key and send it again.");
	if (/\s/u.test(key) || key.length > MAX_KEY_LENGTH) {
		return refused("That does not look like one API key. Paste the key alone, with nothing around it.");
	}
	if (provider === "anthropic" && isAnthropicSubscriptionToken(key)) return refused(anthropicSignInRemovedMessage());
	// Another process (a terminal's /login) may have written since this agent last read the file.
	deps.authStorage.reload();
	const saved = deps.authStorage.set(provider, { type: "api_key", key });
	if (!saved.saved) return refused(`The key was not saved: ${scrubSecrets(saved.error.message, [key])}`);
	deps.modelRegistry.refresh();
	const check = await checkProviderKey({
		registry: deps.modelRegistry,
		provider,
		agentDir: deps.agentDir,
		...(deps.fetch ? { fetch: deps.fetch } : {}),
	});
	const reason = (check.error ?? "").replace(/\.$/u, "");
	const message =
		check.outcome === "ok"
			? `${name} key saved and working.`
			: check.outcome === "timeout"
				? `Saved, but ${name} did not answer within ${Math.round(check.latencyMs / 1000) || 20} s.`
				: reason.startsWith("it could not be reached")
					? `Saved, but ${name} ${reason.replace(/^it /u, "")}.`
					: `Saved, but ${name} refused it: ${reason}.`;
	notice(deps.agentDir, "provider", message);
	return applied(message);
}

function removeProviderKey(command: FleetCommand, deps: ConnectionCommandDeps, machine: string): ConnectionResult {
	const provider = String(command.args.provider);
	const name = providerName(deps, provider);
	deps.authStorage.reload();
	const stored = deps.authStorage.get(provider);
	if (!stored) return applied(`${name} had no saved key on ${machine}.`);
	if (stored.type !== "api_key") {
		return refused(`${name} is connected by a sign-in on ${machine}, not a saved key. Sign out there with /logout.`);
	}
	const removed = deps.authStorage.remove(provider);
	if (!removed.saved) return refused(`The key could not be removed: ${removed.error.message}`);
	forgetProviderCheck(deps.agentDir, provider);
	deps.modelRegistry.refresh();
	const status = deps.authStorage.getAuthStatus(provider);
	const message =
		status.configured && status.source === "environment"
			? `${name} key removed. ${name} still connects through ${status.label ?? "a variable"} in ${machine}'s environment.`
			: `${name} key removed.`;
	notice(deps.agentDir, "provider", message);
	return applied(message);
}

async function signInProvider(
	command: FleetCommand,
	deps: ConnectionCommandDeps,
	machine: string,
): Promise<ConnectionResult> {
	const provider = String(command.args.provider);
	const name = providerName(deps, provider);
	if (provider === CLAUDE_PLAN_PROVIDER) {
		return refused(
			`${name} signs in through Claude's own program, in a terminal: run ${CLAUDE_PLAN_LOGIN_COMMAND} on ${machine}.`,
		);
	}
	if (!canSignInFromHere(provider, deps.env)) {
		const noBrowser = noBrowserHere(deps.env);
		return refused(
			noBrowser
				? `${noBrowser} Sign in to ${name} on ${machine} with /login in ${APP_NAME}.`
				: `${name} cannot be signed in from relayevals.com. Use /login in ${APP_NAME} on ${machine}.`,
		);
	}
	const started = await deps.signIns.start(provider, (end) => {
		if (end.ok) deps.modelRegistry.refresh();
		notice(
			deps.agentDir,
			"provider",
			end.ok ? `${name} signed in on ${machine}.` : `${name} sign-in did not finish: ${end.reason}`,
		);
		deps.nudge?.();
	});
	return applied(
		started.state === "running"
			? `${name} sign-in is already open in the browser on ${machine}. Finish it there.`
			: `Opened ${name} sign-in in the browser on ${machine}. Finish it there.`,
	);
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

/** The address a server may be added with: https, or http to this machine. Undefined when it may not. */
function serverUrl(value: string): string | undefined {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.username || url.password || url.hash) return undefined;
	if (url.protocol === "https:") return url.toString();
	if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return url.toString();
	return undefined;
}

async function flushSettings(settings: SettingsManager): Promise<void> {
	await settings.flush();
	const error = settings.drainErrors("global")[0];
	if (error) throw error.error;
}

function labelOf(name: string): string {
	return getCatalogEntry(name)?.label ?? name;
}

function describeCheck(check: McpCheck): string {
	if (check.status === "connected") {
		return `It answers with ${check.tools ?? 0} ${check.tools === 1 ? "tool" : "tools"}.`;
	}
	return check.message ?? "It did not answer.";
}

async function addMcpServer(
	command: FleetCommand,
	deps: ConnectionCommandDeps,
	machine: string,
): Promise<ConnectionResult> {
	const name = String(command.args.name);
	const auth = command.args.auth as "oauth" | "bearer" | "none";
	const servers = deps.settingsManager.getGlobalMcpServers() ?? {};
	const existing = servers[name];
	if (existing?.type === "stdio") {
		return refused(`${name} was added in the terminal on ${machine}; change it there with ${APP_NAME} mcp add.`);
	}
	const catalog = getCatalogEntry(name);
	if (catalog && !existing) {
		const url = typeof command.args.url === "string" ? command.args.url : undefined;
		if (auth !== "oauth" || (url !== undefined && url !== catalog.url)) {
			return refused(`${catalog.label} is built in to ${APP_NAME}; connect it with its own Connect button.`);
		}
		markBuiltinAdded(deps.agentDir, name);
		forgetMcpCheck(deps.agentDir, name);
		if (deps.authStorage.get(`mcp:${name}`)) {
			const target = mcpTargetOf(name, undefined);
			const check = target ? await checkMcpServer(target, checkDeps(deps)) : undefined;
			const message = `${catalog.label} is already signed in on ${machine}.${check ? ` ${describeCheck(check)}` : ""}`;
			notice(deps.agentDir, "mcp", message);
			return applied(message);
		}
		return signInMcpServer(name, deps, machine, `Added ${catalog.label}. `);
	}
	if (catalog && existing) {
		return refused(`${name} is set up in the terminal on ${machine}; change it there.`);
	}
	if (typeof command.args.url !== "string") return refused("Give the server's address.");
	const url = serverUrl(command.args.url);
	if (!url) {
		return refused("The address must be https, or http to this machine (localhost), with no password in it.");
	}
	if (auth === "oauth" && !url.startsWith("https:")) return refused("A server that signs in needs an https address.");
	let token: string | undefined;
	if (auth === "bearer") {
		token = openCommandSecret(deps.agentDir, command, name).trim();
		if (!token) return refused("The token was empty. Paste the token and send it again.");
		if (/\s/u.test(token) || token.length > MAX_TOKEN_LENGTH) {
			return refused("That does not look like one token. Paste the token alone, with nothing around it.");
		}
	}
	const tokenVar = mcpTokenEnvName(name);
	// A token stored for an earlier version of this server must never be replayed to the new address.
	deps.authStorage.reload();
	try {
		deps.authStorage.removeVerified(`mcp:${name}`);
	} catch (error) {
		return refused(
			`The server's old sign-in could not be removed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (token !== undefined) {
		setEnvironmentValue(deps.agentDir, { scope: "global", name: tokenVar, value: token, mcpToken: true });
	} else if (existing?.type === "http" && existing.bearerTokenEnvVar === tokenVar) {
		removeEnvironmentValue(deps.agentDir, { scope: "global", name: tokenVar });
	}
	const config: McpServerConfig = {
		type: "http",
		url,
		...(auth === "bearer" ? { bearerTokenEnvVar: tokenVar } : {}),
		...(auth === "oauth" ? { oauth: true } : {}),
	};
	deps.settingsManager.setGlobalMcpServer(name, config, true);
	await flushSettings(deps.settingsManager);
	forgetMcpCheck(deps.agentDir, name);
	const verb = existing ? "Replaced" : "Added";
	if (auth === "oauth") {
		registerOAuthProvider(createMcpOAuthProvider({ server: name, label: name, url }));
		return signInMcpServer(name, deps, machine, `${verb} ${name}. `);
	}
	const target = mcpTargetOf(name, config);
	const check = target ? await checkMcpServer(target, checkDeps(deps)) : undefined;
	const message = check
		? check.status === "connected"
			? `${verb} ${name}. ${describeCheck(check)}`
			: `${verb} ${name}, but it is not working yet: ${describeCheck(check)}`
		: `${verb} ${name}.`;
	notice(deps.agentDir, "mcp", message);
	return applied(message);
}

function checkDeps(deps: ConnectionCommandDeps) {
	return {
		agentDir: deps.agentDir,
		authStorage: deps.authStorage,
		...(deps.fetch ? { fetch: deps.fetch } : {}),
		...(deps.env ? { env: deps.env } : {}),
	};
}

/** Opens an MCP server's OAuth sign-in; `prefix` is what an add already did ("Added Linear. "). */
async function signInMcpServer(
	name: string,
	deps: ConnectionCommandDeps,
	machine: string,
	prefix: string,
): Promise<ConnectionResult> {
	const config = deps.settingsManager.getGlobalMcpServers()?.[name];
	const catalog = getCatalogEntry(name);
	const label = labelOf(name);
	if (!config && !catalog) return refused(`There is no MCP server called ${name} on ${machine}.`);
	if (config?.type === "stdio") return refused(`${name} runs on ${machine} itself and has no sign-in.`);
	if (config && catalog)
		return refused(`${name} is set up in the terminal on ${machine}; sign in there with /mcp login ${name}.`);
	if (config?.type === "http" && config.oauth !== true) {
		return refused(`${name} ${config.bearerTokenEnvVar ? "uses a token" : "needs no sign-in"}, not a sign-in.`);
	}
	if (config?.type === "http") {
		registerOAuthProvider(createMcpOAuthProvider({ server: name, label: name, url: config.url }));
	}
	const noBrowser = noBrowserHere(deps.env);
	if (noBrowser) {
		return refused(`${prefix}${noBrowser} Sign in to ${label} on ${machine} with /mcp login ${name} in ${APP_NAME}.`);
	}
	const started = await deps.signIns.start(`mcp:${name}`, async (end: SignInEnd) => {
		let message: string;
		if (end.ok) {
			const target = mcpTargetOf(name, deps.settingsManager.getGlobalMcpServers()?.[name]);
			const check = target ? await checkMcpServer(target, checkDeps(deps)) : undefined;
			message = check
				? check.status === "connected"
					? `${label} signed in and working (${check.tools ?? 0} ${check.tools === 1 ? "tool" : "tools"}).`
					: `${label} signed in, but it is not working yet: ${describeCheck(check)}`
				: `${label} signed in.`;
		} else {
			message = `${label} sign-in did not finish: ${end.reason}`;
		}
		notice(deps.agentDir, "mcp", message);
		deps.nudge?.();
	});
	const message =
		started.state === "running"
			? `${prefix}${label} sign-in is already open in the browser on ${machine}. Finish it there.`
			: `${prefix}Opened ${label} sign-in in the browser on ${machine}. Finish it there.`;
	if (prefix) notice(deps.agentDir, "mcp", message);
	return applied(message);
}

async function removeMcpServer(name: string, deps: ConnectionCommandDeps, machine: string): Promise<ConnectionResult> {
	const config = deps.settingsManager.getGlobalMcpServers()?.[name];
	const catalog = getCatalogEntry(name);
	const label = labelOf(name);
	if (config?.type === "stdio") {
		return refused(
			`${name} was added in the terminal on ${machine}; remove it there with ${APP_NAME} mcp remove ${name}.`,
		);
	}
	deps.authStorage.reload();
	if (!config) {
		if (!catalog) return applied(`Nothing to remove: ${name} is not on ${machine}.`);
		const signedIn = deps.authStorage.get(`mcp:${name}`) !== undefined;
		deps.authStorage.removeVerified(`mcp:${name}`);
		forgetBuiltin(deps.agentDir, name);
		forgetMcpCheck(deps.agentDir, name);
		const message = signedIn ? `Removed ${label}.` : `${label} was not connected on ${machine}.`;
		notice(deps.agentDir, "mcp", message);
		return applied(message);
	}
	if (catalog) return refused(`${name} is set up in the terminal on ${machine}; remove it there.`);
	deps.authStorage.removeVerified(`mcp:${name}`);
	deps.settingsManager.removeGlobalMcpServer(name);
	await flushSettings(deps.settingsManager);
	const tokenVar = mcpTokenEnvName(name);
	if (config.bearerTokenEnvVar === tokenVar)
		removeEnvironmentValue(deps.agentDir, { scope: "global", name: tokenVar });
	forgetMcpCheck(deps.agentDir, name);
	const message = `Removed ${label}.`;
	notice(deps.agentDir, "mcp", message);
	return applied(message);
}

// ---------------------------------------------------------------------------
// Environment variables
// ---------------------------------------------------------------------------

function scopeWords(scope: string): string {
	return scope === "global" ? "all repositories" : scope;
}

function setEnv(command: FleetCommand, deps: ConnectionCommandDeps): ConnectionResult {
	const scope = String(command.args.scope);
	const name = String(command.args.name);
	const value = openCommandSecret(deps.agentDir, command, `${scope}:${name}`);
	const problem = envValueProblem(value);
	if (problem) return refused(problem);
	setEnvironmentValue(deps.agentDir, { scope, name, value });
	const message = `${name} saved for ${scopeWords(scope)}.`;
	notice(deps.agentDir, "env", message);
	return applied(message, scope === "global" ? undefined : [scope]);
}

function removeEnv(command: FleetCommand, deps: ConnectionCommandDeps): ConnectionResult {
	const scope = String(command.args.scope);
	const name = String(command.args.name);
	const removed = removeEnvironmentValue(deps.agentDir, { scope, name });
	const message = removed
		? `${name} removed from ${scopeWords(scope)}.`
		: `${name} was not set for ${scopeWords(scope)}.`;
	if (removed) notice(deps.agentDir, "env", message);
	return applied(message, scope === "global" ? undefined : [scope]);
}
