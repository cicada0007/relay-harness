/**
 * THE MEMORY (D-83): what a person is building and what they told Relay about themselves, written into the project's
 * instructions file, the one Relay already reads at the start of every session and when it plans (AGENTS.md, or
 * CLAUDE.md when that is the one the project has).
 *
 * Relay's part of the file is one block between two markers, so writing it again replaces only that block and nothing
 * the person wrote around it. In a project the first run started, the file is part of the first saved version; in a
 * repository that was already there, it is written and not committed, because the repository is the person's (D-09).
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AboutYouRecord, GOAL_WORDS } from "./about-you.js";

export const MEMORY_START = "<!-- relay:about-you -->";
export const MEMORY_END = "<!-- /relay:about-you -->";

/** The project's instructions file: the one it has, AGENTS.md first as Relay reads them, else a new AGENTS.md. */
export function instructionsFile(repoPath: string): { path: string; name: string; exists: boolean } {
	for (const name of ["AGENTS.md", "CLAUDE.md"]) {
		const path = join(repoPath, name);
		if (existsSync(path)) return { path, name, exists: true };
	}
	return { path: join(repoPath, "AGENTS.md"), name: "AGENTS.md", exists: false };
}

/** Relay's block: the person's answers, in their words, and where they came from. */
export function memoryBlock(record: AboutYouRecord, now: number): string {
	const lines = [MEMORY_START, "## What we're building", ""];
	if (record.name) lines.push(`- What it is: ${record.name.value}`);
	if (record.idea) lines.push(`- In the person's own words: ${oneLine(record.idea.words)}`);
	if (record.goal) {
		const goal = GOAL_WORDS[record.goal.value];
		lines.push(`- What they want to do: ${goal.name} (${goal.detail})`);
	}
	if (record.have) {
		lines.push(
			`- What they started from: ${
				record.have.value === "fresh"
					? "nothing yet, a fresh start"
					: record.have.value === "github"
						? `their repository on GitHub, ${record.have.github ?? ""}`
						: `their folder ${record.have.folder ?? ""}`
			}`,
		);
	}
	lines.push(
		"",
		`Written by Relay on ${new Date(now).toISOString().slice(0, 10)} from what the person said in the Relay window's first run. They can change it on its About you page.`,
		MEMORY_END,
	);
	return lines.join("\n");
}

/**
 * Writes the block into the project's instructions file: in place of Relay's earlier block, or after what is there, or
 * as a new file with the project's name as its heading. Returns the file and whether it was new.
 */
export async function writeMemory(
	repoPath: string,
	record: AboutYouRecord,
	now: number,
): Promise<{ path: string; name: string; created: boolean }> {
	const file = instructionsFile(repoPath);
	const block = memoryBlock(record, now);
	if (!file.exists) {
		const title = record.name?.value ?? "This project";
		await writeFile(file.path, `# ${title}\n\n${block}\n`);
		return { path: file.path, name: file.name, created: true };
	}
	const text = await readFile(file.path, "utf8");
	const start = text.indexOf(MEMORY_START);
	const end = text.indexOf(MEMORY_END);
	const next =
		start >= 0 && end > start
			? `${text.slice(0, start)}${block}${text.slice(end + MEMORY_END.length)}`
			: `${text.replace(/\s*$/u, "")}\n\n${block}\n`;
	await writeFile(file.path, next);
	return { path: file.path, name: file.name, created: false };
}

function oneLine(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}
