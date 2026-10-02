import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ImageContent } from "@relay/ai";
import type { EditorPasteSnapshot } from "@relay/tui";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";

export interface PromptStash {
	text: string;
	expandedText?: string;
	pasteSnapshot?: EditorPasteSnapshot;
	images?: readonly (readonly [number, ImageContent])[];
	restoreOnOpen?: boolean;
}

export interface PromptStashState {
	stash?: PromptStash;
	queuedStashes?: PromptStash[];
}

/** What is written for one session: the unsent editor text and the stashed drafts, with their pasted images. */
export interface PromptDraftSnapshot {
	editor?: PromptStash;
	state: PromptStashState;
	cwd?: string;
	/** The session's file, which does not exist yet for a chat that never sent a prompt. */
	sessionFile?: string;
}

interface PromptDraftFile {
	version: 1;
	sessionId: string;
	savedAt: string;
	/** The Relay process that wrote it: a draft another open Relay is still editing is not taken over. */
	pid?: number;
	cwd?: string;
	sessionFile?: string;
	editor?: PromptStash;
	stash?: PromptStash;
	queuedStashes?: PromptStash[];
}

function isPromptStash(value: unknown): value is PromptStash {
	return typeof value === "object" && value !== null && typeof (value as { text?: unknown }).text === "string";
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function draftFileName(sessionId: string): string {
	const safe = /^[A-Za-z0-9._-]{1,128}$/.test(sessionId) && !sessionId.startsWith(".");
	return `${safe ? sessionId : createHash("sha256").update(sessionId).digest("hex")}.json`;
}

/** Restores the editor text first, ahead of any stashed draft, as returning from the agents view does. */
function stateFromFile(file: PromptDraftFile): PromptStashState {
	const ordered = [
		...(file.editor ? [{ ...file.editor, restoreOnOpen: true }] : []),
		...(file.stash ? [file.stash] : []),
		...(file.queuedStashes ?? []),
	];
	const stash = ordered.shift();
	return {
		...(stash ? { stash } : {}),
		...(ordered.length > 0 ? { queuedStashes: ordered } : {}),
	};
}

/**
 * Unsent prompts on disk, one owner-only file per session under the agent directory, so a crash, a closed terminal, a
 * quit or an update restart does not lose what was typed. Written atomically; removed once nothing is left unsent.
 */
export class PromptDraftFiles {
	constructor(private readonly dir: string) {}

	private pathFor(sessionId: string): string {
		return join(this.dir, draftFileName(sessionId));
	}

	private read(path: string): PromptDraftFile | undefined {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PromptDraftFile>;
			if (parsed.version !== 1 || typeof parsed.sessionId !== "string") return undefined;
			return {
				version: 1,
				sessionId: parsed.sessionId,
				savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : new Date(0).toISOString(),
				...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
				...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
				...(typeof parsed.sessionFile === "string" ? { sessionFile: parsed.sessionFile } : {}),
				...(isPromptStash(parsed.editor) ? { editor: parsed.editor } : {}),
				...(isPromptStash(parsed.stash) ? { stash: parsed.stash } : {}),
				...(Array.isArray(parsed.queuedStashes)
					? { queuedStashes: parsed.queuedStashes.filter(isPromptStash) }
					: {}),
			};
		} catch {
			return undefined;
		}
	}

	load(sessionId: string): PromptStashState | undefined {
		const file = this.read(this.pathFor(sessionId));
		return file && file.sessionId === sessionId ? stateFromFile(file) : undefined;
	}

	save(sessionId: string, snapshot: PromptDraftSnapshot): void {
		const path = this.pathFor(sessionId);
		const editor = snapshot.editor?.text.trim() ? { ...snapshot.editor, restoreOnOpen: undefined } : undefined;
		const { stash, queuedStashes } = snapshot.state;
		if (!editor && !stash && (queuedStashes?.length ?? 0) === 0) {
			rmSync(path, { force: true });
			return;
		}
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const file: PromptDraftFile = {
			version: 1,
			sessionId,
			savedAt: new Date().toISOString(),
			pid: process.pid,
			...(snapshot.cwd ? { cwd: snapshot.cwd } : {}),
			...(snapshot.sessionFile ? { sessionFile: snapshot.sessionFile } : {}),
			...(editor ? { editor } : {}),
			...(stash ? { stash } : {}),
			...(queuedStashes && queuedStashes.length > 0 ? { queuedStashes } : {}),
		};
		writeFileAtomicSync(path, JSON.stringify(file));
	}

	clear(sessionId: string): void {
		rmSync(this.pathFor(sessionId), { force: true });
	}

	/**
	 * The newest unsent draft typed in a new chat in `cwd` that never sent a prompt, so it has no session to reopen.
	 * It is moved to `sessionId`: the next new chat in that folder picks it up.
	 */
	adoptOrphan(sessionId: string, cwd: string): PromptStashState | undefined {
		let names: string[];
		try {
			names = readdirSync(this.dir).filter((name) => name.endsWith(".json"));
		} catch {
			return undefined;
		}
		let newest: { path: string; file: PromptDraftFile } | undefined;
		for (const name of names) {
			const path = join(this.dir, name);
			const file = this.read(path);
			if (!file || file.sessionId === sessionId || file.cwd !== cwd) continue;
			if (file.sessionFile && existsSync(file.sessionFile)) continue;
			if (file.pid !== undefined && file.pid !== process.pid && isProcessAlive(file.pid)) continue;
			if (!newest || file.savedAt > newest.file.savedAt) newest = { path, file };
		}
		if (!newest) return undefined;
		const state = stateFromFile(newest.file);
		this.save(sessionId, { state, cwd });
		rmSync(newest.path, { force: true });
		return state;
	}
}

export class ClientPromptStashStore {
	private readonly states = new Map<string, PromptStashState>();

	/** With `drafts`, unsent prompts also live on disk and come back when the session opens in a later process. */
	constructor(private readonly drafts?: PromptDraftFiles) {}

	get persistsDrafts(): boolean {
		return this.drafts !== undefined;
	}

	forSession(sessionId: string): PromptStashState {
		let state = this.states.get(sessionId);
		if (!state) {
			state = this.loadDraft(sessionId) ?? {};
			this.states.set(sessionId, state);
		}
		return state;
	}

	private loadDraft(sessionId: string): PromptStashState | undefined {
		try {
			return this.drafts?.load(sessionId);
		} catch {
			return undefined;
		}
	}

	/** Writes the session's unsent prompts now. A failed write keeps them in memory, as before. */
	saveDraft(sessionId: string, snapshot: PromptDraftSnapshot): void {
		try {
			this.drafts?.save(sessionId, snapshot);
		} catch {
			// Disk full or read-only: the draft stays in this process, which is all there was before drafts were saved.
		}
	}

	/** Moves an unsent draft left in a never-used chat in `cwd` into this session, replacing its empty state. */
	adoptOrphanDraft(sessionId: string, cwd: string): PromptStashState | undefined {
		let adopted: PromptStashState | undefined;
		try {
			adopted = this.drafts?.adoptOrphan(sessionId, cwd);
		} catch {
			return undefined;
		}
		if (!adopted) return undefined;
		const state = this.forSession(sessionId);
		state.stash = adopted.stash;
		state.queuedStashes = adopted.queuedStashes;
		return state;
	}

	release(sessionId: string, state: PromptStashState): void {
		if (
			state.stash === undefined &&
			(state.queuedStashes?.length ?? 0) === 0 &&
			this.states.get(sessionId) === state
		) {
			this.states.delete(sessionId);
		}
	}
}
