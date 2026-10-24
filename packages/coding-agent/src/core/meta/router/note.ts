/**
 * WHAT RELAY LEARNED THIS WEEK (D-101): one or two plain sentences, made once a week for each repository, and shown
 * once wherever the person looks first after it was made: the chat the first time Relay starts there, the Relay
 * window's Home for that project, or the panel's Overview, which shows every repository's (amended 25 Oct 2026).
 *
 * It is made from three things since the last note: the repository's router table (which kinds of task now start
 * which arms, from its outcomes), the lessons the local gate let in (D-90; read from the lesson proposals, nothing
 * written there), and relay.arch's version (D-91). When none of them changed there is no note. Notes are kept beside
 * the repository's queue, `<queue>/meta/learned-notes.json`, with what the last one saw, and each records when it was
 * shown; a note is never shown twice, and an older one not shown yet is passed over for the newest. The file is read and
 * written under a lock every Relay process shares, so two places asking at once never both show a note, and the weekly
 * writer never loses a mark.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { lockSync } from "proper-lockfile";
import { APP_NAME, getAgentDir } from "../../../config.js";
import { relayArch } from "../../arch/arch.js";
import type { RelayArch } from "../../arch/schema.js";
import { listProposals } from "../../learning/proposals.js";
import { getGlobalHarnessStateDir } from "../../refinement/refinement.js";
import { type ArmSetStats, bestOf, type RouterTable, type TableChange, tableChanges } from "./learn.js";
import { QUEUES_DIR, queueFolders, routerDir, writeJsonFile } from "./store.js";
import { capital, cellWords, setWords } from "./table.js";

export const NOTES_FILE = "learned-notes.json";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const KEPT_NOTES = 12;
const CHANGES_NAMED = 2;
/** How long the weekly writer waits for the notes' lock; one who only shows a note waits less, and shows none then. */
const WRITE_WAIT_MS = 5_000;
const TAKE_WAIT_MS = 500;

export interface LearnedNote {
	id: string;
	at: string;
	text: string;
	/** When it was shown: in the chat, the Relay window or the panel. */
	shownAt?: string;
}

interface NotesFile {
	version: 1;
	notes: LearnedNote[];
	/** What the last note was made from, so the next one says only what changed since. */
	seen?: { at: string; table: Record<string, string>; arch: { version: number; hash: string } };
}

export function notesPath(queueDir: string): string {
	return join(routerDir(queueDir), NOTES_FILE);
}

function readNotes(queueDir: string): NotesFile | undefined {
	try {
		const file = JSON.parse(readFileSync(notesPath(queueDir), "utf8")) as Partial<NotesFile>;
		return file.version === 1 && Array.isArray(file.notes) ? (file as NotesFile) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Runs `work` under the lock every Relay process shares for one repository's notes. Undefined, with nothing run, when
 * the lock could not be had within `waitMs`.
 */
function underNotesLock<T>(queueDir: string, waitMs: number, work: () => T): { value: T } | undefined {
	const file = notesPath(queueDir);
	mkdirSync(routerDir(queueDir), { recursive: true, mode: 0o700 });
	const until = Date.now() + waitMs;
	let release: (() => void) | undefined;
	for (;;) {
		try {
			release = lockSync(file, { realpath: false, lockfilePath: `${file}.lock`, stale: 10_000 });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= until) return undefined;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	try {
		return { value: work() };
	} finally {
		try {
			release?.();
		} catch {
			// A lock that went stale under us is already gone.
		}
	}
}

export interface NoteInputs {
	changes: readonly TableChange[];
	/** Lessons the local gate let in since the last note. */
	lessons: number;
	/** relay.arch's version before and now, when it moved. */
	arch?: { from: number; to: number };
	/** How the person sees the whole table: `relay router`. */
	command: string;
}

/** The note's words, or undefined when nothing changed. */
export function noteText(input: NoteInputs): string | undefined {
	const routes = input.changes.slice(0, CHANGES_NAMED).map((change) => {
		const cell = cellWords(change.kind, change.difficulty);
		return change.to
			? `for ${cell} here it now starts ${setWords(change.to.arms)} (proven ${proofWords(change.to)})`
			: `for ${cell} here it is back to its starting table`;
	});
	const more = input.changes.length - routes.length;
	if (more > 0) routes.push(`${more} more ${more === 1 ? "change" : "changes"} (${input.command} shows them)`);
	const rest: string[] = [];
	if (input.lessons > 0) {
		rest.push(
			input.lessons === 1
				? "one new lesson passed Relay's checks and is in use"
				: `${input.lessons} new lessons passed Relay's checks and are in use`,
		);
	}
	if (input.arch) rest.push(`Relay's own setup changed (version ${input.arch.from} to ${input.arch.to})`);
	if (routes.length === 0 && rest.length === 0) return undefined;
	const restWords = rest.join(", and ");
	if (routes.length === 0) return `What Relay learned this week: ${restWords}.`;
	return `What Relay learned this week: ${routes.join("; ")}.${restWords ? ` ${capital(restWords)}.` : ""}`;
}

function proofWords(set: ArmSetStats): string {
	return set.local.runs > 0
		? `${set.local.proven} of ${set.local.runs} ${set.local.runs === 1 ? "time" : "times"}`
		: `${set.shared.proven} of ${set.shared.runs} times in Relay's benchmark runs`;
}

/** How many lessons the local gate let in between two times (D-90): applied by the gate, not taken in when it began. */
export function lessonsLetIn(agentDir: string, since: number, until: number): number {
	return listProposals(getGlobalHarnessStateDir(agentDir), { archived: true }).filter((proposal) => {
		if (proposal.decidedBy !== "gate" || proposal.origin.via === "before" || !proposal.applied) return false;
		const at = Date.parse(proposal.applied.at);
		return at > since && at <= until;
	}).length;
}

/**
 * Makes the week's note for one repository from its new router table, and records what it saw. Undefined, with
 * nothing to show, when nothing changed since the last note (the first one compares with a week ago).
 */
export function makeWeeklyNote(input: {
	agentDir: string;
	queueDir: string;
	table: RouterTable;
	now: number;
	arch?: RelayArch;
}): LearnedNote | undefined {
	const arch = input.arch ?? relayArch();
	const written = underNotesLock(input.queueDir, WRITE_WAIT_MS, () => writeWeeklyNote(input, arch));
	if (!written) throw new Error("another Relay held the week's notes for too long, so none was written this time");
	return written.value;
}

function writeWeeklyNote(
	input: { agentDir: string; queueDir: string; table: RouterTable; now: number },
	arch: RelayArch,
): LearnedNote | undefined {
	const file: NotesFile = readNotes(input.queueDir) ?? { version: 1, notes: [] };
	const since = file.seen ? Date.parse(file.seen.at) : input.now - WEEK_MS;
	const text = noteText({
		changes: tableChanges(file.seen?.table ?? {}, input.table),
		lessons: lessonsLetIn(input.agentDir, since, input.now),
		...(file.seen && file.seen.arch.version !== arch.version
			? { arch: { from: file.seen.arch.version, to: arch.version } }
			: {}),
		command: `${APP_NAME} router`,
	});
	const at = new Date(input.now).toISOString();
	const note = text ? { id: `n_${at.slice(0, 10).replaceAll("-", "")}_${input.now % 1000}`, at, text } : undefined;
	writeJsonFile(notesPath(input.queueDir), routerDir(input.queueDir), {
		version: 1,
		notes: [...file.notes, ...(note ? [note] : [])].slice(-KEPT_NOTES),
		seen: { at, table: bestOf(input.table), arch: { version: arch.version, hash: arch.hash } },
	} satisfies NotesFile);
	return note;
}

/**
 * The newest note not shown yet, marked shown (with every older one), or undefined. Only a note to show writes, under
 * the notes' lock; a note that could not be marked is not shown, so it can never be shown at every start or twice.
 */
export function takeNoteFor(queueDir: string, now: number): string | undefined {
	if (!readNotes(queueDir)?.notes.some((note) => !note.shownAt)) return undefined;
	try {
		return underNotesLock(queueDir, TAKE_WAIT_MS, () => {
			const file = readNotes(queueDir);
			const newest = file?.notes.filter((note) => !note.shownAt).at(-1);
			if (!file || !newest) return undefined;
			const shownAt = new Date(now).toISOString();
			writeJsonFile(notesPath(queueDir), routerDir(queueDir), {
				...file,
				notes: file.notes.map((note) => (note.shownAt ? note : { ...note, shownAt })),
			});
			return newest.text;
		})?.value;
	} catch {
		return undefined;
	}
}

/** One repository's note, as the panel shows it. */
export interface TakenNote {
	projectKey: string;
	text: string;
}

/**
 * Every repository's newest note not shown yet, each marked shown: what the panel's Overview shows once. Reads only the
 * repositories that have notes. Never throws.
 */
export function takeLearnedNotes(input: { agentDir?: string; now?: number } = {}): TakenNote[] {
	const now = input.now ?? Date.now();
	try {
		return queueFolders(input.agentDir ?? getAgentDir()).flatMap(({ projectKey, queueDir }) => {
			if (!existsSync(notesPath(queueDir))) return [];
			const text = takeNoteFor(queueDir, now);
			return text ? [{ projectKey, text }] : [];
		});
	} catch {
		return [];
	}
}

/** The one-time note for the repository at `cwd` (the chat's, or the window's project), if there is one. Never throws. */
export async function takeLearnedNote(input: {
	cwd: string;
	agentDir?: string;
	now?: number;
}): Promise<string | undefined> {
	try {
		const identity = await resolveRepoIdentity(input.cwd);
		const queueDir = queueDirFor(join(input.agentDir ?? getAgentDir(), QUEUES_DIR), identity);
		return takeNoteFor(queueDir, input.now ?? Date.now());
	} catch {
		return undefined;
	}
}
