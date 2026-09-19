/**
 * A person's notes against a finished run (DASH-08, D-44's amendment): which items of its report's "Needs you" they
 * have dealt with, ticked from the panel's checklist.
 *
 * One JSON line per note in `runs/<id>/notes.jsonl`, beside the run's log: when, the item's key, whether it is done,
 * and what the person wrote, if anything. The file is only ever appended to. Unticking an item is a new note, so the
 * latest note on an item says whether it is done, and the file keeps every change.
 *
 * A note names its item by `needsItemKeys`, which is the same for the item as the written report says it and as the
 * panel gathers it again, so a tick on the Report page shows on the Overview and back.
 *
 * Notes are the person's own and stay on this machine (D-57): no run, report, sync or remote command reads or writes
 * them, and retention deletes them with their run. Nothing here changes the report or the repository.
 */

import { appendFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { NEEDS_KEY } from "./report/render.js";

export const RUN_NOTES_FILE = "notes.jsonl";

/** A note is a line or two; longer text is refused rather than cut. */
export const MAX_NOTE_CHARS = 2000;

export interface RunNote {
	/** When it was written, as an ISO time. */
	at: string;
	/** The "Needs you" item it is about, by its key (`needsItemKeys`). */
	item: string;
	/** Whether the item is done as of this note. */
	done: boolean;
	/** What the person wrote with it, if anything. */
	text?: string;
}

export function runNotesPath(runDir: string): string {
	return join(runDir, RUN_NOTES_FILE);
}

/**
 * Appends a note to a run's notes. Refuses a run folder that does not exist, an item that is not a key, and text past
 * `MAX_NOTE_CHARS`; which items a run's report has is the caller's to check.
 */
export async function appendRunNote(
	runDir: string,
	note: { item: string; done: boolean; text?: string },
	now = new Date(),
): Promise<RunNote> {
	if (!NEEDS_KEY.test(note.item)) {
		throw new Error(`${note.item} is not the key of a "Needs you" item.`);
	}
	const text = note.text?.trim();
	if (text && text.length > MAX_NOTE_CHARS) {
		throw new Error(`A note is at most ${MAX_NOTE_CHARS} characters; this one has ${text.length}.`);
	}
	if (!(await stat(runDir).catch(() => undefined))?.isDirectory()) {
		throw new Error("That run is not on this machine.");
	}
	const record: RunNote = { at: now.toISOString(), item: note.item, done: note.done, ...(text ? { text } : {}) };
	// One short line, appended whole: two notes written at once each land on their own line.
	await appendFile(runNotesPath(runDir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
	return record;
}

/** A run's notes, oldest first. A line that is not a note, such as one cut short by a crash, is passed over. */
export async function readRunNotes(runDir: string): Promise<RunNote[]> {
	const text = await readFile(runNotesPath(runDir), "utf8").catch(() => "");
	const notes: RunNote[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const note = noteOf(JSON.parse(line));
			if (note) notes.push(note);
		} catch {
			// Not JSON: a line cut short, which the next note does not depend on.
		}
	}
	return notes;
}

/** Each item's latest note, which says whether it is done now. */
export function latestNotes(notes: readonly RunNote[]): Map<string, RunNote> {
	const latest = new Map<string, RunNote>();
	for (const note of notes) latest.set(note.item, note);
	return latest;
}

function noteOf(value: unknown): RunNote | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { at, item, done, text } = value as Record<string, unknown>;
	if (typeof at !== "string" || typeof item !== "string" || typeof done !== "boolean") return undefined;
	return { at, item, done, ...(typeof text === "string" && text ? { text } : {}) };
}
