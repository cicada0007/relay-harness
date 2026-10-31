/**
 * WHAT UNDERSTAND WROTE DOWN FOR A TASK (D-100's amendment of 30 Oct 2026, E4), kept beside the queue so the task's
 * card can show it before any arm starts and the person can edit it there:
 * `<queue>/meta/understanding/<task>.json` holds the requirements R1 to Rn (with their inferred marks), the
 * assumptions, the similar tasks here and the lessons that bear on it.
 *
 * Understand reuses a kept list rather than writing another: always when the person edited it (`editRequirements`), and
 * otherwise while the request is the same, so every attempt of a task is held to one contract. The similar tasks and the
 * lessons are read again each time; they are cheap and may have changed.
 *
 * Also here: the similar tasks (from the arm outcome store, D-101) and the lessons (from the repository's AGENTS.md or
 * CLAUDE.md, under a heading that says "lessons", where accepted lessons are written for every arm to read).
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { armProvenIn, readOutcomes } from "../router/store.js";
import type { HarnessId, RequirementSpec, SimilarTasks, TaskKind } from "../types.js";

export const UNDERSTANDING_VERSION = 1;

/** One task's understanding, as kept beside its queue. */
export interface StoredUnderstanding {
	version: number;
	taskId: string;
	/** The request it was written from: a changed request is understood again, unless the person edited the list. */
	request: string;
	/** The commit it was read at. */
	baseCommit: string;
	/** When it was written, ISO. */
	at: string;
	requirements: RequirementSpec[];
	assumptions: string[];
	similar?: SimilarTasks;
	lessons: string[];
	/** Who wrote the requirements: Understand, the person's own done criteria from the queue, or the person on the card. */
	writtenBy: "understand" | "criteria" | "person";
	/** When the person last edited them, ISO. */
	editedAt?: string;
	/** `provider/id` of the model that wrote them, when one did. */
	model?: string;
	/** What writing them cost. */
	costUsd?: number;
	/** The agents the person chose on the task card (C03's "Just codex"); unset, the router's choice stands. */
	onlyAgents?: HarnessId[];
	/**
	 * Added 31 Oct 2026 (canvas round 2). What reading the request used of a plan, when the call ran on one: T06's
	 * "under 1% of Claude", C08's "understanding the task <1% of Claude" and T17's "understand  claude 1%".
	 */
	readShare?: { provider: "claude" | "codex"; pct: number };
}

/** Where a task's understanding is kept: `<queue>/meta/understanding/<task>.json`. */
export function understandingFile(queueDir: string, taskId: string): string {
	return join(queueDir, "meta", "understanding", `${taskId.replace(/[^A-Za-z0-9._-]/gu, "_")}.json`);
}

/** The understanding kept for a task, or undefined when there is none or it cannot be read. */
export async function readUnderstanding(queueDir: string, taskId: string): Promise<StoredUnderstanding | undefined> {
	let value: unknown;
	try {
		value = JSON.parse(await readFile(understandingFile(queueDir, taskId), "utf8"));
	} catch {
		return undefined;
	}
	return parseUnderstanding(value, taskId);
}

/** A kept understanding, checked, or undefined when it is not one for `taskId`. */
export function parseUnderstanding(value: unknown, taskId?: string): StoredUnderstanding | undefined {
	if (!isRecord(value) || typeof value.taskId !== "string" || (taskId !== undefined && value.taskId !== taskId)) {
		return undefined;
	}
	if (!Array.isArray(value.requirements) || typeof value.request !== "string") return undefined;
	const requirements = value.requirements
		.filter(
			(entry): entry is Record<string, unknown> =>
				isRecord(entry) && typeof entry.text === "string" && entry.text.trim().length > 0,
		)
		.map((entry, index): RequirementSpec => {
			const source = isRecord(entry.inferred) ? entry.inferred.source : undefined;
			return {
				id: `R${index + 1}`,
				text: String(entry.text).trim(),
				...(typeof source === "string" && source ? { inferred: { source } } : {}),
			};
		});
	const strings = (field: unknown) =>
		Array.isArray(field)
			? field.filter((item): item is string => typeof item === "string" && item.trim() !== "")
			: [];
	const similar = isRecord(value.similar) ? value.similar : undefined;
	const writtenBy = value.writtenBy === "person" || value.writtenBy === "criteria" ? value.writtenBy : "understand";
	return {
		version: typeof value.version === "number" ? value.version : UNDERSTANDING_VERSION,
		taskId: value.taskId,
		request: value.request,
		baseCommit: typeof value.baseCommit === "string" ? value.baseCommit : "",
		at: typeof value.at === "string" ? value.at : "",
		requirements,
		assumptions: strings(value.assumptions),
		...(similar && typeof similar.count === "number"
			? {
					similar: {
						count: similar.count,
						proven: typeof similar.proven === "number" ? similar.proven : 0,
						taskIds: strings(similar.taskIds),
					},
				}
			: {}),
		lessons: strings(value.lessons),
		writtenBy,
		...(typeof value.editedAt === "string" ? { editedAt: value.editedAt } : {}),
		...(typeof value.model === "string" ? { model: value.model } : {}),
		...(typeof value.costUsd === "number" ? { costUsd: value.costUsd } : {}),
		...(strings(value.onlyAgents).length > 0 ? { onlyAgents: strings(value.onlyAgents) as HarnessId[] } : {}),
		...(isRecord(value.readShare) &&
		(value.readShare.provider === "claude" || value.readShare.provider === "codex") &&
		typeof value.readShare.pct === "number" &&
		Number.isFinite(value.readShare.pct)
			? { readShare: { provider: value.readShare.provider, pct: value.readShare.pct } }
			: {}),
	};
}

/** Keeps a task's understanding, whole, in place of any before it. */
export async function saveUnderstanding(queueDir: string, understanding: StoredUnderstanding): Promise<void> {
	const file = understandingFile(queueDir, understanding.taskId);
	await mkdir(join(file, ".."), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(understanding, null, "\t")}\n`);
	await rename(temp, file);
}

/**
 * The person's edit of a task's requirements on its card (T07): `texts` in order, an empty line dropped, renumbered R1
 * to Rn. A line kept word for word keeps its inferred mark; a line the person wrote or changed is theirs, never
 * inferred. Understand then reuses this list whatever the request, and the verifier holds every attempt to it.
 * Returns the understanding as kept, or undefined when the task has none to edit.
 */
export async function editRequirements(
	queueDir: string,
	taskId: string,
	texts: readonly string[],
	now: () => number = Date.now,
): Promise<StoredUnderstanding | undefined> {
	const stored = await readUnderstanding(queueDir, taskId);
	if (!stored) return undefined;
	const before = new Map(stored.requirements.map((requirement) => [requirement.text, requirement]));
	const kept = [...new Set(texts.map((text) => text.replace(/\s+/gu, " ").trim()).filter(Boolean))];
	const edited: StoredUnderstanding = {
		...stored,
		requirements: kept.map((text, index) => {
			const inferred = before.get(text)?.inferred;
			return { id: `R${index + 1}`, text, ...(inferred ? { inferred } : {}) };
		}),
		writtenBy: "person",
		editedAt: new Date(now()).toISOString(),
	};
	await saveUnderstanding(queueDir, edited);
	return edited;
}

/** The most similar task ids kept. */
const SIMILAR_KEPT = 5;

/**
 * Earlier tasks of the same kind in this repository, from its arm outcome store (D-101): how many, how many had an
 * attempt proven, and their ids, the latest first. Undefined when there are none, or the store cannot be read.
 */
export function similarTasks(queueDir: string, taskId: string, kind: TaskKind): SimilarTasks | undefined {
	let outcomes: ReturnType<typeof readOutcomes>;
	try {
		outcomes = readOutcomes(queueDir);
	} catch {
		return undefined;
	}
	const tasks = new Map<string, { at: string; proven: boolean }>();
	for (const outcome of outcomes) {
		if (outcome.taskId === taskId || outcome.kind !== kind) continue;
		const had = tasks.get(outcome.taskId);
		const proven = armProvenIn(outcome);
		tasks.set(outcome.taskId, {
			at: had && had.at > outcome.at ? had.at : outcome.at,
			proven: (had?.proven ?? false) || proven,
		});
	}
	if (tasks.size === 0) return undefined;
	const ordered = [...tasks.entries()].sort((left, right) => right[1].at.localeCompare(left[1].at));
	return {
		count: ordered.length,
		proven: ordered.filter(([, task]) => task.proven).length,
		taskIds: ordered.slice(0, SIMILAR_KEPT).map(([id]) => id),
	};
}

/** The files a repository's accepted lessons are read from, in order: the first that has a lessons section counts. */
export const LESSON_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_LESSONS = 3;
const MAX_LESSON_CHARS = 200;

/**
 * The lessons under a heading that says "lesson" in a repository's instructions file, one per bullet or numbered line,
 * until the next heading of the same level or higher.
 */
export function lessonsIn(markdown: string): string[] {
	const lessons: string[] = [];
	let level = 0;
	for (const line of markdown.split("\n")) {
		const heading = /^(#{1,6})\s+(.*)$/u.exec(line);
		if (heading) {
			const depth = heading[1]?.length ?? 1;
			if (level > 0 && depth <= level) level = 0;
			if (level === 0 && /\blessons?\b/iu.test(heading[2] ?? "")) level = depth;
			continue;
		}
		if (level === 0) continue;
		const item = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/u.exec(line)?.[1]?.trim();
		if (item) lessons.push(item.length > MAX_LESSON_CHARS ? `${item.slice(0, MAX_LESSON_CHARS - 3)}...` : item);
	}
	return lessons;
}

const STOP_WORDS = new Set([
	"about",
	"after",
	"always",
	"before",
	"every",
	"from",
	"have",
	"into",
	"never",
	"only",
	"should",
	"that",
	"their",
	"them",
	"then",
	"there",
	"these",
	"this",
	"through",
	"when",
	"where",
	"which",
	"with",
	"without",
	"would",
]);

/** The words a lesson and a task share, of four letters or more and not common ones. */
function words(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^a-z0-9]+/u)
			.filter((word) => word.length >= 4 && !STOP_WORDS.has(word)),
	);
}

/**
 * The lessons that bear on a task: those sharing a word with its request or the names of the files it touches, at
 * most three, in the order the file lists them.
 */
export function relevantLessons(lessons: readonly string[], request: string, paths: readonly string[]): string[] {
	const task = words(`${request} ${paths.join(" ")}`);
	return lessons.filter((lesson) => [...words(lesson)].some((word) => task.has(word))).slice(0, MAX_LESSONS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
