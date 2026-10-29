/**
 * LESSONS GIVEN TO EVERY ARM (D-108).
 *
 * Claude Code reads CLAUDE.md and Codex and Relay's own agent read AGENTS.md, but an arm works in a fresh copy of the
 * repository at the task's base commit, where a lesson the person accepted after that commit, or never committed, is
 * not there. So the active lessons go into every arm's prompt as well (`armPrompt` for Claude Code, Codex and declared
 * harnesses, the brief for a Relay arm): read once per task from `.relay/lessons.json`, the same list the files hold.
 * Relay's own chat reads AGENTS.md in the repository itself, so it sees them there.
 */

import { activeLessonTexts } from "./store.js";
import { metaLessonsEnabled } from "./switch.js";

/** The lessons every arm of a task here is given, or none while lessons are off. Never throws. */
export function lessonsForArms(repoDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
	if (!metaLessonsEnabled(env)) return [];
	try {
		return activeLessonTexts(repoDir);
	} catch {
		return [];
	}
}

/** The prompt's words for them, or undefined for none. */
export function lessonsWords(lessons: readonly string[] | undefined): string | undefined {
	if (!lessons || lessons.length === 0) return undefined;
	return [
		"Lessons for this repository, which its owner accepted from earlier tasks here. Keep to them:",
		...lessons.map((lesson) => `- ${lesson}`),
	].join("\n");
}
