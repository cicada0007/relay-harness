import { getCatalogEntry } from "@relay/ai/mcp";
import { APP_NAME, getAgentDir } from "../../config.js";
import { mcpTokenEnvName, removeEnvironmentValue } from "../connections/environment.js";
import {
	detectMcpAuth,
	type McpAuthDetection,
	shownMcpAddress,
	sseAddressNote,
	sseOnlyRefusal,
} from "../connections/mcp-probe.js";
import { countBlocked } from "../counts/sender.js";
import type { McpServerConfig, SettingsManager } from "../settings-manager.js";

export type McpManagementAction = "add" | "list" | "get" | "remove";

/** Every `relay mcp` subcommand, one example each; the same forms work after /mcp inside relay. */
export const MCP_USAGE = [
	`Usage: ${APP_NAME} mcp <command> (the same after /mcp inside ${APP_NAME}):`,
	`  ${APP_NAME} mcp add --url https://mcp.deepwiki.com/mcp   add a server; a name is optional`,
	`  ${APP_NAME} mcp login higgsfield                         sign in to a server`,
	`  ${APP_NAME} mcp logout higgsfield                        sign out, keeping the server`,
	`  ${APP_NAME} mcp list                                     list the servers`,
	`  ${APP_NAME} mcp get deepwiki                             show one server`,
	`  ${APP_NAME} mcp remove deepwiki                          remove a server`,
].join("\n");

export interface McpManagementResult {
	action: McpManagementAction;
	message: string;
	changed: boolean;
	serverChange?: {
		name: string;
		transport: McpServerConfig["type"];
		verb: "added" | "replaced" | "removed";
		usesOAuth: boolean;
	};
	/** Asked with no auth flag, the server turned out to sign in: a terminal with a person at it signs in now. */
	signInNext?: { name: string; url: string };
	/** Asked with no auth flag, the server answered without a credential, with this many tools. */
	answers?: number;
	/** Said before the message: the name made from the address, the current address used for an older SSE one. */
	notes?: string[];
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface McpCredentialStore {
	/** Disk-verified removal: throws when the credential may still exist on disk. */
	removeVerified(provider: string): void;
}

export async function runMcpManagementCommand(
	args: readonly string[],
	settingsManager: SettingsManager,
	authStorage?: McpCredentialStore,
	/** Where the environment store is: a token saved for the server from relayevals.com goes with it. */
	agentDir: string = getAgentDir(),
	/** How an http server added with no auth flag is asked what it needs; tests stand in for the network. */
	options: { detect?: (url: string) => Promise<McpAuthDetection> } = {},
): Promise<McpManagementResult> {
	const action = args[0];
	if (action === "list") {
		requireCount(args, 1, "mcp list");
		return { action, message: formatMcpServerList(settingsManager.getGlobalMcpServers()), changed: false };
	}
	if (action === "get") {
		requireCount(args, 2, "mcp get <name>");
		const name = validateName(args[1]!);
		const config = settingsManager.getGlobalMcpServers()?.[name];
		if (!config) throw new Error(`MCP server "${name}" was not found.`);
		return { action, message: formatMcpServer(name, config), changed: false };
	}
	if (action === "remove") {
		requireCount(args, 2, "mcp remove <name>");
		const name = validateName(args[1]!);
		const config = settingsManager.getGlobalMcpServers()?.[name];
		if (!config || !settingsManager.removeGlobalMcpServer(name)) {
			throw new Error(`MCP server "${name}" was not found.`);
		}
		await flushGlobalSettings(settingsManager);
		dropServerCredentials(name, authStorage);
		dropSavedToken(name, config, agentDir);
		return {
			action,
			message: `Removed MCP server "${name}".`,
			changed: true,
			serverChange: {
				name,
				transport: config.type,
				verb: "removed",
				usesOAuth: config.type === "http" && config.oauth === true,
			},
		};
	}
	if (action === "add") {
		const { name, config: parsed, force, detect, derivedName } = parseMcpAddArgs(args.slice(1));
		const replaced = settingsManager.getGlobalMcpServers()?.[name] !== undefined;
		if (replaced && !force) {
			if (derivedName && parsed.type === "http") {
				throw new Error(
					`A server named "${name}" is already added. To add this one too, give it a name: ${APP_NAME} mcp add ${name}-2 --url ${shownUrl(parsed.url)} (or add --force to replace "${name}").`,
				);
			}
			throw new Error(`MCP server "${name}" already exists. Use --force to replace it.`);
		}
		const notes: string[] = derivedName ? [`Adding it as ${name}.`] : [];
		// No auth flag: the server is asked what it needs, before anything is saved (`detectMcpAuth`).
		let config = parsed;
		let answers: number | undefined;
		if (detect && parsed.type === "http") {
			const found = await (options.detect ?? ((url: string) => detectMcpAuth(url)))(parsed.url);
			config = detectedConfig(name, parsed, found);
			if (found.kind === "none") answers = found.tools;
			if ((found.kind === "none" || found.kind === "oauth") && found.usedUrl)
				notes.push(sseAddressNote(found.usedUrl));
		}
		// Any add may repoint a name an authored skill resolves by (e.g. slack); a stored token must never replay there.
		// Verified drop first: every partial failure lands on re-login, never on old-token-with-new-URL.
		dropServerCredentials(name, authStorage);
		settingsManager.setGlobalMcpServer(name, config, force);
		await flushGlobalSettings(settingsManager);
		const usesOAuth = config.type === "http" && config.oauth === true;
		const found =
			answers !== undefined
				? ` It answers with ${answers} ${answers === 1 ? "tool" : "tools"}.`
				: detect && usesOAuth
					? ` It signs in: run ${APP_NAME} mcp login ${name} to connect.`
					: "";
		return {
			action,
			message: `${replaced ? "Replaced" : "Added"} MCP server "${name}".${found}`,
			...(notes.length > 0 ? { notes } : {}),
			changed: true,
			...(detect && usesOAuth && config.type === "http" ? { signInNext: { name, url: config.url } } : {}),
			...(answers === undefined ? {} : { answers }),
			serverChange: {
				name,
				transport: config.type,
				verb: replaced ? "replaced" : "added",
				usesOAuth,
			},
		};
	}
	throw new Error(MCP_USAGE);
}

/**
 * What an http server added with no auth flag turned out to need, as the config to save; throws, in plain words and
 * without the address's path or query, when it cannot be added that way.
 */
function detectedConfig(
	name: string,
	config: McpServerConfig & { type: "http" },
	found: McpAuthDetection,
): McpServerConfig {
	const host = new URL(config.url).host;
	switch (found.kind) {
		case "none":
			return { ...config, ...(found.usedUrl ? { url: found.usedUrl } : {}) };
		case "oauth":
			return { ...config, ...(found.usedUrl ? { url: found.usedUrl } : {}), oauth: true };
		case "sse_only":
			throw new Error(sseOnlyRefusal(found.host));
		case "token":
			throw new Error(
				`${name} asks for a token. Save it with ${APP_NAME} env set NAME, then add the server again with --bearer-token-env-var NAME${found.usedUrl ? `, at its current address (${shownMcpAddress(found.usedUrl)}, not …/sse)` : ""}.`,
			);
		case "unreachable":
			countBlocked("MCP_UNREACHABLE");
			throw new Error(`Could not reach ${host}: ${found.reason}. Check the address.`);
		case "not_mcp":
			throw new Error(`${host} did not answer as an MCP server: ${found.reason}. Check the address.`);
	}
}

/**
 * A server's name from its address, for `relay mcp add --url <url>` with no name: the host's first label once a leading
 * `mcp.`, `www.` or `api.` is dropped (mcp.deepwiki.com → deepwiki, mcp.composio.dev → composio), lower case, with
 * anything a name cannot hold made a hyphen, at most 32 characters (what relayevals.com lists). "server" when nothing
 * is left.
 */
export function mcpNameFromUrl(url: string): string {
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase();
	} catch {
		return "server";
	}
	const label = (host.replace(/^(?:mcp|www|api)\./u, "").split(".")[0] ?? "")
		.replace(/[^a-z0-9_-]+/gu, "-")
		.replace(/^[^a-z0-9]+/u, "")
		.slice(0, 32)
		.replace(/[-_]+$/u, "");
	return label || "server";
}

/** An address as an example command shows it: its origin, then "/…" for any path, never the path or query itself. */
export function shownUrl(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.origin}${parsed.pathname === "/" && !parsed.search ? "" : "/…"}`;
	} catch {
		return "https://…";
	}
}

export function parseMcpAddArgs(args: readonly string[]): {
	name: string;
	config: McpServerConfig;
	force: boolean;
	/** An http server with no auth flag: what it needs is asked of it before it is saved. */
	detect?: true;
	/** No name was given: it was made from the address (`mcpNameFromUrl`). */
	derivedName?: true;
} {
	// The name is optional for an http server: `relay mcp add --url <url>`.
	const given = args[0] !== undefined && !args[0].startsWith("-") ? args[0] : undefined;
	const rest = given === undefined ? args : args.slice(1);
	const separator = rest.indexOf("--");
	const optionArgs = rest.slice(0, separator === -1 ? undefined : separator);
	const commandArgs = separator === -1 ? [] : rest.slice(separator + 1);
	let url: string | undefined;
	let bearerTokenEnvVar: string | undefined;
	let oauth = false;
	let noAuth = false;
	let force = false;
	let cwd: string | undefined;
	const env: Record<string, { env: string }> = Object.create(null);
	const seenOptions = new Set<string>();

	for (let index = 0; index < optionArgs.length; index++) {
		const option = optionArgs[index]!;
		if (option !== "--env" && seenOptions.has(option)) throw new Error(`Duplicate MCP add option: ${option}`);
		seenOptions.add(option);
		if (option === "--oauth" || option === "--force" || option === "--no-auth") {
			if (option === "--oauth") oauth = true;
			else if (option === "--no-auth") noAuth = true;
			else force = true;
			continue;
		}
		if (option !== "--url" && option !== "--bearer-token-env-var" && option !== "--cwd" && option !== "--env") {
			throw new Error(`Unknown MCP add option: ${option}`);
		}
		const value = optionArgs[++index];
		if (value === undefined || value === "") throw new Error(`${option} requires a value.`);
		if (option === "--url") url = value;
		else if (option === "--bearer-token-env-var") bearerTokenEnvVar = validateEnvName(value, option);
		else if (option === "--cwd") cwd = value;
		else {
			const equals = value.indexOf("=");
			if (equals <= 0 || equals === value.length - 1) {
				throw new Error("--env must use CHILD=SOURCE, where both sides are environment variable names.");
			}
			const child = validateEnvName(value.slice(0, equals), "--env child");
			const source = validateEnvName(value.slice(equals + 1), "--env source");
			if (env[child]) throw new Error(`Duplicate child environment variable: ${child}`);
			env[child] = { env: source };
		}
	}

	if (separator !== -1) {
		if (url || bearerTokenEnvVar || oauth || noAuth) throw new Error("Stdio MCP servers cannot use HTTP options.");
		if (given === undefined) throw new Error(`Name the server: ${APP_NAME} mcp add <name> -- <command> [args...]`);
		const name = addName(given, undefined);
		if (commandArgs.length === 0 || !commandArgs[0]?.trim()) {
			throw new Error("A command is required after --.");
		}
		if (commandArgs.some((part) => part.includes("\0"))) throw new Error("MCP command arguments cannot contain NUL.");
		return {
			name,
			force,
			config: {
				type: "stdio",
				command: commandArgs[0]!,
				...(commandArgs.length > 1 ? { args: commandArgs.slice(1) } : {}),
				...(cwd ? { cwd } : {}),
				...(Object.keys(env).length > 0 ? { env } : {}),
			},
		};
	}

	if (cwd || Object.keys(env).length > 0) throw new Error("--cwd and --env require a stdio command after --.");
	if (!url) {
		throw new Error(
			`Give the server's address: ${APP_NAME} mcp add --url https://mcp.example.com/mcp (a name is optional). For a command on this machine: ${APP_NAME} mcp add <name> -- <command> [args...]`,
		);
	}
	const checkedUrl = validateHttpUrl(url);
	const name = addName(given, checkedUrl);
	if ([Boolean(bearerTokenEnvVar), oauth, noAuth].filter(Boolean).length > 1) {
		throw new Error("Use one of --oauth, --bearer-token-env-var and --no-auth, or none to have the server asked.");
	}
	return {
		name,
		force,
		...(oauth || bearerTokenEnvVar || noAuth ? {} : { detect: true as const }),
		...(given === undefined ? { derivedName: true as const } : {}),
		config: {
			type: "http",
			url: checkedUrl,
			...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
			...(oauth ? { oauth: true } : {}),
		},
	};
}

export function formatMcpServerList(servers: Record<string, McpServerConfig> | undefined): string {
	const entries = Object.entries(servers ?? {}).sort(([left], [right]) => left.localeCompare(right));
	if (entries.length === 0) return "No user-configured MCP servers.";
	return entries.map(([name, config]) => formatMcpServerSummary(name, config)).join("\n");
}

export function formatMcpServer(name: string, config: McpServerConfig): string {
	return `${name}: ${config.type}`;
}

function formatMcpServerSummary(name: string, config: McpServerConfig): string {
	return formatMcpServer(name, config);
}

/**
 * The name `relay mcp add` saves under: the one given, checked, else one made from the address. A wrong name is refused
 * with the exact command to type instead.
 */
function addName(given: string | undefined, url: string | undefined): string {
	const example = url
		? `${APP_NAME} mcp add ${mcpNameFromUrl(url)} --url ${shownUrl(url)}`
		: `${APP_NAME} mcp add docs --url https://…`;
	if (given !== undefined) {
		if (!NAME_PATTERN.test(given)) {
			throw new Error(
				`"${given}" cannot be an MCP server's name: use up to 64 letters, digits, - and _, starting with a letter or digit. For example: ${example}`,
			);
		}
		if (getCatalogEntry(given)) {
			throw new Error(
				`MCP server name "${given}" is reserved for a built-in integration. Connect that one with ${APP_NAME} mcp login ${given}, or give this server another name.`,
			);
		}
		return given;
	}
	const derived = mcpNameFromUrl(url ?? "");
	const catalog = getCatalogEntry(derived);
	if (catalog) {
		throw new Error(
			`${catalog.label} is built in to ${APP_NAME}: connect it with ${APP_NAME} mcp login ${derived}. To add this address as another server, name it: ${APP_NAME} mcp add my-${derived} --url ${shownUrl(url ?? "")}`,
		);
	}
	return derived;
}

function validateName(name: string): string {
	if (!NAME_PATTERN.test(name)) {
		throw new Error(
			"MCP server names must be 1-64 letters, numbers, underscores, or hyphens and start with a letter or number.",
		);
	}
	return name;
}

function validateEnvName(value: string, option: string): string {
	if (!ENV_NAME_PATTERN.test(value)) throw new Error(`${option} requires an environment variable name.`);
	return value;
}

function validateHttpUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`Invalid MCP URL: ${value}`);
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password) {
		throw new Error("MCP URL must be an http(s) URL without embedded credentials.");
	}
	return url.toString();
}

async function flushGlobalSettings(settingsManager: SettingsManager): Promise<void> {
	await settingsManager.flush();
	const error = settingsManager.drainErrors("global")[0];
	if (error) throw error.error;
}

function dropServerCredentials(name: string, authStorage: McpCredentialStore | undefined): void {
	// A catalog-named mcp:<name> credential belongs to the authored built-in
	// integration (removing a shadowing settings entry must not disconnect it);
	// the generic runtime never serves catalog names.
	if (getCatalogEntry(name)) return;
	try {
		authStorage?.removeVerified(`mcp:${name}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Could not remove stored credentials for "${name}": ${message}`);
	}
}

/**
 * The bearer token relayevals.com saved for this server (`RELAY_MCP_<NAME>_TOKEN` in the environment store) goes when
 * the server does, wherever it is removed from. A variable the person named themselves is theirs and stays.
 */
function dropSavedToken(name: string, config: McpServerConfig, agentDir: string): void {
	if (config.type !== "http" || config.bearerTokenEnvVar !== mcpTokenEnvName(name)) return;
	try {
		removeEnvironmentValue(agentDir, { scope: "global", name: config.bearerTokenEnvVar });
	} catch {
		// The server is removed; a token left in the store is listed by `relay env list` and can be removed there.
	}
}

function requireCount(args: readonly string[], count: number, usage: string): void {
	if (args.length !== count) throw new Error(`Usage: ${usage}`);
}
