/**
 * What Relay remembers about this machine's terminal between runs: whether
 * fullscreen keeps failing to start, and whether the tmux hint has been
 * shown. One small JSON file in the agent directory, next to the
 * capability cache. A file that cannot be read is an empty one.
 */

import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../config.js";

export interface TerminalState {
	/** Fullscreen starts in a row that never confirmed. Two of them turn fullscreen off. */
	fullscreenFailedStarts?: number;
	/** A fullscreen start that has not confirmed yet. Still set at the next start means the last one died. */
	fullscreenStartPending?: boolean;
	/** The tmux setup hint is printed once, ever. */
	tmuxHintShown?: boolean;
	/** H13: the newest version the one-line update hint has named, so each version's hint shows once. */
	updateHintVersion?: string;
}

export function terminalStatePath(agentDir = getAgentDir()): string {
	return join(agentDir, "terminal-state.json");
}

/** Where the startup probe caches each terminal's answers. */
export function terminalCapabilitiesPath(agentDir = getAgentDir()): string {
	return join(agentDir, "terminal-capabilities.json");
}

export function readTerminalState(path = terminalStatePath()): TerminalState {
	try {
		const parsed = JSON.parse(fs.readFileSync(path, "utf8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as TerminalState) : {};
	} catch {
		return {};
	}
}

export function updateTerminalState(patch: TerminalState, path = terminalStatePath()): TerminalState {
	const next = { ...readTerminalState(path), ...patch };
	try {
		fs.mkdirSync(dirname(path), { recursive: true });
		fs.writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
	} catch {
		// Not remembering only means a hint may show again or a failed start is not counted.
	}
	return next;
}
