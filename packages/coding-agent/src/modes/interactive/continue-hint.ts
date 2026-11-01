import { resolve } from "node:path";
import { findMostRecentSessionForCwd, readSessionInfo, type SessionInfo } from "../../core/session-manager.js";

/** How recent the last session in a folder must be for a new chat there to offer it. */
export const CONTINUE_HINT_WINDOW_MS = 12 * 60 * 60 * 1000;
const TITLE_MAX_CHARS = 48;

/**
 * The folder's most recent top-level session with messages, when its last activity was within the window, it is not
 * archived and it is not the chat being opened. Undefined otherwise, and on any read error: the hint is a convenience,
 * never a failure.
 */
export async function findSessionToContinue(options: {
	sessionDir: string;
	cwd: string;
	currentSessionFile?: string;
	now?: number;
}): Promise<SessionInfo | undefined> {
	try {
		const path = findMostRecentSessionForCwd(options.sessionDir, options.cwd, { topLevelOnly: true });
		if (!path) return undefined;
		if (options.currentSessionFile && resolve(path) === resolve(options.currentSessionFile)) return undefined;
		const info = await readSessionInfo(path);
		// An archived session is one the person put away; the agents view does not list it either.
		if (!info || info.messageCount === 0 || info.state?.status === "archived") return undefined;
		if ((options.now ?? Date.now()) - info.modified.getTime() > CONTINUE_HINT_WINDOW_MS) return undefined;
		return info;
	} catch {
		return undefined;
	}
}

/** One line for an empty chat: what the folder's last session was, and the key that leads back to it. */
export function formatContinueHint(info: Pick<SessionInfo, "name" | "firstMessage">): string {
	const raw = (info.name?.trim() || info.firstMessage).replace(/\s+/g, " ").trim() || "your last session";
	const title = raw.length > TITLE_MAX_CHARS ? `${raw.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : raw;
	return `Continue “${title}” (←)`;
}

/** "2h ago", "5 min ago", "just now": how long since a chat's last activity. */
export function agoWords(ms: number): string {
	const minutes = Math.floor(Math.max(0, ms) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.floor(hours / 24)} days ago`;
}

/**
 * Added 1 Nov 2026 (developer-grade round): reopening Relay in a folder says where you left off, under the header,
 * while the new chat is empty: "Last chat here: “add rate limiting to upload” · 2h ago · /resume picks it up".
 */
export function formatLastChat(info: Pick<SessionInfo, "name" | "firstMessage" | "modified">, now: number): string {
	const raw = (info.name?.trim() || info.firstMessage).replace(/\s+/g, " ").trim() || "your last chat";
	const title = raw.length > TITLE_MAX_CHARS ? `${raw.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : raw;
	return `Last chat here: “${title}” · ${agoWords(now - info.modified.getTime())} · /resume picks it up`;
}
