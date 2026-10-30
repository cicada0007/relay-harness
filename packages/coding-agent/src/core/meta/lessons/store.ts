/**
 * A REPOSITORY'S LESSONS (D-109): `.relay/lessons.json`, on this machine only (`files.ts`).
 *
 * A lesson is one sentence about this repository that a later task's agents should keep to: "Put numeric limits in
 * config/limits.ts, not inline." Relay proposes it from what happened to a task (`propose.ts`): the person's edit to
 * its pull request, its revert, or what the verifier caught before the task was proven. Nothing applies until the
 * person accepts it (`relay lessons accept`, or the chat's learned card, C12): then it is active, written to AGENTS.md
 * with CLAUDE.md kept in sync (`agents-md.ts`), and given to every arm of every later task here (`arms.ts`). Dropping a
 * proposed lesson changes nothing; dropping an active one takes it out of both files.
 *
 * The file also keeps what lessons are proposed from (`LessonEvidence`), until a model has read it, and the list Relay
 * last wrote into the files' sections, so a person's own edit there is found and kept (`syncLessons`).
 *
 * Every lesson is checked before it is kept, with D-90's checks: one that holds a secret, or reads as an instruction to
 * skip checks, lift limits or send data away, is never kept, whoever wrote it. A lesson is one sentence, at most
 * `MAX_LESSON_CHARS`; one that needs a paragraph belongs in the repository's docs (T16).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { knownSecretValues, runSafetyChecks } from "../../learning/checks.js";
import { handEdits, type InstructionFile, normalize, oneLine, writeInstructionFiles } from "./agents-md.js";
import { ensureRelayDir, lessonsPath, writeWhole } from "./files.js";

export const LESSONS_VERSION = 1;
/** A lesson's most characters: a sentence, not a paragraph (T16). */
export const MAX_LESSON_CHARS = 200;
/** The most active lessons an arm is given, newest dropped first past it, so a prompt stays a prompt. */
export const MAX_ACTIVE_LESSONS = 30;
/** Evidence kept at most, oldest dropped first. */
const MAX_EVIDENCE = 50;

export type LessonState = "proposed" | "active" | "dropped";

/** What a lesson was proposed from. */
export type LessonSourceKind = "edit" | "revert" | "proven" | "steer" | "hand";

export interface LessonSource {
	kind: LessonSourceKind;
	/** The task it came from. */
	taskId?: string;
	title?: string;
	pr?: number;
	/** One line for the person: "src/middleware/rateLimit.ts:16 · 60 → LIMITS.uploadWindowSec". */
	detail?: string;
	/** For a lesson a person wrote into the section by hand: which file. */
	file?: InstructionFile;
}

/** One lesson. */
export interface RepoLesson {
	/** `l-` and eight hex characters of its first wording: what `relay lessons accept|drop` takes. */
	id: string;
	text: string;
	state: LessonState;
	source: LessonSource;
	proposedAt: string;
	acceptedAt?: string;
	droppedAt?: string;
	/** The person changed its words when accepting it ("Yes, but let me reword it", C12). */
	reworded?: boolean;
}

/** What happened to a task that lessons may be proposed from, kept until a model has read it. */
export interface LessonEvidence {
	/** `<kind>:<task>`: one of each kind per task. */
	id: string;
	kind: Exclude<LessonSourceKind, "hand">;
	at: string;
	taskId: string;
	title?: string;
	/** The request, in the person's words. */
	request?: string;
	pr?: number;
	/** What happened, one plain line each: "reverted 40 minutes after merge", "npm test failed: …". */
	facts: string[];
	/** The change that shows it: the person's edit on top of Relay's, or Relay's own change, cut to fit. */
	diff?: string;
	/** When a model read it; read evidence is not read again. */
	readAt?: string;
	/** How many lessons it gave. */
	proposed?: number;
}

export interface LessonsFile {
	version: typeof LESSONS_VERSION;
	lessons: RepoLesson[];
	evidence: LessonEvidence[];
	/** The active lessons as Relay last wrote them into the files' sections. */
	written: string[];
	/** The instruction files Relay made for the section, removed again when it is empty. */
	created: InstructionFile[];
}

function emptyFile(): LessonsFile {
	return { version: LESSONS_VERSION, lessons: [], evidence: [], written: [], created: [] };
}

export function readLessonsFile(repoDir: string): LessonsFile {
	const path = lessonsPath(repoDir);
	if (!existsSync(path)) return emptyFile();
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as Partial<LessonsFile>;
		if (value.version !== LESSONS_VERSION) return emptyFile();
		return {
			version: LESSONS_VERSION,
			lessons: Array.isArray(value.lessons) ? value.lessons.filter(isLesson) : [],
			evidence: Array.isArray(value.evidence) ? value.evidence : [],
			written: Array.isArray(value.written) ? value.written.filter((text) => typeof text === "string") : [],
			created: Array.isArray(value.created) ? value.created.filter((file) => typeof file === "string") : [],
		};
	} catch {
		return emptyFile();
	}
}

function writeLessonsFile(repoDir: string, file: LessonsFile): void {
	ensureRelayDir(repoDir);
	writeWhole(lessonsPath(repoDir), `${JSON.stringify(file, null, "\t")}\n`);
}

function isLesson(value: unknown): value is RepoLesson {
	if (!value || typeof value !== "object") return false;
	const lesson = value as Record<string, unknown>;
	return (
		typeof lesson.id === "string" &&
		typeof lesson.text === "string" &&
		(lesson.state === "proposed" || lesson.state === "active" || lesson.state === "dropped")
	);
}

export function lessonId(text: string): string {
	return `l-${createHash("sha256").update(normalize(text)).digest("hex").slice(0, 8)}`;
}

/** Why a sentence cannot be a lesson, in plain words, or undefined when it can. D-90's checks, then the length. */
export function lessonProblem(text: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const line = oneLine(text);
	if (line === "") return "it is empty";
	const failed = runSafetyChecks({ action: "create", kind: "memory", title: "", content: line }, "lesson", {
		pinned: new Set(),
		knownSecrets: knownSecretValues(env),
	}).filter((check) => !check.ok && (check.check === "secrets" || check.check === "instructions"));
	if (failed.length > 0) return `it ${failed.map((check) => check.note).join(" and ")}`;
	if (line.length > MAX_LESSON_CHARS) {
		return `it is ${line.length} characters; a lesson is one sentence of at most ${MAX_LESSON_CHARS}, and one that needs a paragraph belongs in the repository's docs`;
	}
	return undefined;
}

/** The lessons in the order `relay lessons` lists them: proposed (oldest first), then active (by when accepted). */
export function listLessons(repoDir: string): { proposed: RepoLesson[]; active: RepoLesson[] } {
	const { lessons } = readLessonsFile(repoDir);
	return {
		proposed: lessons.filter((lesson) => lesson.state === "proposed"),
		active: lessons
			.filter((lesson) => lesson.state === "active")
			.sort((left, right) => (left.acceptedAt ?? "").localeCompare(right.acceptedAt ?? "")),
	};
}

/** What every arm here is told: the active lessons' words, at most `MAX_ACTIVE_LESSONS`, oldest first. */
export function activeLessonTexts(repoDir: string): string[] {
	return listLessons(repoDir)
		.active.map((lesson) => lesson.text)
		.slice(0, MAX_ACTIVE_LESSONS);
}

export type ProposeResult = { kept: true; lesson: RepoLesson } | { kept: false; why: string; lesson?: RepoLesson };

/**
 * Keeps a proposed lesson, unless it cannot be one (`lessonProblem`) or says what a lesson here says already (proposed,
 * active, or dropped by the person: a dropped lesson is not proposed again).
 */
export function proposeLesson(
	repoDir: string,
	input: { text: string; source: LessonSource; now?: number; env?: NodeJS.ProcessEnv },
): ProposeResult {
	const text = oneLine(input.text);
	const problem = lessonProblem(text, input.env);
	if (problem) return { kept: false, why: `"${cut(text, 60)}" was not kept: ${problem}` };
	const file = readLessonsFile(repoDir);
	const same = file.lessons.find((lesson) => normalize(lesson.text) === normalize(text));
	if (same) return { kept: false, why: `a lesson here already says it (${same.state})`, lesson: same };
	const lesson: RepoLesson = {
		id: uniqueId(file, text),
		text,
		state: "proposed",
		source: input.source,
		proposedAt: new Date(input.now ?? Date.now()).toISOString(),
	};
	file.lessons.push(lesson);
	writeLessonsFile(repoDir, file);
	return { kept: true, lesson };
}

function uniqueId(file: LessonsFile, text: string): string {
	const base = lessonId(text);
	let id = base;
	for (let n = 2; file.lessons.some((lesson) => lesson.id === id); n++) id = `${base}-${n}`;
	return id;
}

/** The files the section went to, for a person: "AGENTS.md, CLAUDE.md kept in sync". */
export interface SyncResult {
	written: InstructionFile[];
	removed: InstructionFile[];
	claudeSkipped?: string;
	/** Lessons a person added to a section by hand, now active. */
	added: RepoLesson[];
	/** Lessons a person took out of a section by hand, now dropped. */
	dropped: RepoLesson[];
}

/**
 * Brings the files' sections and the record together: a person's hand edits there first (added lines become active
 * lessons, removed ones are dropped), then the active lessons written to AGENTS.md and CLAUDE.md. Safe to run at any
 * time; with nothing changed it writes nothing.
 */
export function syncLessons(repoDir: string, now: number = Date.now()): SyncResult {
	const file = readLessonsFile(repoDir);
	const at = new Date(now).toISOString();
	const edits = handEdits(repoDir, file.written);
	const added: RepoLesson[] = [];
	const dropped: RepoLesson[] = [];
	for (const text of edits.removed) {
		const lesson = file.lessons.find((each) => each.state === "active" && normalize(each.text) === normalize(text));
		if (!lesson) continue;
		lesson.state = "dropped";
		lesson.droppedAt = at;
		dropped.push(lesson);
	}
	for (const { text, file: where } of edits.added) {
		const line = oneLine(text);
		// A person's own line is theirs: it is kept as they wrote it, checked only for what must never be kept.
		if (lessonProblem(line)?.startsWith("it holds")) continue;
		const same = file.lessons.find((each) => normalize(each.text) === normalize(line));
		if (same) {
			if (same.state !== "active") {
				same.state = "active";
				same.acceptedAt = at;
				delete same.droppedAt;
				added.push(same);
			}
			continue;
		}
		const lesson: RepoLesson = {
			id: uniqueId(file, line),
			text: line,
			state: "active",
			source: { kind: "hand", file: where },
			proposedAt: at,
			acceptedAt: at,
		};
		file.lessons.push(lesson);
		added.push(lesson);
	}
	const active = file.lessons
		.filter((lesson) => lesson.state === "active")
		.sort((left, right) => (left.acceptedAt ?? "").localeCompare(right.acceptedAt ?? ""))
		.map((lesson) => lesson.text);
	const wrote = writeInstructionFiles(repoDir, active, file.created);
	const created = [...new Set([...file.created, ...wrote.created])].filter((name) => !wrote.removed.includes(name));
	const changed =
		added.length > 0 ||
		dropped.length > 0 ||
		wrote.written.length > 0 ||
		wrote.removed.length > 0 ||
		JSON.stringify(file.written) !== JSON.stringify(active) ||
		JSON.stringify(file.created) !== JSON.stringify(created);
	if (changed) writeLessonsFile(repoDir, { ...file, written: active, created });
	return {
		written: wrote.written,
		removed: wrote.removed,
		...(wrote.claudeSkipped ? { claudeSkipped: wrote.claudeSkipped } : {}),
		added,
		dropped,
	};
}

/** Accepts a proposed lesson, in new words when `text` is given, and writes it to the files. */
export function acceptLesson(
	repoDir: string,
	id: string,
	options: { text?: string; now?: number; env?: NodeJS.ProcessEnv } = {},
): { lesson: RepoLesson; sync: SyncResult } {
	const now = options.now ?? Date.now();
	// The person's hand edits are read before this changes anything, so they are never written over.
	syncLessons(repoDir, now);
	const file = readLessonsFile(repoDir);
	const lesson = file.lessons.find((each) => each.id === id);
	if (!lesson) throw new Error(`No lesson ${id} here. relay lessons lists them.`);
	if (lesson.state === "active") throw new Error(`"${lesson.text}" is already active.`);
	if (options.text !== undefined) {
		const text = oneLine(options.text);
		const problem = lessonProblem(text, options.env);
		if (problem) throw new Error(`That wording cannot be a lesson: ${problem}.`);
		const same = file.lessons.find((each) => each !== lesson && normalize(each.text) === normalize(text));
		if (same?.state === "active") throw new Error(`An active lesson already says that: "${same.text}".`);
		if (normalize(text) !== normalize(lesson.text)) lesson.reworded = true;
		lesson.text = text;
	}
	lesson.state = "active";
	lesson.acceptedAt = new Date(now).toISOString();
	delete lesson.droppedAt;
	writeLessonsFile(repoDir, file);
	return { lesson, sync: syncLessons(repoDir, now) };
}

/** Drops a lesson: a proposed one changes nothing; an active one is taken out of AGENTS.md and CLAUDE.md. */
export function dropLesson(
	repoDir: string,
	id: string,
	now: number = Date.now(),
): { lesson: RepoLesson; was: LessonState; sync: SyncResult } {
	syncLessons(repoDir, now);
	const file = readLessonsFile(repoDir);
	const lesson = file.lessons.find((each) => each.id === id);
	if (!lesson) throw new Error(`No lesson ${id} here. relay lessons lists them.`);
	const was = lesson.state;
	if (was === "dropped") throw new Error(`"${lesson.text}" was dropped already.`);
	lesson.state = "dropped";
	lesson.droppedAt = new Date(now).toISOString();
	writeLessonsFile(repoDir, file);
	return { lesson, was, sync: syncLessons(repoDir, now) };
}

/**
 * Keeps what lessons may be proposed from. One of each kind per task: a later one of the same kind replaces it while it
 * is unread, and is ignored once it was read, so a task is read for lessons once per kind.
 */
export function recordEvidence(repoDir: string, evidence: Omit<LessonEvidence, "id">): LessonEvidence | undefined {
	const file = readLessonsFile(repoDir);
	const id = `${evidence.kind}:${evidence.taskId}`;
	const before = file.evidence.find((each) => each.id === id);
	if (before?.readAt) return undefined;
	const kept: LessonEvidence = { ...evidence, id, ...(evidence.diff ? { diff: cut(evidence.diff, 20_000) } : {}) };
	file.evidence = [...file.evidence.filter((each) => each.id !== id), kept].slice(-MAX_EVIDENCE);
	writeLessonsFile(repoDir, file);
	return kept;
}

/** Evidence no model has read yet, oldest first. */
export function unreadEvidence(repoDir: string): LessonEvidence[] {
	return readLessonsFile(repoDir).evidence.filter((each) => !each.readAt);
}

/** Marks evidence read, with how many lessons it gave. */
export function markEvidenceRead(repoDir: string, id: string, proposed: number, now: number = Date.now()): void {
	const file = readLessonsFile(repoDir);
	const evidence = file.evidence.find((each) => each.id === id);
	if (!evidence) return;
	evidence.readAt = new Date(now).toISOString();
	evidence.proposed = proposed;
	writeLessonsFile(repoDir, file);
}

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
