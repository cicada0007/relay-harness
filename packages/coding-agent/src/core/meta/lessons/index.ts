/**
 * LESSONS FOR ARMS (D-109), as the rest of Relay reads them. The chat's recap and learned card (C-h, C12, P3) read a
 * task's outcomes and the lessons proposed from it with `taskLearned`, offer "Keep this lesson? 1. Yes 2. Yes, but let
 * me reword it 3. No" and answer with `acceptLesson` (with `text` for 2) or `dropLesson`; `relay lessons` (T16) lists
 * and changes the same records.
 */

import { type RepoOutcome, readRepoOutcomes } from "./outcomes.js";
import { listLessons, type RepoLesson, readLessonsFile } from "./store.js";

export { AGENTS_FILE, CLAUDE_FILE, findSection, SECTION_BEGIN, SECTION_END, SECTION_HEADING } from "./agents-md.js";
export { lessonsForArms, lessonsWords } from "./arms.js";
export { lessonsPath, repoOutcomesPath } from "./files.js";
export { agentName, appendRepoOutcomes, type RepoOutcome, type RepoOutcomeWord, readRepoOutcomes } from "./outcomes.js";
export { type LessonWriter, modelLessonWriter, writePendingLessons } from "./propose.js";
export { afterMerge, afterPullOutcomes, recordWithLessons } from "./record.js";
export {
	acceptLesson,
	activeLessonTexts,
	dropLesson,
	type LessonEvidence,
	type LessonSource,
	listLessons,
	type RepoLesson,
	syncLessons,
} from "./store.js";
export { META_LESSONS_ENV, metaLessonsEnabled } from "./switch.js";

/**
 * What Relay learned from one task, for the learned card (C12): each agent's last line, the lessons proposed from it,
 * and how many changes the person asked for on it (C12 "merged after 1 edit you asked for"): each thing they told the
 * agents, and their own edit on top, as the task's evidence records them.
 */
export function taskLearned(
	repoDir: string,
	taskId: string,
): { outcomes: RepoOutcome[]; proposed: RepoLesson[]; asked: number } {
	let asked = 0;
	try {
		for (const evidence of readLessonsFile(repoDir).evidence) {
			if (evidence.taskId !== taskId) continue;
			if (evidence.kind === "steer") asked += evidence.facts.length;
			else if (evidence.kind === "edit") asked += 1;
		}
	} catch {
		// No lessons file: nothing was asked for that Relay knows of.
	}
	return {
		outcomes: readRepoOutcomes(repoDir).filter((line) => line.task === taskId),
		proposed: listLessons(repoDir).proposed.filter((lesson) => lesson.source.taskId === taskId),
		asked,
	};
}

/** How a lesson's source reads on a row (T16): "from your edit to PR #231 · src/middleware/rateLimit.ts:16". */
export function lessonSourceWords(lesson: RepoLesson, clock: (at: number) => string = dayWords): string {
	if (lesson.state === "active") {
		// T16 (match the canvas, 30 Oct 2026): a line the person wrote into the section reads "imported from CLAUDE.md".
		if (lesson.source.kind === "hand") return `imported from ${lesson.source.file ?? "AGENTS.md"}`;
		const at = lesson.acceptedAt ? Date.parse(lesson.acceptedAt) : Number.NaN;
		return Number.isFinite(at) ? `accepted ${clock(at)}${lesson.reworded ? " · in your words" : ""}` : "accepted";
	}
	const { source } = lesson;
	const detail = source.detail?.replace(/^your (edit to|revert of) PR #\d+( · )?/u, "");
	const from =
		source.kind === "edit"
			? `from your edit to PR #${source.pr ?? "?"}`
			: source.kind === "revert"
				? `from your revert of PR #${source.pr ?? "?"}`
				: source.kind === "steer"
					? `from what you told the agents on ${source.title ?? source.taskId ?? "a task"}`
					: `from what the checks caught on ${source.title ?? source.taskId ?? "a task"}`;
	return detail ? `${from} · ${detail}` : from;
}

/**
 * How a proposed lesson's source reads in a heading (C12 "Lesson proposed · from your edit"): what it came from, without
 * the pull request and the change, which the outcome line says.
 */
export function lessonSourceShort(lesson: RepoLesson): string {
	switch (lesson.source.kind) {
		case "edit":
			return "from your edit";
		case "revert":
			return "from your revert";
		case "steer":
			return "from what you told the agents";
		case "hand":
			return `imported from ${lesson.source.file ?? "AGENTS.md"}`;
		default:
			return "from what the checks caught";
	}
}

/** "12 Oct" */
function dayWords(at: number): string {
	const date = new Date(at);
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()];
	return `${date.getDate()} ${month}`;
}
