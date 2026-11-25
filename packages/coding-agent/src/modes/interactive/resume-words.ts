/**
 * Coming back to a saved chat (TUI craft spec §3.9 and product call 2, 25 Nov 2026).
 *
 * - **Success**: "Back in “Fix the flaky upload test”, from 2h ago." in place of "Resumed session".
 * - **A chat that cannot be opened never quits Relay.** It printed "Failed to resume session: <raw error>" and exited.
 *   Now a fresh chat opens in the same folder, the error goes to the log only, and the old chat is kept: left where it
 *   is (and so still in /resume) when its file reads as a chat, or, when the file itself is unreadable, renamed beside
 *   itself to `<name>.jsonl.broken`, which /resume no longer offers, so picking it cannot fail the same way again.
 */

import { existsSync, renameSync } from "node:fs";
import { loadEntriesFromFile, readSessionInfo, type SessionInfo } from "../../core/session-manager.js";
import { ago } from "./components/command-set.js";

/** The longest chat title the line quotes. */
const TITLE_MAX = 60;

/** A saved chat's title and time, read before it is opened (opening can write to it); null when it cannot be read. */
export async function savedChatInfo(path: string): Promise<SessionInfo | null> {
	return readSessionInfo(path).catch(() => null);
}

/** "Back in “Fix the flaky upload test”, from 2h ago." */
export function backInWords(info: Pick<SessionInfo, "name" | "firstMessage" | "modified"> | null, now: number): string {
	const raw = (info?.name?.trim() || info?.firstMessage?.trim() || "").replace(/\s+/gu, " ");
	const title = raw.length > TITLE_MAX ? `${raw.slice(0, TITLE_MAX - 1)}…` : raw;
	const when = info?.modified ? `, from ${ago(info.modified.getTime(), now)}` : "";
	return title ? `Back in “${title}”${when}.` : `Back in your chat${when}.`;
}

/** Whether a session file reads as a chat: it parses, and it has its header. */
function readsAsChat(path: string): boolean {
	try {
		return loadEntriesFromFile(path).some((entry) => entry.type === "session");
	} catch {
		return false;
	}
}

/**
 * Keeps a chat that could not be opened out of the way when its file is the problem: renamed beside itself to
 * `<name>.broken` (a number added if that is taken). Returns the new path, or undefined when the file was left where it
 * is: it reads as a chat (the trouble was elsewhere), it is gone, or it could not be renamed.
 */
export function setBrokenChatAside(path: string): string | undefined {
	if (!existsSync(path) || readsAsChat(path)) return undefined;
	for (let n = 0; n < 100; n++) {
		const target = n === 0 ? `${path}.broken` : `${path}.broken-${n}`;
		if (existsSync(target)) continue;
		try {
			renameSync(path, target);
			return target;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** What the chat says when a saved chat could not be opened and a fresh one opened instead. */
export function cannotOpenWords(setAside: string | undefined, startedFresh: boolean): string {
	const head = "That chat couldn't be opened.";
	if (!startedFresh) return head;
	return setAside
		? `${head} Starting a new one here; the old one is kept, renamed to end in .broken.`
		: `${head} Starting a new one here; the old one stays in /resume.`;
}
