/**
 * Warnings about a skill, prompt or theme file (a skill with no description, a name that breaks the rules) are said
 * once: a start shows only those it has not shown before for the file as it is now. Editing the file shows its warnings
 * again on the next start, and /reload always shows every one. Errors are never held back.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.js";

/** Under the agent folder: the warnings already shown, by file, file version and message. */
export const SHOWN_RESOURCE_WARNINGS_FILE = "shown-resource-warnings.json";

interface WarningLike {
	type: string;
	message: string;
	path?: string;
}

function fileVersion(path: string | undefined): string {
	if (!path) return "";
	try {
		const info = statSync(path);
		return `${info.size}:${info.mtimeMs}`;
	} catch {
		return "";
	}
}

function keyOf(diagnostic: WarningLike): string {
	return [diagnostic.path ?? "", fileVersion(diagnostic.path), diagnostic.message].join("\0");
}

function readShown(file: string): Set<string> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		const keys = (parsed as { shown?: unknown }).shown;
		return new Set(Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : []);
	} catch {
		return new Set();
	}
}

/**
 * The diagnostics to show now: every error, and each warning not shown before for its file as it is now. Records the
 * warnings current now (only those, so a warning fixed and brought back is shown again). Never throws; when the record
 * cannot be read or written every warning is shown.
 */
export function takeUnshownResourceWarnings<T extends WarningLike>(
	diagnostics: readonly T[],
	agentDir: string = getAgentDir(),
): T[] {
	const file = join(agentDir, SHOWN_RESOURCE_WARNINGS_FILE);
	const shown = readShown(file);
	const warnings = diagnostics.filter((diagnostic) => diagnostic.type === "warning");
	const keys = warnings.map(keyOf);
	try {
		mkdirSync(agentDir, { recursive: true });
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify({ shown: [...new Set(keys)] })}\n`, { mode: 0o600 });
		renameSync(temp, file);
	} catch {
		return [...diagnostics];
	}
	return diagnostics.filter((diagnostic) => diagnostic.type !== "warning" || !shown.has(keyOf(diagnostic)));
}
