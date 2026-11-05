/**
 * WHEN A TASK STARTS ON ITS OWN (founder, 6 Nov 2026: "If the customers click Enter and are asked every single time, it
 * is pretty frustrating"). The task card still reads the request and shows its requirements; whether it then waits for
 * a yes is `[tasks] ask_to_start` in the repository's `.relay/config.toml`, which /settings changes:
 *
 * - `never` (the default): every task starts as soon as its requirements are written. They stay on the card above it.
 * - `hard`: hard tasks wait for a yes; easy and medium ones start on their own.
 * - `every`: every task waits for a yes, as before 6 Nov 2026.
 *
 * Asking is never skipped where an answer is needed: a request with nothing Relay could test still gets its one
 * question, a folder that is not ready still says what to fix, and a task said in /chat still asks whether it is a task.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskDifficulty } from "../../../core/meta/types.js";
import { findGitPaths } from "../../../utils/git.js";
import { RELAY_CONFIG_FILE } from "../onboarding-prefs.js";

export type AskToStart = "never" | "hard" | "every";

/** The values /settings cycles through, the default first. */
export const ASK_TO_START_CHOICES: readonly AskToStart[] = ["never", "hard", "every"];

export const ASK_TO_START_DEFAULT: AskToStart = "never";

/** A written value as one of the three; anything else is the default. */
export function askToStartOf(value: string | undefined): AskToStart {
	const word = value?.trim().toLowerCase();
	return word === "hard" || word === "every" || word === "never" ? word : ASK_TO_START_DEFAULT;
}

/** The repository's setting at `cwd`, read each time a card asks (so a change in /settings counts from the next task). */
export function readAskToStart(cwd: string): AskToStart {
	try {
		const repo = findGitPaths(cwd)?.repoDir;
		if (!repo) return ASK_TO_START_DEFAULT;
		const path = join(repo, RELAY_CONFIG_FILE);
		if (!existsSync(path)) return ASK_TO_START_DEFAULT;
		return askToStartOf(tomlValue(readFileSync(path, "utf8"), "tasks", "ask_to_start"));
	} catch {
		return ASK_TO_START_DEFAULT;
	}
}

/** True when a task this hard starts without the question. */
export function startsOnItsOwn(setting: AskToStart, difficulty: TaskDifficulty): boolean {
	if (setting === "every") return false;
	if (setting === "hard") return difficulty !== "hard";
	return true;
}

/** `section.key`'s value in a config.toml, its quotes taken off; undefined when it has none. */
function tomlValue(text: string, section: string, key: string): string | undefined {
	let current = "";
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const header = /^\[([^\]]+)\]$/u.exec(line);
		if (header) {
			current = header[1]!.trim();
			continue;
		}
		const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/u.exec(line);
		if (current === section && pair?.[1] === key) return pair[2]!.replace(/^["']|["']$/gu, "");
	}
	return undefined;
}
