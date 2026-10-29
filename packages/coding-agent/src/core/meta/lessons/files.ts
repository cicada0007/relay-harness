/**
 * Where lessons for arms (D-108) keep their records: in the repository's own `.relay/` folder, beside the
 * `.relay/config.toml` first run writes, and never anywhere else.
 *
 * - `.relay/outcomes.jsonl`: what each agent's attempt at each task here came to (`outcomes.ts`).
 * - `.relay/lessons.json`: the lessons Relay proposed here, the ones the person accepted or dropped, and what they were
 *   proposed from (`store.ts`).
 *
 * Both stay on this machine: Relay keeps them out of git with `.relay/.gitignore`, which it writes when it is missing
 * and to which it only ever adds its own two names. `.relay/config.toml` is a team's to commit, so it is never listed.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const RELAY_DIR = ".relay";
export const REPO_OUTCOMES_FILE = "outcomes.jsonl";
export const LESSONS_FILE = "lessons.json";
const GITIGNORE = ".gitignore";
const IGNORED = [REPO_OUTCOMES_FILE, LESSONS_FILE] as const;

export function relayDir(repoDir: string): string {
	return join(repoDir, RELAY_DIR);
}

export function repoOutcomesPath(repoDir: string): string {
	return join(relayDir(repoDir), REPO_OUTCOMES_FILE);
}

export function lessonsPath(repoDir: string): string {
	return join(relayDir(repoDir), LESSONS_FILE);
}

/**
 * Makes `.relay/` and keeps Relay's own records in it out of git: `.relay/.gitignore` gains each of their names it does
 * not list yet. Whatever else the file says is left as it is.
 */
export function ensureRelayDir(repoDir: string): string {
	const dir = relayDir(repoDir);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, GITIGNORE);
	const text = existsSync(file) ? readFileSync(file, "utf8") : "";
	const listed = new Set(text.split("\n").map((line) => line.trim()));
	const missing = IGNORED.filter((name) => !listed.has(name) && !listed.has(`/${name}`));
	if (missing.length > 0) {
		const head =
			text === ""
				? "# Relay's records of this repository's tasks and lessons stay on this machine (relay lessons).\n"
				: text.endsWith("\n")
					? text
					: `${text}\n`;
		writeFileSync(file, `${head}${missing.join("\n")}\n`);
	}
	return dir;
}

/** Writes a file whole, through a temporary file beside it, so a reader never sees half of it. */
export function writeWhole(file: string, text: string): void {
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, text);
	renameSync(temp, file);
}
