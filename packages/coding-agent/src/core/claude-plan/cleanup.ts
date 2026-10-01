/**
 * When a Relay session is deleted, the Claude Code transcripts it used go too. The SDK's deleteSession removes
 * `<sdkSessionId>.jsonl` and the `<sdkSessionId>/` folder beside it (subagent transcripts, and `tool-results/`, where
 * Claude Code saves tool-result images) from the workspace's project dir, but only when the transcript is there and not
 * empty (checked against SDK 0.3.286). Whatever is left of either in any project dir under `<CLAUDE_CONFIG_DIR>/projects` is then
 * removed directly, so an image never outlives its session: with the route off, the runtime not installed, or the
 * transcript already gone. Best effort: nothing here is an error, and nothing is installed for it.
 */

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { claudePlanWorkspaceDir } from "./auth.js";
import type { ClaudeAgentSdkModule } from "./port.js";
import { getInstalledClaudeAgentSdkRuntime, isClaudePlanEnabled, loadClaudeAgentSdk } from "./runtime.js";
import { claudeConfigDir } from "./transcripts.js";

export interface DeleteClaudePlanTranscriptsOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** The SDK's deleteSession; defaults to the installed runtime's (undefined when it is not installed). */
	loadDeleteSession?: () => Promise<ClaudeAgentSdkModule["deleteSession"] | undefined>;
	/** Claude Code's config dir; defaults to CLAUDE_CONFIG_DIR, else ~/.claude (as the child, and the SDK, use). */
	configDir?: string;
}

/** Removes `<id>.jsonl` and the `<id>/` folder from every project dir under `configDir`; whether anything was there. */
function removeLeftovers(configDir: string, sdkSessionId: string): boolean {
	const projects = join(configDir, "projects");
	let dirs: string[];
	try {
		dirs = readdirSync(projects);
	} catch {
		return false;
	}
	let removed = false;
	for (const dir of dirs) {
		for (const path of [join(projects, dir, `${sdkSessionId}.jsonl`), join(projects, dir, sdkSessionId)]) {
			if (!existsSync(path)) continue;
			try {
				rmSync(path, { recursive: true, force: true });
				removed = true;
			} catch {
				// Best effort.
			}
		}
	}
	return removed;
}

/** A Claude Code session id: the SDK's deleteSession accepts nothing else, and the leftover removal joins it into paths. */
const SDK_SESSION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

async function installedDeleteSession(
	options: DeleteClaudePlanTranscriptsOptions,
): Promise<ClaudeAgentSdkModule["deleteSession"] | undefined> {
	const env = options.env ?? process.env;
	if (!isClaudePlanEnabled(env)) return undefined;
	const runtime = await getInstalledClaudeAgentSdkRuntime({ agentDir: options.agentDir, env });
	if (!runtime) return undefined;
	return (await loadClaudeAgentSdk(runtime, { env })).deleteSession;
}

/**
 * Deletes each transcript and its folder (subagents, tool-result images); returns the ids something was deleted for.
 * Never throws.
 */
export async function deleteClaudePlanTranscripts(
	sdkSessionIds: readonly string[],
	options: DeleteClaudePlanTranscriptsOptions = {},
): Promise<string[]> {
	const ids = sdkSessionIds.filter((id) => SDK_SESSION_ID.test(id));
	if (ids.length === 0) return [];
	let deleteSession: ClaudeAgentSdkModule["deleteSession"] | undefined;
	try {
		deleteSession = await (options.loadDeleteSession ?? (() => installedDeleteSession(options)))();
	} catch {
		deleteSession = undefined;
	}
	const dir = claudePlanWorkspaceDir(options.agentDir);
	const configDir = options.configDir ?? claudeConfigDir(options.env ?? process.env);
	const deleted: string[] = [];
	for (const id of ids) {
		let done = false;
		if (deleteSession) {
			try {
				await deleteSession(id, { dir });
				done = true;
			} catch {
				// Already gone, never written, or an empty transcript the SDK skips: its folder may still be there.
			}
		}
		if (removeLeftovers(configDir, id)) done = true;
		if (done) deleted.push(id);
	}
	return deleted;
}
