// Dependency-free and Node-20-safe, like cli/node-version-check.ts: it runs on the Node versions Relay refuses to start
// on, so it may use nothing but node: modules.

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The note left in the agent dir; the next run on a supported Node counts it and removes it (D-72). */
export const NODE_TOO_OLD_MARKER = "node-too-old.json";

function flag(value: string | undefined): boolean | undefined {
	const normalized = value?.trim().toLowerCase();
	if (normalized === undefined) return undefined;
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return undefined;
}

/**
 * Relay refused to start on this Node: leaves a note so the next run that can count says NODE_TOO_OLD. Nothing when an
 * off switch in the environment says so (the settings file is read by that next run), and never a sound or an error.
 */
export function noteNodeTooOld(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): void {
	try {
		if (flag(env.RELAY_OFFLINE ?? env.PI_OFFLINE) === true || flag(env.DO_NOT_TRACK) === true) return;
		if (flag(env.RELAY_TELEMETRY) === false) return;
		const countsUrl = env.RELAY_COUNTS_URL;
		if (countsUrl !== undefined ? countsUrl.trim() === "" : env.VITEST !== undefined) return;
		const configured = env.RELAY_CODING_AGENT_DIR;
		const agentDir = configured
			? configured === "~"
				? homedir()
				: configured.startsWith("~/")
					? homedir() + configured.slice(1)
					: configured
			: join(homedir(), ".relay", "agent");
		mkdirSync(agentDir, { recursive: true });
		const path = join(agentDir, NODE_TOO_OLD_MARKER);
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify({ at: now }), { mode: 0o600 });
		renameSync(temporary, path);
	} catch {
		// A count is worth less than the two lines this run has to say.
	}
}
