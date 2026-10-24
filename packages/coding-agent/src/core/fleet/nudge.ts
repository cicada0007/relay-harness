/**
 * TELLING THE SYNC AGENT SOMETHING HAPPENED (PRO-06, DASHBOARD §12.4, LOGIN_BUILD §10).
 *
 * `relay remote` has sent a snapshot on a timer since D-57: every thirty seconds, whether anything changed or not. The
 * specs ask for the other half — a push when a session ends, when `/refine` writes, and when a schedule changes — so
 * relayevals.com shows what just happened rather than what happened up to half a minute ago.
 *
 * ── HOW ONE PROCESS TELLS ANOTHER ──
 *
 * The events happen in the agent daemon and in sessions; the sync agent is a separate detached process
 * (`relay remote run`). What they share is the agent folder, so an event touches one file there and the agent notices.
 * The file holds nothing: its modification time IS the message, and the last one wins, which is exactly the
 * coalescing a burst needs. A machine with no sync agent running writes nothing at all — one `stat` of `remote.pid`,
 * which is cheaper than reading `remote.json` and is the condition that actually matters.
 *
 * Nothing here can fail an event. A refine that could not write a nudge still refined; a session that ends still ends.
 *
 * ── AND THE BURST NEVER BECOMES A FLOOD ──
 *
 * The file says "something happened", never how often or what: ten events while the agent is waiting are one sync.
 * The floor between syncs lives in the loop (`remote.ts`), which is where the site's budget is known.
 */

import { existsSync, type FSWatcher, mkdirSync, statSync, utimesSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.js";
import { remotePidPath, sharesChatsNow } from "./remote-files.js";

/**
 * What happened. Kept for the log line and for tests; it is never sent anywhere. `chat-status` is a chat starting,
 * stopping or changing status, which only the chat list shows; `share-chats` is that list turned on or off;
 * `connections` is a sign-in, a key, an MCP server or an environment variable changed (`core/connections/`).
 */
export type RemoteSyncEvent =
	| "session-end"
	| "refine"
	| "schedule"
	| "chat-status"
	| "share-chats"
	| "connections"
	/** D-102: a GitHub task this machine took moved on. */
	| "github";

/** How often the file is checked when the file system has no watch to give (a network home, a container). */
const POLL_MS = 2_000;

export function remoteNudgePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "remote-nudge");
}

/**
 * Say that something the snapshot shows has changed, so the sync agent sends one sooner.
 *
 * NEVER THROWS, and never waits on anything: it is called from the end of a session and from a refine write, and
 * neither may fail or slow down because sync is on.
 */
export function nudgeRemoteSync(event: RemoteSyncEvent, agentDir: string = getAgentDir()): void {
	try {
		// No agent running, nobody to tell. This is also what keeps a machine that never turned sync on from
		// accumulating a file it does not use.
		if (!existsSync(remotePidPath(agentDir))) return;
		// A chat's status is only in the snapshot when this machine shares its chats; otherwise waking a sync for it
		// would spend the site's budget on a snapshot that did not change.
		if (event === "chat-status" && !sharesChatsNow(agentDir)) return;
		const file = remoteNudgePath(agentDir);
		if (existsSync(file)) {
			const now = new Date();
			utimesSync(file, now, now);
			return;
		}
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(file, "", { mode: 0o600 });
	} catch {
		// An event is never worth an error.
	}
}

/** What the sync loop waits on besides its timer. */
export interface RemoteNudges {
	/** Resolves once something has happened since the last `take`, or when `signal` aborts. */
	wait(signal: AbortSignal): Promise<void>;
	/** Everything up to now is about to be sent, so only later events wake the next wait. */
	take(): void;
	close(): void;
}

/** When the nudge file last changed, or 0 when there is none. */
function stampOf(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

/**
 * Watches the agent folder for nudges.
 *
 * BOTH A WATCH AND A POLL. `fs.watch` answers at once where it works, and silently never fires on some file systems;
 * a two-second poll is the floor either way, and costs one `stat`.
 */
export function watchRemoteNudges(agentDir: string): RemoteNudges {
	const file = remoteNudgePath(agentDir);
	let seen = stampOf(file);
	return {
		take(): void {
			seen = stampOf(file);
		},
		wait(signal: AbortSignal): Promise<void> {
			if (signal.aborted || stampOf(file) > seen) return Promise.resolve();
			return new Promise<void>((resolve) => {
				let watcher: FSWatcher | undefined;
				let timer: NodeJS.Timeout | undefined;
				const done = () => {
					if (timer) clearInterval(timer);
					watcher?.close();
					signal.removeEventListener("abort", done);
					resolve();
				};
				const look = () => {
					if (stampOf(file) > seen) done();
				};
				signal.addEventListener("abort", done, { once: true });
				timer = setInterval(look, POLL_MS);
				timer.unref?.();
				try {
					watcher = watch(agentDir, { persistent: false }, look);
					watcher.on("error", () => {
						watcher?.close();
						watcher = undefined;
					});
				} catch {
					// The poll alone, then.
				}
				look();
			});
		},
		close(): void {
			seen = stampOf(file);
		},
	};
}
