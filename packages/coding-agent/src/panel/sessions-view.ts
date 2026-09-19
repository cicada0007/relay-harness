/**
 * The person's own interactive sessions, read-only (DASHBOARD §4 Runs, DASH-09): the files `relay` saves in the agent
 * folder's `sessions/`, one `<id>.jsonl` per session, which its session picker lists. Subagents' sessions sit in
 * folders under it and are not listed.
 *
 * It stays cheap on a machine with thousands of sessions, some of them hundreds of megabytes:
 * - the list looks at each file's size and date, and reads only the page it shows, through the picker's own reader
 *   (`readSessionInfo`), which keeps what it read until a file changes;
 * - a session is read a page at a time from the byte the last page stopped at, and a record too big for a page is
 *   named with its size rather than read.
 * The panel opens these files for reading only, and nothing here leaves the machine (D-57).
 */

import { type FileHandle, lstat, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { readSessionInfo } from "../core/session-manager.js";
import type {
	PanelSavedSession,
	PanelSavedSessions,
	PanelSessionItem,
	PanelSessionPage,
	PanelSessionRow,
} from "./api-types.js";
import { HttpError } from "./http.js";
import { mapLimited, tildePath } from "./state.js";

/** A session file's name without `.jsonl`: `relay` names them by session id. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const NEWLINE = 0x0a;
export const SESSIONS_PAGE = 50;
const MAX_SESSIONS_PAGE = 200;
/**
 * A session page holds at most this many items, and ends at the first record that takes it past this much of the file.
 * A record too big to show is still read through to find its end, a chunk at a time, but only its start is kept.
 */
export const SESSION_PAGE_ITEMS = 100;
const SESSION_PAGE_BYTES = 2 * 1024 * 1024;
/** A record bigger than this is named with its size, not read: a tool that printed megabytes. */
export const SESSION_LARGE_RECORD_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
/** Enough of a record too big to read to say what it is. */
const LARGE_RECORD_SNIFF_BYTES = 4096;
/** How much of each text a page carries; the item says when it was cut. */
const MAX_TEXT_CHARS = 12_000;
const MAX_TOOL_INPUT_CHARS = 4_000;
const MAX_TOOL_OUTPUT_CHARS = 6_000;
const MAX_TITLE_CHARS = 160;
const STAT_AT_ONCE = 16;
const READ_AT_ONCE = 4;
const JSONL = ".jsonl";

interface SessionFile {
	id: string;
	mtimeMs: number;
	bytes: number;
}

/** A page of the saved sessions, newest file first, with what the daemons say about the ones they hold. */
export async function listSavedSessions(
	folder: string,
	page: { offset: number; limit: number },
	daemons: { sessions: readonly PanelSessionRow[]; note?: string },
): Promise<PanelSavedSessions> {
	const names = await sessionFileNames(folder);
	const files = (
		await mapLimited(names, STAT_AT_ONCE, async (name): Promise<SessionFile | undefined> => {
			const info = await stat(join(folder, name)).catch(() => undefined);
			return info?.isFile()
				? { id: name.slice(0, -JSONL.length), mtimeMs: info.mtimeMs, bytes: info.size }
				: undefined;
		})
	).filter((file): file is SessionFile => file !== undefined);
	files.sort((left, right) => right.mtimeMs - left.mtimeMs || left.id.localeCompare(right.id));
	const offset = Math.min(Math.max(0, page.offset), files.length);
	const limit = Math.min(Math.max(1, page.limit), MAX_SESSIONS_PAGE);
	const live = new Map(daemons.sessions.map((session) => [session.id, session]));
	const shown = await mapLimited(files.slice(offset, offset + limit), READ_AT_ONCE, async (file) => {
		const info = await readSessionInfo(join(folder, `${file.id}${JSONL}`));
		const held = live.get(info?.id ?? file.id) ?? live.get(file.id);
		const title = info?.name ?? firstLine(info?.firstMessage ?? "");
		const row: PanelSavedSession = {
			id: file.id,
			title: title || file.id,
			named: info?.name !== undefined,
			...(info?.cwd ? { cwd: tildePath(info.cwd) } : {}),
			messages: info?.messageCount ?? 0,
			...(info ? { createdAt: info.created.getTime() } : {}),
			updatedAt: file.mtimeMs,
			bytes: file.bytes,
			...(held
				? {
						live: {
							state: held.state ?? "idle",
							...(held.model ? { model: held.model } : {}),
							...(held.daemonPid ? { daemonPid: held.daemonPid } : {}),
						},
					}
				: {}),
		};
		return row;
	});
	const saved = new Set(files.map((file) => file.id));
	return {
		folder: tildePath(folder),
		total: files.length,
		offset,
		limit,
		sessions: shown,
		unsaved: daemons.sessions.filter((session) => !saved.has(session.id)),
		...(daemons.note ? { note: daemons.note } : {}),
	};
}

/** The offset and size of a page of the list, from the query. */
export function sessionsPageOf(params: URLSearchParams): { offset: number; limit: number } {
	const offset = Number.parseInt(params.get("offset") ?? "0", 10);
	const limit = Number.parseInt(params.get("limit") ?? String(SESSIONS_PAGE), 10);
	return {
		offset: Number.isFinite(offset) ? offset : 0,
		limit: Number.isFinite(limit) ? limit : SESSIONS_PAGE,
	};
}

/** Where a session page starts, from the query: a byte offset, 0 by default. */
export function sessionAfterOf(params: URLSearchParams): number {
	const text = params.get("after") ?? "0";
	if (!/^\d{1,15}$/u.test(text)) throw new HttpError(400, "after is the byte where the last page stopped.");
	return Number(text);
}

/**
 * One page of a session, from byte `after`, which is 0 or where an earlier page stopped (just past a newline). A last
 * record still being written, with no newline yet, is left for a later page.
 */
export async function readSessionPage(folder: string, id: string, after: number): Promise<PanelSessionPage> {
	const file = await sessionFile(folder, id);
	let handle: FileHandle;
	try {
		handle = await open(file, "r");
	} catch {
		throw new HttpError(404, "No such session on this machine.");
	}
	try {
		const { size } = await handle.stat();
		if (after > size) throw new HttpError(400, "That page starts past the end of the session.");
		if (after > 0 && (await readAt(handle, after - 1, 1))[0] !== NEWLINE) {
			throw new HttpError(409, "The session file changed since that page. Open it again from the start.");
		}
		const page: PanelSessionPage = { id, items: [], after, next: after, more: false, bytes: size };
		const read = await readSessionRecords(handle, after, size, (record, bytes, start) => {
			addRecord(page, record, bytes, start === 0);
			const end = start + bytes + 1;
			return page.items.length < SESSION_PAGE_ITEMS && end - after < SESSION_PAGE_BYTES;
		});
		page.next = read.next;
		page.more = read.stopped && page.next < size;
		return page;
	} finally {
		await handle.close();
	}
}

/**
 * Reads whole records of a session file from byte `from` (0, or just past a newline) up to `size`, a chunk at a time,
 * and hands each to `take` with its full size and the byte it starts at. A record too big for a page keeps only its
 * first `SESSION_LARGE_RECORD_BYTES`, enough to say what it is. A last record with no newline yet is left for a later
 * read. Stops early when `take` says so; `next` is the byte after the last record taken.
 *
 * DASH-09's page and DASH-11's task session timeline both read through it, so a session is read the same way,
 * however it is shown.
 */
export async function readSessionRecords(
	handle: FileHandle,
	from: number,
	size: number,
	take: (record: Buffer, bytes: number, start: number) => boolean,
): Promise<{ next: number; stopped: boolean }> {
	const record: { parts: Buffer[]; bytes: number; start: number } = { parts: [], bytes: 0, start: from };
	let read = from;
	let next = from;
	let stopped = false;
	while (read < size && !stopped) {
		const chunk = await readAt(handle, read, Math.min(READ_CHUNK_BYTES, size - read));
		if (chunk.length === 0) break;
		let start = 0;
		while (start < chunk.length) {
			const end = chunk.indexOf(NEWLINE, start);
			const piece = chunk.subarray(start, end < 0 ? chunk.length : end);
			// A record too big for a page keeps only its start, to say what it was.
			if (record.bytes + piece.length <= SESSION_LARGE_RECORD_BYTES) record.parts.push(piece);
			record.bytes += piece.length;
			if (end < 0) break;
			const more = take(Buffer.concat(record.parts), record.bytes, record.start);
			next = read + end + 1;
			record.parts = [];
			record.bytes = 0;
			record.start = next;
			start = end + 1;
			if (!more) {
				stopped = true;
				break;
			}
		}
		read += chunk.length;
	}
	return { next, stopped };
}

/** The file of a session in the folder: a plain file named by its id, never a link out of it. */
async function sessionFile(folder: string, id: string): Promise<string> {
	if (!SESSION_ID.test(id)) throw new HttpError(404, "No such session on this machine.");
	const file = join(folder, `${id}${JSONL}`);
	const info = await lstat(file).catch(() => undefined);
	if (!info?.isFile()) throw new HttpError(404, "No such session on this machine.");
	return file;
}

/** The session files in the folder: plain files only, so a link never leads a page out of it. */
async function sessionFileNames(folder: string): Promise<string[]> {
	const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
	return entries
		.filter(
			(entry) => entry.isFile() && entry.name.endsWith(JSONL) && SESSION_ID.test(entry.name.slice(0, -JSONL.length)),
		)
		.map((entry) => entry.name);
}

/**
 * What the start of a record too big to read says it is: its entry type, a message's role, the tool whose output it
 * holds, and when it was written. Read from the first few kilobytes only, so it never parses the record.
 */
export function sniffRecord(bytes: Buffer): { type?: string; role?: string; tool?: string; at?: number } {
	const head = bytes.subarray(0, LARGE_RECORD_SNIFF_BYTES).toString("utf8");
	const type = /^\{\s*"type"\s*:\s*"([a-z_]{1,40})"/u.exec(head)?.[1];
	const role = /"role"\s*:\s*"([A-Za-z]{1,40})"/u.exec(head)?.[1];
	const tool = /"toolName"\s*:\s*"([^"\\]{1,80})"/u.exec(head)?.[1];
	const at = Date.parse(/"timestamp"\s*:\s*"([^"\\]{1,40})"/u.exec(head)?.[1] ?? "");
	return {
		...(type ? { type } : {}),
		...(role ? { role } : {}),
		...(tool ? { tool } : {}),
		...(Number.isFinite(at) ? { at } : {}),
	};
}

/** Adds what one record shows: none, one, or (a reply with tool calls) several items. */
function addRecord(page: PanelSessionPage, bytes: Buffer, size: number, first: boolean): void {
	if (size > SESSION_LARGE_RECORD_BYTES) {
		const { tool, at } = sniffRecord(bytes);
		page.items.push({
			kind: "large",
			bytes: size,
			...(tool ? { tool } : {}),
			...(at === undefined ? {} : { at }),
		});
		return;
	}
	let entry: Record<string, unknown>;
	try {
		const value: unknown = JSON.parse(bytes.toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		entry = value as Record<string, unknown>;
	} catch {
		// A line that is not a record is skipped, as the session's own reader skips it.
		return;
	}
	const parsedAt = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
	const at = Number.isFinite(parsedAt) ? { at: parsedAt } : {};
	switch (entry.type) {
		case "session":
			if (first) {
				page.header = {
					sessionId: stringOf(entry.id) ?? page.id,
					...(stringOf(entry.cwd) ? { cwd: tildePath(stringOf(entry.cwd) ?? "") } : {}),
					...(Number.isFinite(parsedAt) ? { createdAt: parsedAt } : {}),
					...(stringOf(entry.parentSession) ? { parentSession: stringOf(entry.parentSession) } : {}),
				};
			}
			return;
		case "message":
			if (entry.message && typeof entry.message === "object") {
				page.items.push(...messageItems(entry.message as Record<string, unknown>, at));
			}
			return;
		case "model_change":
			page.items.push({
				kind: "note",
				...at,
				text: `Model: ${stringOf(entry.provider)}/${stringOf(entry.modelId)}`,
			});
			return;
		case "session_info": {
			const name = stringOf(entry.name)?.trim();
			if (name) page.items.push({ kind: "note", ...at, name, text: `Named “${name}”` });
			return;
		}
		case "compaction":
			page.items.push(summaryNote(at, "Earlier turns were summarised to save room", stringOf(entry.summary) ?? ""));
			return;
		case "branch_summary":
			page.items.push(summaryNote(at, "A branch left here was summarised", stringOf(entry.summary) ?? ""));
			return;
		case "custom_message":
			if (entry.display === true) page.items.push(textItem("note", at, contentText(entry.content)));
			return;
		default:
			// Thinking level, labels, the session's own state and git context: bookkeeping, not what was said or done.
			return;
	}
}

function messageItems(message: Record<string, unknown>, at: { at?: number }): PanelSessionItem[] {
	switch (message.role) {
		case "user":
			return [textItem("user", at, contentText(message.content))];
		case "assistant": {
			const items: PanelSessionItem[] = [];
			const content = Array.isArray(message.content) ? (message.content as unknown[]) : [];
			const text = content
				.flatMap((block) => (isBlock(block, "text") && typeof block.text === "string" ? [block.text] : []))
				.join("\n\n")
				.trim();
			const provider = stringOf(message.provider);
			const model = stringOf(message.model);
			const error = message.stopReason === "error" ? stringOf(message.errorMessage) : undefined;
			if (text || error) {
				const clipped = clip(text || error || "", MAX_TEXT_CHARS);
				items.push({
					kind: "assistant",
					...at,
					text: clipped.text,
					...(provider && model ? { model: `${provider}/${model}` } : {}),
					...(error ? { error: true } : {}),
					...(clipped.cut ? { cut: true } : {}),
				});
			}
			// Thinking blocks are left out: the panel never shows a model's thinking.
			for (const block of content) {
				if (!isBlock(block, "toolCall")) continue;
				const input = clip(JSON.stringify(block.arguments ?? {}, null, 2), MAX_TOOL_INPUT_CHARS);
				items.push({
					kind: "tool-call",
					...at,
					tool: stringOf(block.name) ?? "tool",
					input: input.text,
					...(input.cut ? { cut: true } : {}),
				});
			}
			return items;
		}
		case "toolResult": {
			const content = contentText(message.content);
			const output = clip(content.text, MAX_TOOL_OUTPUT_CHARS);
			return [
				{
					kind: "tool-result",
					...at,
					tool: stringOf(message.toolName) ?? "tool",
					text: output.text,
					...(message.isError === true ? { error: true } : {}),
					...(content.images ? { images: content.images } : {}),
					...(output.cut ? { cut: true } : {}),
				},
			];
		}
		case "bashExecution": {
			const output = clip(stringOf(message.output) ?? "", MAX_TOOL_OUTPUT_CHARS);
			const exitCode = typeof message.exitCode === "number" ? message.exitCode : undefined;
			return [
				{
					kind: "shell",
					...at,
					input: stringOf(message.command) ?? "",
					text: output.text,
					...(exitCode === undefined ? {} : { exitCode }),
					...(exitCode !== undefined && exitCode !== 0 ? { error: true } : {}),
					...(output.cut || message.truncated === true ? { cut: true } : {}),
				},
			];
		}
		case "custom":
			return message.display === true ? [textItem("note", at, contentText(message.content))] : [];
		case "compactionSummary":
			return [summaryNote(at, "Earlier turns were summarised to save room", stringOf(message.summary) ?? "")];
		case "branchSummary":
			return [summaryNote(at, "A branch left here was summarised", stringOf(message.summary) ?? "")];
		default:
			return [];
	}
}

function textItem(
	kind: "user" | "note",
	at: { at?: number },
	content: { text: string; images: number },
): PanelSessionItem {
	const clipped = clip(content.text, MAX_TEXT_CHARS);
	return {
		kind,
		...at,
		text: clipped.text,
		...(content.images ? { images: content.images } : {}),
		...(clipped.cut ? { cut: true } : {}),
	};
}

function summaryNote(at: { at?: number }, what: string, summary: string): PanelSessionItem {
	const clipped = clip(summary, MAX_TEXT_CHARS);
	return {
		kind: "note",
		...at,
		text: clipped.text ? `${what}:\n\n${clipped.text}` : what,
		...(clipped.cut ? { cut: true } : {}),
	};
}

/** A message's text, and how many images it held: content is a string, or text and image blocks. */
export function contentText(content: unknown): { text: string; images: number } {
	if (typeof content === "string") return { text: content, images: 0 };
	if (!Array.isArray(content)) return { text: "", images: 0 };
	let images = 0;
	const texts: string[] = [];
	for (const block of content) {
		if (isBlock(block, "text") && typeof block.text === "string") texts.push(block.text);
		else if (isBlock(block, "image")) images++;
	}
	return { text: texts.join("\n\n"), images };
}

export function isBlock(value: unknown, type: string): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && (value as { type?: unknown }).type === type;
}

function clip(text: string, max: number): { text: string; cut: boolean } {
	return text.length > max ? { text: text.slice(0, max), cut: true } : { text, cut: false };
}

function firstLine(text: string): string {
	const line = (text.split("\n").find((part) => part.trim()) ?? "").trim();
	return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS - 1)}…` : line;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(Math.max(0, length));
	let read = 0;
	while (read < buffer.length) {
		const { bytesRead } = await handle.read(buffer, read, buffer.length - read, position + read);
		if (bytesRead === 0) break;
		read += bytesRead;
	}
	return buffer.subarray(0, read);
}
