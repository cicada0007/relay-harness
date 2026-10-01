/**
 * Where Claude Code keeps the transcripts the live path persists: `<config>/projects/<cwd slug>/<sdkSessionId>.jsonl`,
 * with <config> = CLAUDE_CONFIG_DIR, else ~/.claude (docs/claude-plan-spike.md, "Resume" and "Files written"). Relay
 * reads them only to check that a transcript, and the entry it would resume at, still exist before resuming.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The config dir the child uses, from its environment. */
export function claudeConfigDir(env: Record<string, string | undefined>): string {
	return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

/** The transcript file of `sdkSessionId`, or undefined. */
export function findClaudeTranscript(configDir: string, sdkSessionId: string): string | undefined {
	const projects = join(configDir, "projects");
	let dirs: string[];
	try {
		dirs = readdirSync(projects);
	} catch {
		return undefined;
	}
	for (const dir of dirs) {
		const file = join(projects, dir, `${sdkSessionId}.jsonl`);
		if (existsSync(file)) return file;
	}
	return undefined;
}

/** Whether the transcript exists and holds the entry `uuid`. */
export function claudeTranscriptHasEntry(configDir: string, sdkSessionId: string, uuid: string): boolean {
	const file = findClaudeTranscript(configDir, sdkSessionId);
	if (!file) return false;
	try {
		return readFileSync(file, "utf8").includes(`"uuid":"${uuid}"`);
	} catch {
		return false;
	}
}
