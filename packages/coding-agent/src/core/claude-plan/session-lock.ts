/**
 * One Relay process per Claude Code transcript. Two CLI processes appending to the same `<sdkSessionId>.jsonl` would
 * interleave their entries, so a live conversation holds a proper-lockfile lock on its sdkSessionId for as long as it
 * runs. A second Relay process that tries to resume the same transcript is refused with a clear message; inside one
 * process (a forked Relay session whose history points at the same transcript) the caller starts a new transcript.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";

/** Locks older than this are stale (the holder died without releasing); the holder refreshes it twice as often. */
export const CLAUDE_PLAN_SESSION_LOCK_STALE_MS = 10_000;

const heldHere = new Set<string>();

export class ClaudePlanSessionLockedError extends Error {
	readonly sdkSessionId: string;
	/** True when this Relay process holds it (another Relay session here), false for another process. */
	readonly inThisProcess: boolean;

	constructor(sdkSessionId: string, inThisProcess: boolean) {
		super(
			inThisProcess
				? `Claude plan: Claude Code session ${sdkSessionId} is open in another Relay session in this process.`
				: `Claude plan: this conversation's Claude Code session (${sdkSessionId}) is open in another Relay process. Continue it there, or close that Relay session and try again (if that process just exited, wait a few seconds).`,
		);
		this.name = "ClaudePlanSessionLockedError";
		this.sdkSessionId = sdkSessionId;
		this.inThisProcess = inThisProcess;
	}
}

/** Locks `sdkSessionId` for this process. Resolves to the release function; rejects with ClaudePlanSessionLockedError. */
export async function lockClaudePlanSession(lockDir: string, sdkSessionId: string): Promise<() => Promise<void>> {
	if (heldHere.has(sdkSessionId)) throw new ClaudePlanSessionLockedError(sdkSessionId, true);
	mkdirSync(lockDir, { recursive: true, mode: 0o700 });
	let release: () => Promise<void>;
	try {
		release = await lockfile.lock(join(lockDir, sdkSessionId), {
			lockfilePath: join(lockDir, `${sdkSessionId}.lock`),
			realpath: false,
			stale: CLAUDE_PLAN_SESSION_LOCK_STALE_MS,
			update: CLAUDE_PLAN_SESSION_LOCK_STALE_MS / 2,
			retries: 0,
			// A compromised lock (the dir removed, the clock jumped) must not throw from a timer.
			onCompromised: () => undefined,
		});
	} catch (error) {
		if ((error as { code?: unknown }).code === "ELOCKED") {
			throw new ClaudePlanSessionLockedError(sdkSessionId, heldHere.has(sdkSessionId));
		}
		throw error;
	}
	heldHere.add(sdkSessionId);
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		heldHere.delete(sdkSessionId);
		await release().catch(() => undefined);
	};
}
