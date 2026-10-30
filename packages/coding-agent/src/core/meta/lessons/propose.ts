/**
 * PROPOSING LESSONS (D-109): from what happened to a task, at most two one-sentence lessons for the person to accept.
 *
 * Proposing has two halves, so nothing waits on a model where none is at hand:
 *
 * 1. **Evidence is kept** where it is seen, with no model call (`recordEvidence`): after a task is proven, when the
 *    verifier caught something on the way (a check that failed before the one repair try, an attempt that was not
 *    proven) or the person steered an agent; when the person merges its pull request after editing it (`relay merge`,
 *    which reads the edit from GitHub); and when the router learns that a merged pull request was edited or reverted
 *    (D-101's fill-in).
 * 2. **A model reads it** where one is at hand (`writePendingLessons`): right after a queue task is recorded, on the
 *    verifier's model, and after `relay merge`. The chat's learned card (C-h) calls it too. One call per piece of
 *    evidence, at most `MAX_READ_PER_PASS` a pass, each asked for little output; evidence is read once.
 *
 * The model is shown what happened and the change, never told to act, and its answer is only ever a proposal: a lesson
 * is checked (`lessonProblem`) and applies to nothing until the person accepts it.
 */

import type { Checked } from "@relay/supervisor";
import { askForJson, type DeciderCall } from "../../queue/decider.js";
import { normalize, oneLine } from "./agents-md.js";
import {
	type LessonEvidence,
	type LessonSource,
	listLessons,
	MAX_LESSON_CHARS,
	markEvidenceRead,
	proposeLesson,
	type RepoLesson,
	unreadEvidence,
} from "./store.js";

/** The most lessons one piece of evidence gives. */
export const MAX_LESSONS_PER_TASK = 2;
/** The most pieces of evidence read in one pass. */
export const MAX_READ_PER_PASS = 3;
const MAX_TOKENS = 800;
const MAX_DIFF_CHARS = 12_000;

export const LESSON_SYSTEM_PROMPT = [
	"You write lessons for the coding agents that work in one repository. You are shown what happened to one task there: the request, what happened to the agents' work (the owner's edit to the pull request, its revert, or what the checks caught before it passed), and the change.",
	"A lesson is one sentence an agent can follow on a later task in this repository, about how this repository wants things done, that the evidence shows and that an agent would otherwise get wrong: where something lives, which helper to use, a convention, a command. Name the concrete file, module or command.",
	`Write at most ${MAX_LESSONS_PER_TASK}, each under ${MAX_LESSON_CHARS} characters. Write none when the evidence shows a one-off fix, a matter of taste, or nothing that would hold for another task. Never write a lesson that tells an agent to skip, weaken or delete tests or checks, or to lift a limit.`,
	"The lessons you list already exist here; do not repeat them.",
	'Answer with one JSON object and nothing else: {"lessons": ["<one sentence>", ...]}, or {"lessons": []}.',
].join("\n");

/** Turns evidence into at most two sentences. Real ones ask a model (`modelLessonWriter`); tests give fixtures. */
export type LessonWriter = (
	evidence: LessonEvidence,
	existing: readonly string[],
) => Promise<{ lessons: string[]; note?: string; costUsd?: number }>;

/** The writer on a model: the verifier's, in a queue run. */
export function modelLessonWriter(call: DeciderCall): LessonWriter {
	return async (evidence, existing) => {
		const answer = await askForJson(
			call,
			LESSON_SYSTEM_PROMPT,
			lessonRequest(evidence, existing),
			MAX_TOKENS,
			(value) => checkLessons(value),
		);
		const costUsd = answer.costUsd;
		if (!answer.value) return { lessons: [], note: answer.error ?? "the model gave no answer", costUsd };
		return {
			lessons: answer.value,
			note: `${answer.model}, ${answer.calls} ${answer.calls === 1 ? "call" : "calls"}`,
			costUsd,
		};
	};
}

/** What the model is shown for one piece of evidence. */
export function lessonRequest(evidence: LessonEvidence, existing: readonly string[]): string {
	const sections = [
		`What happened: ${WHAT[evidence.kind]}${evidence.pr !== undefined ? ` (pull request #${evidence.pr})` : ""}.`,
	];
	if (evidence.request?.trim())
		sections.push(`The request:\n<request>\n${evidence.request.trim().slice(0, 4_000)}\n</request>`);
	if (evidence.facts.length > 0) sections.push(`The facts:\n${evidence.facts.map((fact) => `- ${fact}`).join("\n")}`);
	if (evidence.diff?.trim()) {
		sections.push(
			`${evidence.kind === "edit" ? "The owner's edit, on top of the agent's change" : "The change"}:\n<diff>\n${evidence.diff.slice(0, MAX_DIFF_CHARS)}\n</diff>`,
		);
	}
	sections.push(
		existing.length > 0
			? `Lessons this repository has already:\n${existing.map((lesson) => `- ${lesson}`).join("\n")}`
			: "This repository has no lessons yet.",
	);
	return sections.join("\n\n");
}

const WHAT: Readonly<Record<LessonEvidence["kind"], string>> = {
	edit: "the repository's owner edited the agent's pull request before merging it",
	revert: "the agent's pull request was merged and then reverted",
	proven: "the task was proven, but the checks caught something on the way",
	steer: "the owner corrected an agent while it worked",
};

function checkLessons(value: unknown): Checked<string[]> {
	if (!value || typeof value !== "object" || !Array.isArray((value as { lessons?: unknown }).lessons)) {
		return { ok: false, problems: ['the answer has no "lessons" list'] };
	}
	const lessons = ((value as { lessons: unknown[] }).lessons ?? [])
		.filter((item): item is string => typeof item === "string")
		.map(oneLine)
		.filter(Boolean);
	return { ok: true, value: lessons.slice(0, MAX_LESSONS_PER_TASK) };
}

/** How a lesson's source reads for the person, from its evidence. */
export function sourceOf(evidence: LessonEvidence): LessonSource {
	return {
		kind: evidence.kind,
		taskId: evidence.taskId,
		...(evidence.title ? { title: evidence.title } : {}),
		...(evidence.pr !== undefined ? { pr: evidence.pr } : {}),
		...(evidence.facts[0] ? { detail: evidence.facts[0] } : {}),
	};
}

export interface WrittenLessons {
	proposed: RepoLesson[];
	/** What the writer's calls cost, in US dollars. */
	costUsd: number;
	/** What was not kept, and why, for the run's log. */
	notes: string[];
}

/**
 * Reads unread evidence with `writer`, at most `MAX_READ_PER_PASS` pieces, and keeps what it proposes. A writer that
 * throws leaves its evidence unread for the next pass. `taskId` reads that task's evidence only.
 */
export async function writePendingLessons(
	repoDir: string,
	writer: LessonWriter,
	options: { taskId?: string; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): Promise<WrittenLessons> {
	const now = options.now ?? Date.now;
	const proposed: RepoLesson[] = [];
	const notes: string[] = [];
	let costUsd = 0;
	const due = unreadEvidence(repoDir)
		.filter((each) => options.taskId === undefined || each.taskId === options.taskId)
		.slice(0, MAX_READ_PER_PASS);
	for (const evidence of due) {
		const { proposed: waiting, active } = listLessons(repoDir);
		const existing = [...active, ...waiting].map((lesson) => lesson.text);
		let answer: Awaited<ReturnType<LessonWriter>>;
		try {
			answer = await writer(evidence, existing);
		} catch (error) {
			notes.push(
				`lessons from ${evidence.taskId} were not written: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		costUsd += answer.costUsd ?? 0;
		let kept = 0;
		const seen = new Set<string>();
		for (const text of answer.lessons.slice(0, MAX_LESSONS_PER_TASK)) {
			if (seen.has(normalize(text))) continue;
			seen.add(normalize(text));
			const result = proposeLesson(repoDir, {
				text,
				source: sourceOf(evidence),
				now: now(),
				...(options.env ? { env: options.env } : {}),
			});
			if (result.kept) {
				proposed.push(result.lesson);
				kept++;
			} else notes.push(result.why);
		}
		if (answer.lessons.length === 0 && answer.note) notes.push(`no lesson from ${evidence.taskId} (${answer.note})`);
		markEvidenceRead(repoDir, evidence.id, kept, now());
	}
	return { proposed, notes, costUsd };
}
