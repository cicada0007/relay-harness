import { spawnSync } from "node:child_process";
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { getSessionsDir } from "../config.js";
import { claudePlanSessionIdsIn } from "./claude-plan/conversation-events.js";
import { getSessionArtifactPathForFile } from "./session-manager.js";

export type DeleteSessionFileResult = { ok: true; method: "trash" | "unlink" } | { ok: false; error: string };

export interface DeleteSessionFileOptions {
	afterFileRemoved?: () => void;
	/** Removes the Claude Code transcripts the session used; defaults to claude-plan/cleanup.ts (tests replace it). */
	deleteClaudePlanTranscripts?: (sdkSessionIds: string[]) => Promise<unknown>;
	/** Where other sessions that may share a transcript live; defaults to the sessions root (getSessionsDir()). */
	sessionsRoot?: string;
}

/**
 * Permanently remove a session's artifact directory (durable schedule state,
 * kernel snapshot, RLM scratch files, …), which lives at
 * `<dirname(sessionDir)>/session-artifacts/<id>`.
 * Only invoked on delete, never on deactivation.
 */
export async function deleteSessionArtifacts(sessionPath: string): Promise<void> {
	// A degenerate name (".jsonl") would resolve to the artifacts root itself.
	if (!basename(sessionPath).replace(/\.jsonl$/, "")) return;
	await rm(getSessionArtifactPathForFile(sessionPath), { recursive: true, force: true });
}

/** Remove the session `.jsonl`, trying the `trash` CLI first, then falling back to unlink. */
async function removeSessionFile(sessionPath: string): Promise<DeleteSessionFileResult> {
	const trashArgs = sessionPath.startsWith("-") ? ["--", sessionPath] : [sessionPath];
	const trashResult = spawnSync("trash", trashArgs, { encoding: "utf-8" });

	const getTrashErrorHint = (): string | null => {
		const parts: string[] = [];
		if (trashResult.error) {
			parts.push(trashResult.error.message);
		}
		const stderr = trashResult.stderr?.trim();
		if (stderr) {
			parts.push(stderr.split("\n")[0] ?? stderr);
		}
		if (parts.length === 0) return null;
		return `trash: ${parts.join(" - ").slice(0, 200)}`;
	};

	if (trashResult.status === 0 || !existsSync(sessionPath)) {
		return { ok: true, method: "trash" };
	}

	try {
		await unlink(sessionPath);
		return { ok: true, method: "unlink" };
	} catch (err) {
		const unlinkError = err instanceof Error ? err.message : String(err);
		const trashErrorHint = getTrashErrorHint();
		const error = trashErrorHint ? `${unlinkError} (${trashErrorHint})` : unlinkError;
		return { ok: false, error };
	}
}

/** The Claude Code session ids a session file names (none for sessions that never used the Claude plan route). */
function claudePlanTranscriptsOf(sessionPath: string): string[] {
	try {
		const text = readFileSync(sessionPath, "utf8");
		return text.includes('"sdkSessionId"') ? claudePlanSessionIdsIn(text) : [];
	} catch {
		return [];
	}
}

/** How deep the search for other session files goes under a folder (per-cwd folders, child-session folders). */
const SESSION_SEARCH_DEPTH = 4;

/** Every `.jsonl` under `dir`, `depth` levels down at most; symbolic links are not followed. */
function sessionFilesUnder(dir: string, depth: number, into: Set<string>): void {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isFile() && entry.name.endsWith(".jsonl")) into.add(resolve(path));
		else if (entry.isDirectory() && depth > 0) sessionFilesUnder(path, depth - 1, into);
	}
}

/**
 * Which of `ids` another session file still names: in the deleted session's own folder and anywhere under the sessions
 * root (every cwd's folder). A `/fork` copy, in this folder or another cwd's, carries the same providerState and
 * resumes those transcripts; deleting them would make it reseed.
 */
function claudePlanTranscriptsReferencedElsewhere(
	sessionPath: string,
	ids: readonly string[],
	sessionsRoot: string,
): Set<string> {
	const files = new Set<string>();
	sessionFilesUnder(dirname(sessionPath), 0, files);
	sessionFilesUnder(sessionsRoot, SESSION_SEARCH_DEPTH, files);
	files.delete(resolve(sessionPath));
	const stillUsed = new Set<string>();
	for (const file of files) {
		if (stillUsed.size === ids.length) break;
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const id of ids) if (text.includes(id)) stillUsed.add(id);
	}
	return stillUsed;
}

/**
 * Delete a session file, trying the `trash` CLI first, then falling back to unlink.
 * Also permanently removes the session's artifact directory, but only
 * once the session file itself is gone — otherwise a failed delete would orphan a
 * session whose kernel snapshot has already been destroyed.
 */
export async function deleteSessionFile(
	sessionPath: string,
	options: DeleteSessionFileOptions = {},
): Promise<DeleteSessionFileResult> {
	const claudeTranscripts = claudePlanTranscriptsOf(sessionPath);
	const result = await removeSessionFile(sessionPath);
	if (result.ok) {
		options.afterFileRemoved?.();
		await deleteSessionArtifacts(sessionPath);
		// The Claude Code transcripts the session used on the Claude plan route go with it (best effort), except those
		// another session (a fork, in any cwd's folder) still resumes.
		const stillUsed =
			claudeTranscripts.length > 0
				? claudePlanTranscriptsReferencedElsewhere(
						sessionPath,
						claudeTranscripts,
						options.sessionsRoot ?? getSessionsDir(),
					)
				: new Set<string>();
		const removable = claudeTranscripts.filter((id) => !stillUsed.has(id));
		if (removable.length > 0) {
			const remove =
				options.deleteClaudePlanTranscripts ??
				(async (ids: string[]) => (await import("./claude-plan/cleanup.js")).deleteClaudePlanTranscripts(ids));
			await remove(removable).catch(() => undefined);
		}
	}
	return result;
}
