/**
 * Hints said once per machine (TUI craft spec, 25 Nov 2026): "You can close the terminal while your agent keeps
 * running" and "Ctrl+T shows the thinking" were said on every run. Each is now recorded in the agent folder the first
 * time it is shown, and never shown again on this machine. Never throws: when the record cannot be read the hint counts
 * as not shown, and when it cannot be written it is shown and simply not remembered.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.js";

/** Under the agent folder: the ids of the hints this machine has shown. */
export const SHOWN_ONCE_FILE = "shown-hints.json";

function read(file: string): Set<string> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		const ids = (parsed as { shown?: unknown }).shown;
		return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}

/** Whether this machine has shown the hint `id` before. */
export function shownBefore(id: string, agentDir: string = getAgentDir()): boolean {
	return read(join(agentDir, SHOWN_ONCE_FILE)).has(id);
}

/** Records that the hint `id` has been shown on this machine. */
export function markShown(id: string, agentDir: string = getAgentDir()): void {
	const file = join(agentDir, SHOWN_ONCE_FILE);
	const shown = read(file);
	if (shown.has(id)) return;
	shown.add(id);
	try {
		mkdirSync(agentDir, { recursive: true });
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify({ shown: [...shown].sort() })}\n`, { mode: 0o600 });
		renameSync(temp, file);
	} catch {
		// Not remembered: the hint may be said again on a later start.
	}
}

/** Shows a hint the first time only: true (and remembered) when it has not been shown on this machine before. */
export function takeOnce(id: string, agentDir: string = getAgentDir()): boolean {
	if (shownBefore(id, agentDir)) return false;
	markShown(id, agentDir);
	return true;
}
