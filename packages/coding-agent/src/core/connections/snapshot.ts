/**
 * The `connections` block of what `relay remote` sends (Connections §2): which AI providers, MCP servers and
 * environment variables this machine has, and whether each is working. Statuses and names only.
 *
 * ── WHAT IT SENDS, AND WHAT IT NEVER DOES ──
 *
 * - A provider's id and name, whether it is connected and how (a subscription sign-in, a saved key, an environment
 *   variable), the NAME of the variable it reads when that is how, whether a key can be saved for it from the site and
 *   whether its sign-in can be opened on this machine, and its latest real check (ok or not, when, and the provider's
 *   words, redacted).
 * - An MCP server's name, transport, ORIGIN (scheme, host and port: never a path or a query, where tokens hide), how it
 *   signs in, its status from a real check, its number of tools, and when it was checked.
 * - An environment variable's name, scope and when it was set.
 * - The public half of the connections key, signed (only while control is on: only control lets the site send secrets).
 *
 * Never: a key, a token, a value, a URL path or query, a file path, a command or its arguments.
 *
 * relayevals.com's schema is closed, so the block is an extension (`CONNECTIONS_EXTENSION`): a site that does not take
 * it yet gets the rest of the snapshot, and is offered it again an hour later.
 */

import { createHash } from "node:crypto";
import { findEnvKeys } from "@relay/ai";
import { BUILTIN_MCP_CATALOG, getCatalogEntry } from "@relay/ai/mcp";
import { listKeyProviders, listProviders, type SetupServices } from "../../panel/setup.js";
import type { SnapshotExtension } from "../fleet/extensions.js";
import { redactedText } from "../fleet/snapshot.js";
import { readProviderChecks } from "../provider-check.js";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "../provider-display-names.js";
import type { McpServerConfig } from "../settings-manager.js";
import { ENV_NAME, listEnvironment, MAX_ENV_NAME, REPO_SCOPE } from "./environment.js";
import { type McpCheck, mcpCheckDue, mcpTargetOf, readMcpChecks } from "./mcp-probe.js";
import { KEY_CHECK_APIS } from "./provider-key-check.js";
import { type ConnectionsKeyClaim, connectionsKeyClaim } from "./seal.js";
import { canSignInFromHere } from "./signins.js";
import { readConnectionsState, writeConnectionsState } from "./state.js";

export const CONNECTION_LIMITS = { providers: 30, mcp: 50, env: 200, message: 200 } as const;

/** An MCP server's name as the site takes it; a server named otherwise is managed in the terminal only. */
export const MCP_NAME = /^[a-z0-9][a-z0-9_-]*$/u;
export const MAX_MCP_NAME = 32;

export interface FleetConnectionProvider {
	id: string;
	name: string;
	connected: boolean;
	via: "subscription" | "key" | "environment" | "other" | null;
	envVar?: string;
	canSetKey: boolean;
	canSignIn: boolean;
	checked?: { ok: boolean; at: string; message?: string };
}

export interface FleetConnectionMcp {
	name: string;
	transport: "http" | "stdio";
	origin?: string;
	auth: "oauth" | "bearer" | "none";
	status: "connected" | "needs_signin" | "failed" | "unchecked";
	tools?: number;
	checked?: { at: string; message?: string };
	builtin?: "linear" | "notion";
	editable: boolean;
}

export interface FleetConnectionEnv {
	name: string;
	scope: "global" | string;
	updatedAt: string;
}

export interface FleetConnections {
	key: ConnectionsKeyClaim | null;
	providers: FleetConnectionProvider[];
	mcp: FleetConnectionMcp[];
	env: FleetConnectionEnv[];
	changedAt: string;
}

export interface ConnectionsInput {
	agentDir: string;
	services: Pick<SetupServices, "authStorage" | "modelRegistry" | "settingsManager">;
	controlEnabled: boolean;
	env?: NodeJS.ProcessEnv;
	now?: number;
}

export const CONNECTIONS_EXTENSION: SnapshotExtension = {
	name: "connections",
	fields: ["connections"],
	strip(snapshot): void {
		delete snapshot.connections;
	},
};

/** Whether a key for `provider` can be saved from relayevals.com on this machine. */
export function canSetKeyFor(services: Pick<SetupServices, "modelRegistry">, provider: string): boolean {
	const api = KEY_CHECK_APIS[provider];
	return (
		api !== undefined &&
		services.modelRegistry.getAll().some((model) => model.provider === provider && model.api === api)
	);
}

function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	let cut = text.slice(0, max - 1);
	if (/[\ud800-\udbff]$/u.test(cut)) cut = cut.slice(0, -1);
	return `${cut}…`;
}

export function providerName(services: Pick<SetupServices, "authStorage" | "modelRegistry">, id: string): string {
	return (
		listProviders(services).find((provider) => provider.id === id)?.name ?? BUILT_IN_PROVIDER_DISPLAY_NAMES[id] ?? id
	);
}

/** The providers: every one the panel lists, and every one a key can be saved for, connected or not. */
export function readConnectionProviders(input: ConnectionsInput): FleetConnectionProvider[] {
	const { services, agentDir } = input;
	const env = input.env ?? process.env;
	const listed = listProviders(services);
	for (const keyProvider of listKeyProviders(services)) {
		if (listed.some((provider) => provider.id === keyProvider.id)) continue;
		listed.push({ id: keyProvider.id, name: keyProvider.name, connected: keyProvider.connected, recommended: false });
	}
	const checks = readProviderChecks(agentDir);
	return listed.slice(0, CONNECTION_LIMITS.providers).map((provider): FleetConnectionProvider => {
		const via = provider.connected ? (provider.via ?? "other") : null;
		const envVar = via === "environment" ? findEnvKeys(provider.id)?.[0] : undefined;
		const check = provider.connected ? checks[provider.id] : undefined;
		const message =
			check?.outcome === "failed" && check.error
				? redactedText(check.error, CONNECTION_LIMITS.message)
				: check?.outcome === "timeout"
					? `No answer in ${Math.max(1, Math.round(check.latencyMs / 1000))} s.`
					: "";
		return {
			id: clip(provider.id, 64),
			name: clip(redactedText(provider.name, 80) || provider.id, 80),
			connected: provider.connected,
			via,
			...(envVar && ENV_NAME.test(envVar) && envVar.length <= MAX_ENV_NAME ? { envVar } : {}),
			canSetKey: canSetKeyFor(services, provider.id),
			canSignIn: canSignInFromHere(provider.id, env),
			...(check
				? { checked: { ok: check.outcome === "ok", at: check.checkedAt, ...(message ? { message } : {}) } }
				: {}),
		};
	});
}

function originOf(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.origin;
	} catch {
		return undefined;
	}
}

/** What a server's row says, from its kept check when the check is of what is configured now, else unchecked. */
function statusOf(
	kept: McpCheck | undefined,
	due: { fingerprint: string } | undefined,
): Pick<FleetConnectionMcp, "status" | "tools" | "checked"> {
	if (!kept || !due || kept.fingerprint !== due.fingerprint) return { status: "unchecked" };
	const message = kept.message ? redactedText(kept.message, CONNECTION_LIMITS.message) : "";
	return {
		status: kept.status,
		...(kept.status === "connected" && kept.tools !== undefined ? { tools: kept.tools } : {}),
		checked: { at: kept.at, ...(message ? { message } : {}) },
	};
}

/** The MCP servers this machine has: its user servers, and Linear and Notion once added or signed in. */
export async function readConnectionMcp(input: ConnectionsInput): Promise<FleetConnectionMcp[]> {
	const { agentDir, services } = input;
	const servers: Record<string, McpServerConfig> = services.settingsManager.getGlobalMcpServers() ?? {};
	const checks = readMcpChecks(agentDir);
	const state = readConnectionsState(agentDir);
	const rows: FleetConnectionMcp[] = [];
	const deps = { agentDir, authStorage: services.authStorage, ...(input.env ? { env: input.env } : {}) };
	for (const entry of BUILTIN_MCP_CATALOG) {
		if (servers[entry.server]) continue;
		const signedIn = services.authStorage.get(`mcp:${entry.server}`) !== undefined;
		if (!signedIn && !state.builtins[entry.server]) continue;
		const target = mcpTargetOf(entry.server, undefined);
		if (!target) continue;
		const due = await mcpCheckDue(target, checks[entry.server], deps);
		const status = signedIn ? statusOf(checks[entry.server], due) : { status: "needs_signin" as const };
		rows.push({
			name: entry.server,
			transport: "http",
			...(originOf(entry.url) ? { origin: originOf(entry.url) } : {}),
			auth: "oauth",
			...status,
			builtin: entry.server as "linear" | "notion",
			editable: true,
		});
	}
	for (const [name, config] of Object.entries(servers).sort(([left], [right]) => left.localeCompare(right))) {
		if (name.length > MAX_MCP_NAME || !MCP_NAME.test(name)) continue;
		if (config.type === "stdio") {
			rows.push({ name, transport: "stdio", auth: "none", status: "unchecked", editable: false });
			continue;
		}
		const target = mcpTargetOf(name, config);
		if (!target) continue;
		const origin = originOf(config.url);
		const disabled = config.enabled === false;
		const due = disabled ? undefined : await mcpCheckDue(target, checks[name], deps);
		const builtin = getCatalogEntry(name) ? (name as "linear" | "notion") : undefined;
		rows.push({
			name,
			transport: "http",
			...(origin ? { origin } : {}),
			auth: target.auth,
			...(disabled ? { status: "unchecked" as const } : statusOf(checks[name], due)),
			...(builtin ? { builtin } : {}),
			editable: true,
		});
	}
	return rows.slice(0, CONNECTION_LIMITS.mcp);
}

export function readConnectionEnv(agentDir: string): FleetConnectionEnv[] {
	return listEnvironment(agentDir)
		.filter(
			(entry) =>
				entry.name.length <= MAX_ENV_NAME &&
				ENV_NAME.test(entry.name) &&
				(entry.scope === "global" || (entry.scope.length <= 120 && REPO_SCOPE.test(entry.scope))),
		)
		.slice(0, CONNECTION_LIMITS.env)
		.map((entry) => ({ name: entry.name, scope: entry.scope, updatedAt: entry.updatedAt }));
}

/**
 * The block. `changedAt` moves only when what it says changes (statuses, names, scopes), not when a check merely runs
 * again with the same answer.
 */
export async function readFleetConnections(input: ConnectionsInput): Promise<FleetConnections> {
	const now = input.now ?? Date.now();
	const providers = readConnectionProviders(input);
	const mcp = await readConnectionMcp(input);
	const env = readConnectionEnv(input.agentDir);
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify([
				providers.map((provider) => [provider.id, provider.connected, provider.via, provider.checked?.ok ?? null]),
				mcp.map((server) => [
					server.name,
					server.transport,
					server.origin ?? "",
					server.auth,
					server.status,
					server.tools ?? null,
				]),
				env,
			]),
		)
		.digest("hex");
	const state = readConnectionsState(input.agentDir);
	let changedAt = state.changedAt;
	if (state.fingerprint !== fingerprint || !changedAt) {
		changedAt = new Date(now).toISOString();
		writeConnectionsState(input.agentDir, { ...state, fingerprint, changedAt });
	}
	let key: ConnectionsKeyClaim | null = null;
	if (input.controlEnabled) {
		try {
			key = connectionsKeyClaim(input.agentDir) ?? null;
		} catch {
			key = null;
		}
	}
	return { key, providers, mcp, env, changedAt };
}
