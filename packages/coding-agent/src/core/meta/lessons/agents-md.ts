/**
 * THE LESSONS SECTION IN AGENTS.md AND CLAUDE.md (D-108).
 *
 * Accepted lessons are written to the repository's AGENTS.md (what Codex and Relay's own agent read) and kept in sync
 * in CLAUDE.md (what Claude Code reads), as one section Relay manages, between two marker lines:
 *
 *     <!-- relay:lessons:begin · ... -->
 *     ## Lessons from Relay
 *
 *     - Put numeric limits in config/limits.ts, not inline.
 *     <!-- relay:lessons:end -->
 *
 * Only what is between the markers is ever rewritten; every other line of either file is the person's and is left
 * byte for byte. With no section yet, it is added at the end; with no lessons left, the section is taken out (and a file
 * Relay made only for it is removed again). The heading says "Lessons", so Understand's reader (`lessonsIn`, E4) finds
 * the same list for the task's card.
 *
 * CLAUDE.md is left alone when it is AGENTS.md (a link to it) or brings it in (`@AGENTS.md`), since Claude Code then
 * reads the section already. A link is written through, never replaced.
 *
 * A person may edit the section by hand. Each sync first reads what the files' sections say now against what Relay last
 * wrote there (`handEdits`): a line added is taken as a lesson the person accepted, a line taken out as one they
 * dropped, and an edited line as both. So a hand edit in either file is kept and carried to the other.
 */

import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeWhole } from "./files.js";

export const AGENTS_FILE = "AGENTS.md";
export const CLAUDE_FILE = "CLAUDE.md";
export const INSTRUCTION_FILES = [AGENTS_FILE, CLAUDE_FILE] as const;
export type InstructionFile = (typeof INSTRUCTION_FILES)[number];

export const SECTION_BEGIN =
	"<!-- relay:lessons:begin · written by Relay from the lessons you accepted (relay lessons). Edit or remove a line and Relay keeps your change. -->";
export const SECTION_END = "<!-- relay:lessons:end -->";
export const SECTION_HEADING = "## Lessons from Relay";

const BEGIN_PATTERN = /^<!-- relay:lessons:begin\b.*-->\s*$/u;
const END_PATTERN = /^<!-- relay:lessons:end\b.*-->\s*$/u;
const IMPORTS_AGENTS = /^\s*@(?:\.\/)?AGENTS\.md\s*$/mu;

/** The section's lines, markers included, for these lessons. */
export function renderSection(lessons: readonly string[]): string[] {
	return [SECTION_BEGIN, SECTION_HEADING, "", ...lessons.map((lesson) => `- ${oneLine(lesson)}`), SECTION_END];
}

/** Where the section is in a file's lines, and the lessons it lists. Undefined when the file has none. */
export function findSection(text: string): { begin: number; end: number; lessons: string[] } | undefined {
	const lines = text.split("\n");
	const begin = lines.findIndex((line) => BEGIN_PATTERN.test(line));
	if (begin < 0) return undefined;
	const after = lines.slice(begin + 1).findIndex((line) => END_PATTERN.test(line));
	if (after < 0) return undefined;
	const end = begin + 1 + after;
	const lessons = lines
		.slice(begin + 1, end)
		.flatMap((line) => {
			const item = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/u.exec(line)?.[1]?.trim();
			return item ? [item] : [];
		})
		.filter(Boolean);
	return { begin, end, lessons };
}

/**
 * The file's text with its section listing `lessons`: in place of the one there, else added at the end after a blank
 * line. With no lessons, the section is taken out with the blank line Relay put before it. Nothing else changes.
 */
export function withSection(text: string, lessons: readonly string[]): string {
	const found = findSection(text);
	const lines = text.split("\n");
	if (found) {
		const before = lines.slice(0, found.begin);
		const after = lines.slice(found.end + 1);
		if (lessons.length > 0) return [...before, ...renderSection(lessons), ...after].join("\n");
		// Taken out: with the blank line Relay added before it, when the file goes on or ends there.
		if (before.length > 0 && before.at(-1) === "") before.pop();
		return [...before, ...after].join("\n");
	}
	if (lessons.length === 0) return text;
	if (text === "") return `${renderSection(lessons).join("\n")}\n`;
	const body = text.endsWith("\n") ? text : `${text}\n`;
	return `${body}\n${renderSection(lessons).join("\n")}\n`;
}

/** The files the section is written to, as each is reached on disk, and why CLAUDE.md is not one when it is not. */
export function instructionTargets(repoDir: string): { files: InstructionFile[]; claudeSkipped?: string } {
	const agents = join(repoDir, AGENTS_FILE);
	const claude = join(repoDir, CLAUDE_FILE);
	if (existsSync(claude) && existsSync(agents) && sameFile(agents, claude)) {
		return { files: [AGENTS_FILE], claudeSkipped: "CLAUDE.md is AGENTS.md" };
	}
	if (existsSync(claude) && IMPORTS_AGENTS.test(readText(claude))) {
		return { files: [AGENTS_FILE], claudeSkipped: "CLAUDE.md brings in AGENTS.md" };
	}
	return { files: [AGENTS_FILE, CLAUDE_FILE] };
}

/** What the files' sections say now against what Relay last wrote: lessons a person added there, and ones they took out. */
export function handEdits(
	repoDir: string,
	written: readonly string[],
): { added: Array<{ text: string; file: InstructionFile }>; removed: string[] } {
	const was = new Set(written.map(normalize));
	const added: Array<{ text: string; file: InstructionFile }> = [];
	const removed = new Set<string>();
	const seen = new Set<string>();
	for (const file of instructionTargets(repoDir).files) {
		const path = join(repoDir, file);
		if (!existsSync(path)) continue;
		const section = findSection(readText(path));
		// A file with no section was not edited by hand: the next sync writes it again.
		if (!section) continue;
		const now = new Set(section.lessons.map(normalize));
		for (const text of section.lessons) {
			const key = normalize(text);
			if (!was.has(key) && !seen.has(key)) {
				seen.add(key);
				added.push({ text, file });
			}
		}
		for (const text of written) if (!now.has(normalize(text))) removed.add(text);
	}
	return { added, removed: [...removed] };
}

/**
 * Writes the section listing `lessons` into AGENTS.md and, unless it reads AGENTS.md already, CLAUDE.md. A file that
 * is missing is made for it; `created` names the files Relay made, so one left with nothing but the section is removed
 * when the last lesson goes. Returns the files written and the ones Relay now made.
 */
export function writeInstructionFiles(
	repoDir: string,
	lessons: readonly string[],
	created: readonly string[] = [],
): { written: InstructionFile[]; created: InstructionFile[]; removed: InstructionFile[]; claudeSkipped?: string } {
	const targets = instructionTargets(repoDir);
	const written: InstructionFile[] = [];
	const made: InstructionFile[] = [];
	const removed: InstructionFile[] = [];
	for (const file of targets.files) {
		const path = join(repoDir, file);
		const exists = existsSync(path);
		if (!exists && lessons.length === 0) continue;
		const before = exists ? readText(path) : "";
		const after = withSection(before, lessons);
		if (exists && after === before) continue;
		if (exists && after.trim() === "" && created.includes(file)) {
			rmSync(path);
			removed.push(file);
			continue;
		}
		// A link (CLAUDE.md to a shared file, say) is written through, never replaced by a file of its own.
		writeWhole(exists ? realpathSync(path) : path, after);
		written.push(file);
		if (!exists) made.push(file);
	}
	return {
		written,
		created: made,
		removed,
		...(targets.claudeSkipped ? { claudeSkipped: targets.claudeSkipped } : {}),
	};
}

/** A lesson as a list item holds it: one line, no leading list mark. */
export function oneLine(text: string): string {
	return text
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/^(?:[-*+]|\d+[.)])\s+/u, "");
}

/** How two lessons are compared: their words, case and spacing aside, quotes and a final full stop aside. */
export function normalize(text: string): string {
	return oneLine(text)
		.toLowerCase()
		.replace(/^["'“”]+|["'“”]+$/gu, "")
		.replace(/[.!]+$/u, "")
		.trim();
}

function sameFile(left: string, right: string): boolean {
	try {
		return realpathSync(left) === realpathSync(right);
	} catch {
		return false;
	}
}

function readText(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}
