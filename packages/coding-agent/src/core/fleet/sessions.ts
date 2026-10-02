/**
 * The `sessions` block of what `relay remote` sends: this machine's chats as a list, and nothing of what was said in
 * them (founder decision of 2 Oct 2026, amending D-57). Sent only when the person turned it on for this machine with
 * `relay remote on --share-chats`; `relay remote off --share-chats` stops it.
 *
 * ── WHAT A CHAT SENDS, AND WHAT IT NEVER DOES ──
 *
 * Each item is a chat's id, a title, its folder's name, its model, a status, its spend and turns, when it started and
 * was last active, and whether it is archived. The title is the chat's name, or else the first line of its first
 * prompt, through the same redaction as a task's title (`sanitizeLine`: one line, anything that looks like a path, a
 * key or an email replaced by "…") and at most 120 characters. The folder is the GitHub `owner/name` the session
 * recorded for its folder, or else that folder's own name: never a path.
 *
 * Never sent: any other text of a chat — the rest of the first prompt, any later prompt, a reply, a tool call or its
 * output, code, a diff, a path. The reader below does not even keep them: it reads a session file for counts, times,
 * the name, the first prompt's first line, the model and the remote, and lets the rest go as it reads.
 *
 * Top-level chats only, active in the last 14 days, newest first, at most 100. A subagent's session is plumbing inside a
 * chat; `childCount` says how many ran in the window, and nothing else about them is sent.
 *
 * relayevals.com's schema is closed, so the block is an extension (`SESSIONS_EXTENSION`, in `extensions.ts`'s list): a
 * site that does not take it yet gets the rest of the snapshot, and is offered the block again an hour later.
 */

import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@relay/ai";
import { parseGitHubRemote } from "@relay/supervisor";
import type { LiveSession } from "../../panel/fleet.js";
import { contentText, readSessionRecords, SESSION_LARGE_RECORD_BYTES, sniffRecord } from "../../panel/sessions-view.js";
import { mapLimited } from "../../panel/state.js";
import { claudePlanOverheadUsage } from "../claude-plan/overhead.js";
import { getSessionArtifactPathForFile } from "../session-manager.js";
import { type ChatWaitEvidence, chatStatus, type FleetChatStatus } from "./chat-status.js";
import type { SnapshotExtension } from "./extensions.js";
import { type FleetSnapshot, redactedText, sanitizeLine } from "./snapshot.js";

export const SESSION_LIMITS = {
	items: 100,
	id: 64,
	title: 120,
	folder: 80,
	model: 80,
	windowMs: 14 * 24 * 60 * 60 * 1000,
} as const;

export interface FleetChat {
	/** The session's id, as its file is named: what `relay panel` opens at `/sessions/<id>`. */
	id: string;
	title: string;
	folder: string;
	/** `provider/id`, or null when the chat never named a model. */
	model: string | null;
	status: FleetChatStatus;
	costUsd: number;
	/** The person's prompts so far. */
	turns: number;
	startedAt: string;
	lastActiveAt: string;
	archived: boolean;
}

export interface FleetSessions {
	items: FleetChat[];
	/** How many subagent sessions the listed window's chats ran. */
	childCount?: number;
}

/** A session file's name before `.jsonl`, as the panel opens it, and as short as the site takes. */
const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const JSONL = ".jsonl";
const UNTITLED = "Untitled chat";
/** The most of a first line kept before it is redacted and cut; what follows is never read into a title. */
const MAX_FIRST_LINE_CHARS = 16_384;
/** A file's summary is read whole again this often, in case it was rewritten rather than appended to. */
const REREAD_MS = 10 * 60 * 1000;
const STAT_AT_ONCE = 16;
const READ_AT_ONCE = 4;
/** The subagent folders the harness makes (`sub-` and eight hex digits), how deep and how many are walked. */
const SUBAGENT_FOLDER = /^sub-[0-9a-f]{8}$/u;
const SUBAGENT_DEPTH = 8;
const SUBAGENT_FOLDERS = 2_000;

/** What one session file says, as far as the chat list goes. Nothing a chat said is kept but its first line. */
export interface ChatRecord {
	/** The header's session id. */
	sessionId: string;
	cwd: string;
	/** The `origin` remote the session recorded for its folder, as written. */
	remote?: string;
	subagent: boolean;
	name?: string;
	archived: boolean;
	model?: string;
	/** The first line of the first prompt that has one, as written, at most MAX_FIRST_LINE_CHARS. */
	firstLine?: string;
	turns: number;
	messages: number;
	costUsd: number;
	createdAt?: number;
	startedAt?: number;
	lastActiveAt?: number;
	/**
	 * What the last message shows the agent waiting on: a question it ended its reply with, or an error that stopped the
	 * turn. Any later message (a prompt, a tool's result) clears it. Never the text itself.
	 */
	waiting?: ChatWaitEvidence;
}

interface Held {
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
	/** The byte after the last whole record read. */
	next: number;
	readAt: number;
	/** Undefined when the file is not a session. */
	record: ChatRecord | undefined;
}

/**
 * Each session file's record, kept across syncs. Session files are appended to, so a file that grew is read on from
 * where the last read stopped, and one that did not change is not read at all. A file that shrank, was replaced, or was
 * last read whole ten minutes ago is read again from the start.
 */
export class ChatFiles {
	private readonly held = new Map<string, Held>();

	constructor(private readonly now: () => number = Date.now) {}

	async read(file: string): Promise<ChatRecord | undefined> {
		let handle: FileHandle;
		try {
			// Never through a link: the folder is the person's own, and a link in it leads somewhere else.
			const before = await lstat(file);
			if (!before.isFile()) return undefined;
			handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		} catch {
			this.held.delete(file);
			return undefined;
		}
		try {
			const info = await handle.stat();
			const kept = this.held.get(file);
			if (kept && sameFile(kept, info) && kept.size === info.size && kept.mtimeMs === info.mtimeMs) {
				return kept.record;
			}
			const now = this.now();
			const goOn =
				kept?.record !== undefined &&
				sameFile(kept, info) &&
				info.size >= kept.next &&
				now - kept.readAt < REREAD_MS &&
				(kept.next === 0 || (await byteAt(handle, kept.next - 1)) === 0x0a);
			const record = goOn && kept.record ? { ...kept.record } : undefined;
			const read = await readChat(handle, goOn && kept ? kept.next : 0, info.size, record);
			this.held.set(file, {
				dev: info.dev,
				ino: info.ino,
				size: info.size,
				mtimeMs: info.mtimeMs,
				next: read.next,
				readAt: goOn && kept ? kept.readAt : now,
				record: read.record,
			});
			return read.record;
		} catch {
			return undefined;
		} finally {
			await handle.close();
		}
	}

	/** Forgets the files not in `files`, so a deleted session's record does not stay. */
	keepOnly(files: ReadonlySet<string>): void {
		for (const file of this.held.keys()) {
			if (!files.has(file)) this.held.delete(file);
		}
	}

	/** How many it keeps; for tests. */
	get size(): number {
		return this.held.size;
	}
}

function sameFile(kept: Held, info: Stats): boolean {
	return kept.dev === info.dev && kept.ino === info.ino;
}

async function byteAt(handle: FileHandle, position: number): Promise<number | undefined> {
	const buffer = Buffer.alloc(1);
	const { bytesRead } = await handle.read(buffer, 0, 1, position);
	return bytesRead === 1 ? buffer[0] : undefined;
}

/** Reads records from `from` on, adding to `record` (which starts empty at byte 0). */
async function readChat(
	handle: FileHandle,
	from: number,
	size: number,
	start: ChatRecord | undefined,
): Promise<{ next: number; record: ChatRecord | undefined }> {
	let record = start;
	let notASession = false;
	const { next } = await readSessionRecords(handle, from, size, (line, bytes) => {
		if (bytes > SESSION_LARGE_RECORD_BYTES) {
			if (record) addLarge(record, line);
			return true;
		}
		const entry = parse(line);
		if (!entry) return true;
		if (!record) {
			// A session file starts with its header; one that does not is not a session.
			if (entry.type !== "session" || typeof entry.id !== "string") {
				notASession = true;
				return false;
			}
			record = headerRecord(entry);
			return true;
		}
		addEntry(record, entry);
		return true;
	});
	return { next, record: notASession ? undefined : record };
}

function headerRecord(entry: Record<string, unknown>): ChatRecord {
	const createdAt = timeOf(entry.timestamp);
	const remote = remoteOf(entry.git);
	return {
		sessionId: text(entry.id),
		cwd: text(entry.cwd),
		...(remote ? { remote } : {}),
		subagent: (typeof entry.rlmDepth === "number" ? entry.rlmDepth : 0) > 0,
		archived: false,
		turns: 0,
		messages: 0,
		costUsd: 0,
		...(createdAt === undefined ? {} : { createdAt }),
	};
}

function addEntry(record: ChatRecord, entry: Record<string, unknown>): void {
	switch (entry.type) {
		case "session_info": {
			const name = text(entry.name).trim();
			record.name = name || undefined;
			return;
		}
		case "session_state": {
			const state = isObject(entry.state) ? text(entry.state.status) : "";
			record.archived = state === "archived";
			return;
		}
		case "git_state": {
			const remote = remoteOf(entry.git);
			if (remote) record.remote = remote;
			return;
		}
		case "model_change": {
			const id = text(entry.modelId);
			if (id) record.model = joinModel(text(entry.provider), id);
			return;
		}
		case "message": {
			if (!isObject(entry.message)) return;
			const message = entry.message;
			record.messages++;
			const role = text(message.role);
			if (role === "user") {
				record.turns++;
				if (record.firstLine === undefined) {
					const line = firstLineOf(contentText(message.content).text);
					if (line) record.firstLine = line;
				}
			} else if (role === "assistant") {
				if (text(message.model)) record.model = joinModel(text(message.provider), text(message.model));
				record.costUsd += replyCost(message);
			}
			if (ACTIVITY_ROLES.has(role)) record.waiting = role === "assistant" ? waitingOn(message) : undefined;
			if (ACTIVITY_ROLES.has(role)) active(record, timeOf(entry.timestamp));
			return;
		}
		default:
			// A status, a label, a thinking level, the queue's records: bookkeeping, and never activity.
			return;
	}
}

/**
 * What a reply that ends a turn leaves its person: an error that stopped it, or a question as its last words. A reply
 * that calls a tool has not ended its turn, and one stopped by the person (aborted) waits on nothing.
 */
function waitingOn(message: Record<string, unknown>): ChatWaitEvidence | undefined {
	const stop = text(message.stopReason);
	if (stop === "error") return "error";
	if (stop !== "stop" && stop !== "length") return undefined;
	const blocks = Array.isArray(message.content) ? message.content : [];
	const last = [...blocks]
		.reverse()
		.find((block) => isObject(block) && block.type === "text" && text(block.text).trim().length > 0);
	const words = isObject(last) ? text(last.text).trim() : "";
	// The last sentence is a question: it ends with "?", maybe inside closing quotes, brackets or markdown emphasis.
	return /\?[\s"'`)\]*_]*$/u.test(words) ? "question" : undefined;
}

/** The messages that are activity: a prompt, a reply, a tool's result, a command a person ran. */
const ACTIVITY_ROLES: ReadonlySet<string> = new Set(["user", "assistant", "toolResult", "bashExecution"]);

/** A record too big to read: a prompt still counts, and its first line is read from the bytes kept. */
function addLarge(record: ChatRecord, line: Buffer): void {
	const sniffed = sniffRecord(line);
	if (sniffed.type !== "message") return;
	record.messages++;
	if (sniffed.role === "user") {
		record.turns++;
		if (record.firstLine === undefined) {
			const preview = previewText(line);
			if (preview) record.firstLine = preview;
		}
	}
	if (sniffed.role && ACTIVITY_ROLES.has(sniffed.role)) {
		active(record, sniffed.at);
		// Too big to read for what it waits on: no evidence, so no "needs you".
		record.waiting = undefined;
	}
}

function active(record: ChatRecord, at: number | undefined): void {
	if (at === undefined) return;
	record.startedAt = record.startedAt === undefined ? at : Math.min(record.startedAt, at);
	record.lastActiveAt = record.lastActiveAt === undefined ? at : Math.max(record.lastActiveAt, at);
}

/** What a reply cost, as the TUI's session stats count it: its usage, and Claude Code's own use beside it. */
function replyCost(message: Record<string, unknown>): number {
	let total = 0;
	const usage = isObject(message.usage) ? message.usage : undefined;
	const cost = usage && isObject(usage.cost) ? usage.cost.total : undefined;
	if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
	const overhead = claudePlanOverheadUsage(message as Pick<AssistantMessage, "diagnostics">)?.cost.total;
	if (typeof overhead === "number" && Number.isFinite(overhead)) total += overhead;
	return total;
}

/**
 * The first line of a text that has anything on it, at most MAX_FIRST_LINE_CHARS. A longer line is cut at a space,
 * so no word, and so no key, is kept in part.
 */
export function firstLineOf(value: string): string {
	const line = value.split(/\r\n|\r|\n|\u2028|\u2029/u).find((part) => part.trim()) ?? "";
	const trimmed = line.trim();
	if (trimmed.length <= MAX_FIRST_LINE_CHARS) return trimmed;
	const cut = trimmed.slice(0, MAX_FIRST_LINE_CHARS);
	const space = cut.search(/\s\S*$/u);
	return space > 0 ? cut.slice(0, space) : "";
}

/** The start of a prompt too big to read, from its first bytes: its text up to where they end, whole words only. */
function previewText(line: Buffer): string {
	const head = line.subarray(0, 4096).toString("utf8");
	const match = /"(?:content|text)"\s*:\s*"((?:[^"\\]|\\.)*)("?)/u.exec(head);
	if (!match) return "";
	const [, body = "", closed] = match;
	let value: string;
	try {
		value = JSON.parse(`"${body.replace(/\\(?:u[0-9A-Fa-f]{0,3})?$/u, "")}"`) as string;
	} catch {
		return "";
	}
	const first = value.split(/\r\n|\r|\n|\u2028|\u2029/u).find((part) => part.trim()) ?? "";
	// The bytes ran out inside the first line: its last word may be cut, so it goes.
	const whole = closed === '"' || value.indexOf(first) + first.length < value.length;
	return firstLineOf(whole ? first : first.replace(/\s*\S*$/u, ""));
}

function remoteOf(git: unknown): string | undefined {
	return isObject(git) && typeof git.repoUrl === "string" && git.repoUrl ? git.repoUrl : undefined;
}

// THE BLOCK

export interface FleetSessionsInput {
	/** The folder `relay` saves chats in (`getSessionsDir`). */
	folder: string;
	/** What the daemons hold now; a chat none of them holds is closed. */
	live: readonly LiveSession[];
	files: ChatFiles;
	now: number;
}

/**
 * The chats active in the last 14 days, newest first, at most 100, each as titles and numbers, and how many subagent
 * sessions they ran. A file that cannot be read is left out, never guessed at.
 */
export async function readFleetSessions(input: FleetSessionsInput): Promise<FleetSessions> {
	const since = input.now - SESSION_LIMITS.windowMs;
	const entries = await readdir(input.folder, { withFileTypes: true }).catch(() => []);
	const candidates = entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(JSONL))
		.map((entry) => ({ id: entry.name.slice(0, -JSONL.length), file: join(input.folder, entry.name) }))
		.filter((candidate) => CHAT_ID.test(candidate.id));
	// A file not written to in the window holds no activity in it.
	const recent = (
		await mapLimited(candidates, STAT_AT_ONCE, async (candidate) => {
			const info = await lstat(candidate.file).catch(() => undefined);
			return info?.isFile() && info.mtimeMs >= since ? candidate : undefined;
		})
	).filter((candidate): candidate is { id: string; file: string } => candidate !== undefined);
	input.files.keepOnly(new Set(recent.map((candidate) => candidate.file)));
	const live = new Map<string, LiveSession>();
	for (const session of input.live) {
		if (session.subagent) continue;
		const known = live.get(session.sessionId);
		// Two daemons that both answer for one chat: the busier word wins.
		if (!known || RANK[chatStatus(session)] < RANK[chatStatus(known)]) live.set(session.sessionId, session);
	}
	const read = await mapLimited(recent, READ_AT_ONCE, async (candidate) => ({
		...candidate,
		record: await input.files.read(candidate.file),
	}));
	const chats: Array<{ chat: FleetChat; at: number; file: string }> = [];
	for (const { id, file, record } of read) {
		// A draft (no message yet) is not a chat, and a subagent's session is part of one.
		if (!record || record.subagent || record.messages === 0) continue;
		const held = live.get(record.sessionId) ?? live.get(id);
		const lastActiveAt = Math.max(record.lastActiveAt ?? 0, held?.lastActivityAt ?? 0);
		if (lastActiveAt < since) continue;
		const startedAt = record.startedAt ?? record.createdAt ?? lastActiveAt;
		chats.push({
			at: lastActiveAt,
			file,
			chat: {
				id,
				title: chatTitle(record),
				folder: chatFolder(record),
				model: chatModel(held?.model ?? record.model),
				status: chatStatus(held, record.waiting),
				costUsd: money(record.costUsd),
				turns: record.turns,
				startedAt: new Date(Math.min(startedAt, lastActiveAt)).toISOString(),
				lastActiveAt: new Date(lastActiveAt).toISOString(),
				archived: record.archived,
			},
		});
	}
	chats.sort((left, right) => right.at - left.at || (left.chat.id < right.chat.id ? -1 : 1));
	const childCount = await countSubagents(
		chats.map((entry) => entry.file),
		since,
	);
	return {
		items: chats.slice(0, SESSION_LIMITS.items).map((entry) => entry.chat),
		...(childCount > 0 ? { childCount } : {}),
	};
}

const RANK: Record<FleetChatStatus, number> = { working: 0, needs_you: 1, idle: 2, closed: 3 };

/** The chat's name, or else its first prompt's first line, as a task's title leaves the machine. */
export function chatTitle(record: Pick<ChatRecord, "name" | "firstLine">): string {
	const title = sanitizeLine(record.name ?? record.firstLine ?? "", SESSION_LIMITS.title);
	return title || UNTITLED;
}

/**
 * The GitHub `owner/name` of the folder the chat worked in, from the remote its session recorded, or else the folder's
 * own name. Never a path: a name has no separator, and the home folder is `~`.
 */
export function chatFolder(record: Pick<ChatRecord, "cwd" | "remote">): string {
	const github = record.remote ? parseGitHubRemote(record.remote) : undefined;
	if (github) return clip(`${github.owner}/${github.name}`, SESSION_LIMITS.folder);
	const cwd = record.cwd.replace(/[\\/]+$/u, "");
	if (!cwd) return record.cwd ? "/" : "unknown";
	if (cwd === homedir().replace(/[\\/]+$/u, "")) return "~";
	// A folder's name is not a path, so it is not cut up like one; a key or an email in it still goes.
	return redactedText(cwd.split(/[\\/]/u).pop() ?? "", SESSION_LIMITS.folder) || "unknown";
}

function chatModel(model: string | undefined): string | null {
	return (model && redactedText(model, SESSION_LIMITS.model)) || null;
}

/**
 * Subagent sessions the chats ran in the window: each `sub-…` folder under a chat's, at most eight deep, whose session
 * file was written in the window. At most SUBAGENT_FOLDERS are looked at; past that the count stops.
 */
async function countSubagents(files: readonly string[], since: number): Promise<number> {
	let count = 0;
	let seen = 0;
	const pending: Array<{ folder: string; depth: number }> = files.map((file) => ({
		folder: getSessionArtifactPathForFile(file),
		depth: 0,
	}));
	while (pending.length > 0 && seen < SUBAGENT_FOLDERS) {
		const { folder, depth } = pending.pop() as { folder: string; depth: number };
		const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
		let recent = false;
		for (const entry of entries) {
			if (entry.isDirectory() && SUBAGENT_FOLDER.test(entry.name) && depth < SUBAGENT_DEPTH) {
				pending.push({ folder: join(folder, entry.name), depth: depth + 1 });
			} else if (depth > 0 && !recent && entry.isFile() && entry.name.endsWith(JSONL)) {
				recent = ((await lstat(join(folder, entry.name)).catch(() => undefined))?.mtimeMs ?? 0) >= since;
			}
		}
		if (depth > 0) {
			seen++;
			if (recent) count++;
		}
	}
	return count;
}

/** The block as an extension (PRO-05): a site that does not know `sessions` yet is sent the snapshot without it. */
export const SESSIONS_EXTENSION: SnapshotExtension = {
	name: "sessions",
	fields: ["sessions"],
	strip(snapshot: FleetSnapshot): void {
		delete snapshot.sessions;
	},
};

function clip(value: string, max: number): string {
	if (value.length <= max) return value;
	let cut = value.slice(0, max - 1);
	if (/[\ud800-\udbff]$/u.test(cut)) cut = cut.slice(0, -1);
	return `${cut}…`;
}

/** Dollars, to the millionth: a sum of replies' costs carries float noise no page shows. */
function money(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.round(value * 1e6) / 1e6) : 0;
}

function timeOf(value: unknown): number | undefined {
	const at = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
}

function joinModel(provider: string, model: string): string {
	return provider ? `${provider}/${model}` : model;
}

function parse(line: Buffer): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line.toString("utf8"));
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}
