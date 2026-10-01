import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { claudePlanSessionIdsIn } from "./claude-plan/conversation-events.js";
import { getSessionArtifactPathForFile } from "./session-manager.js";

export type DeleteSessionFileResult = { ok: true; method: "trash" | "unlink" } | { ok: false; error: string };

export interface DeleteSessionFileOptions {
	afterFileRemoved?: () => void;
	/** Removes the Claude Code transcripts the session used; defaults to claude-plan/cleanup.ts (tests replace it). */
	deleteClaudePlanTranscripts?: (sdkSessionIds: string[]) => Promise<unknown>;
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

/**
 * The Claude Code session ids the other session files in the same folder still name. A `/fork` copy (or any session
 * forked from this one) carries the same providerState, so it resumes those transcripts; deleting them would make it
 * reseed.
 */
function claudePlanTranscriptsReferencedElsewhere(sessionPath: string): Set<string> {
	const ids = new Set<string>();
	const dir = dirname(sessionPath);
	const own = resolve(sessionPath);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return ids;
	}
	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		const path = join(dir, name);
		if (resolve(path) === own) continue;
		for (const id of claudePlanTranscriptsOf(path)) ids.add(id);
	}
	return ids;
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
		// another session in the same folder (a fork) still resumes.
		const stillUsed =
			claudeTranscripts.length > 0 ? claudePlanTranscriptsReferencedElsewhere(sessionPath) : new Set();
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
