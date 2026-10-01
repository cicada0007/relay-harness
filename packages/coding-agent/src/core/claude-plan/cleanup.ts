/**
 * When a Relay session is deleted, the Claude Code transcripts it used go too (the SDK's deleteSession removes
 * `<sdkSessionId>.jsonl` and its subagent folder from the workspace's project dir). Best effort: a route that is off,
 * a runtime that is not installed or a transcript already gone is not an error, and nothing is installed for it.
 */
import type { ClaudeAgentSdkModule } from "./port.js";
import { getInstalledClaudeAgentSdkRuntime, isClaudePlanEnabled, loadClaudeAgentSdk } from "./runtime.js";
import { claudePlanStreamWorkspaceDir } from "./stream.js";

export interface DeleteClaudePlanTranscriptsOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** The SDK's deleteSession; defaults to the installed runtime's (undefined when it is not installed). */
	loadDeleteSession?: () => Promise<ClaudeAgentSdkModule["deleteSession"] | undefined>;
}

async function installedDeleteSession(
	options: DeleteClaudePlanTranscriptsOptions,
): Promise<ClaudeAgentSdkModule["deleteSession"] | undefined> {
	const env = options.env ?? process.env;
	if (!isClaudePlanEnabled(env)) return undefined;
	const runtime = await getInstalledClaudeAgentSdkRuntime({ agentDir: options.agentDir, env });
	if (!runtime) return undefined;
	return (await loadClaudeAgentSdk(runtime, { env })).deleteSession;
}

/** Deletes each transcript; returns the ids that were deleted. Never throws. */
export async function deleteClaudePlanTranscripts(
	sdkSessionIds: readonly string[],
	options: DeleteClaudePlanTranscriptsOptions = {},
): Promise<string[]> {
	if (sdkSessionIds.length === 0) return [];
	let deleteSession: ClaudeAgentSdkModule["deleteSession"] | undefined;
	try {
		deleteSession = await (options.loadDeleteSession ?? (() => installedDeleteSession(options)))();
	} catch {
		return [];
	}
	if (!deleteSession) return [];
	const dir = claudePlanStreamWorkspaceDir(options.agentDir);
	const deleted: string[] = [];
	for (const id of sdkSessionIds) {
		try {
			await deleteSession(id, { dir });
			deleted.push(id);
		} catch {
			// Already gone, or never written.
		}
	}
	return deleted;
}
