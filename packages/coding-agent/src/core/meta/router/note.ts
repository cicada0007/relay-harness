/**
 * WHAT RELAY LEARNED THIS WEEK (D-101): one or two plain sentences, made once a week for each repository, and shown
 * once in the chat the first time Relay starts there after it was made.
 *
 * It is made from three things since the last note: the repository's router table (which kinds of task now start
 * which arms, from its outcomes), the lessons the local gate let in (D-90; read from the lesson proposals, nothing
 * written there), and relay.arch's version (D-91). When none of them changed there is no note. Notes are kept beside
 * the repository's queue, `<queue>/meta/learned-notes.json`, with what the last one saw, and each records when it was
 * shown; a note is never shown twice, and an older one not shown yet is passed over for the newest.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../../../config.js";
import { relayArch } from "../../arch/arch.js";
import type { RelayArch } from "../../arch/schema.js";
import { listProposals } from "../../learning/proposals.js";
import { getGlobalHarnessStateDir } from "../../refinement/refinement.js";
import { type ArmSetStats, bestOf, type RouterTable, type TableChange, tableChanges } from "./learn.js";
import { QUEUES_DIR, routerDir, writeJsonFile } from "./store.js";
import { capital, cellWords, setWords } from "./table.js";

export const NOTES_FILE = "learned-notes.json";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const KEPT_NOTES = 12;
const CHANGES_NAMED = 2;

export interface LearnedNote {
	id: string;
	at: string;
	text: string;
	/** When the chat showed it. */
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

/** The newest note not shown yet, marked shown (with every older one), or undefined. Only a note to show writes. */
export function takeNoteFor(queueDir: string, now: number): string | undefined {
	const file = readNotes(queueDir);
	const unshown = file?.notes.filter((note) => !note.shownAt) ?? [];
	const newest = unshown.at(-1);
	if (!file || !newest) return undefined;
	const shownAt = new Date(now).toISOString();
	try {
		writeJsonFile(notesPath(queueDir), routerDir(queueDir), {
			...file,
			notes: file.notes.map((note) => (note.shownAt ? note : { ...note, shownAt })),
		});
	} catch {
		// A note that could not be marked is not shown, so it can never be shown at every start.
		return undefined;
	}
	return newest.text;
}

/** The chat's one-time note for the repository it starts in, if there is one. Never throws. */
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
