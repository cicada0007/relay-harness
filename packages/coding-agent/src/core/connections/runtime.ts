/**
 * What the sync agent keeps for connections across syncs: the sign-ins it has open, the MCP OAuth providers a sign-in
 * or a token refresh needs registered in this process, and the background re-checks of MCP servers.
 *
 * ── THE RE-CHECKS ──
 *
 * Before each sync, every http server whose kept check is missing, is of a credential or address that changed since, or
 * is older than 15 minutes is checked again, one at a time, in the background: a sync never waits on a server that is
 * slow to answer. When a check changes what the dashboard would show, a sync is woken so it shows within seconds.
 */

import { BUILTIN_MCP_CATALOG, getCatalogEntry } from "@relay/ai/mcp";
import type { AuthStorage } from "../auth-storage.js";
import { McpManager } from "../mcp/mcp-manager.js";
import type { ModelRegistry } from "../model-registry.js";
import type { SettingsManager } from "../settings-manager.js";
import { checkMcpServer, type McpTarget, mcpCheckDue, mcpTargetOf, readMcpChecks } from "./mcp-probe.js";
import { type BackgroundSignInDeps, BackgroundSignIns } from "./signins.js";

export interface ConnectionsRuntimeDeps {
	agentDir: string;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settingsManager: SettingsManager;
	fetch?: typeof globalThis.fetch;
	env?: NodeJS.ProcessEnv;
	/** For tests: how a sign-in opens its page, and whether a browser is there. */
	signIn?: Omit<BackgroundSignInDeps, "authStorage">;
}

export class ConnectionsRuntime {
	readonly signIns: BackgroundSignIns;
	private readonly mcp: McpManager;
	private checking: Promise<void> | undefined;

	constructor(private readonly deps: ConnectionsRuntimeDeps) {
		this.signIns = new BackgroundSignIns({ authStorage: deps.authStorage, ...(deps.signIn ?? {}) });
		this.mcp = new McpManager({
			authStorage: deps.authStorage,
			getUserServers: () => deps.settingsManager.getGlobalMcpServers(),
		});
		// A registry refresh drops every OAuth provider but the built-ins; a user server's token could then not be renewed.
		deps.modelRegistry.setOnOAuthProvidersReset(() => this.mcp.registerUserProviders());
	}

	/** Re-reads the MCP servers from settings and registers their sign-ins; called at the start of each sync. */
	refresh(): void {
		this.mcp.refresh();
	}

	/** The http servers a check can be made of now: user servers that are on, and signed-in built-ins. */
	private targets(): McpTarget[] {
		const servers = this.deps.settingsManager.getGlobalMcpServers() ?? {};
		const targets: McpTarget[] = [];
		for (const entry of BUILTIN_MCP_CATALOG) {
			if (servers[entry.server] || !this.deps.authStorage.get(`mcp:${entry.server}`)) continue;
			const target = mcpTargetOf(entry.server, undefined);
			if (target) targets.push(target);
		}
		for (const [name, config] of Object.entries(servers)) {
			if (config.type !== "http" || config.enabled === false || getCatalogEntry(name)) continue;
			const target = mcpTargetOf(name, config);
			if (target) targets.push(target);
		}
		return targets;
	}

	/**
	 * Starts the checks that are due, in the background, unless a round is still running. `onChange` is called once
	 * when any check's status or tool count differs from what was kept before it.
	 */
	checkDueServers(onChange: () => void): Promise<void> {
		if (this.checking) return this.checking;
		const round = (async () => {
			const checkDeps = {
				agentDir: this.deps.agentDir,
				authStorage: this.deps.authStorage,
				...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
				...(this.deps.env ? { env: this.deps.env } : {}),
			};
			let changed = false;
			for (const target of this.targets()) {
				if (this.signIns.isRunning(`mcp:${target.name}`)) continue;
				const kept = readMcpChecks(this.deps.agentDir)[target.name];
				const { due, fingerprint } = await mcpCheckDue(target, kept, checkDeps);
				if (!due) continue;
				const check = await checkMcpServer(target, checkDeps);
				if (
					!kept ||
					kept.fingerprint !== fingerprint ||
					kept.status !== check.status ||
					kept.tools !== check.tools
				) {
					changed = true;
				}
			}
			if (changed) onChange();
		})()
			.catch(() => undefined)
			.finally(() => {
				this.checking = undefined;
			});
		this.checking = round;
		return round;
	}

	/** Lets the sign-ins go; the sync agent is stopping. */
	dispose(): void {
		this.signIns.cancelAll();
	}
}
