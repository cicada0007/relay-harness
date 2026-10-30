/**
 * How long an interactive start waits for the background service, and what it says when it gives up.
 *
 * A start used to wait for the background service for up to 30 seconds with nothing on screen, and when it never
 * answered (a socket path too long for the system, `connect EINVAL`) the chat stayed blank. Now the chat waits at
 * most 5 seconds where the person is waiting, then says why in one sentence and runs in this terminal without the
 * service. The full error goes to the client log, never to the screen (24 Oct 2026, the customer-journey plan).
 */

import { appendRotatingLog, getClientErrorLogPath } from "../config.js";
import { StaleDaemonError } from "./daemon-launch.js";

/** How long the chat waits for the background service before it runs without it. */
export const INTERACTIVE_DAEMON_WAIT_MS = 5000;

export type DaemonStartupWait =
	| { kind: "ready" }
	/** An older background service is running: the caller's stale-version takeover handles it, as before. */
	| { kind: "stale"; error: StaleDaemonError }
	| { kind: "unavailable"; why: "slow" | "failed"; detail: string };

/** Waits for the service to be ready, at most `timeoutMs`. Never rejects. */
export async function waitForInteractiveDaemon(
	ready: Promise<void>,
	timeoutMs: number = INTERACTIVE_DAEMON_WAIT_MS,
): Promise<DaemonStartupWait> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<DaemonStartupWait>((resolve) => {
		timer = setTimeout(
			() => resolve({ kind: "unavailable", why: "slow", detail: `no answer within ${timeoutMs} ms` }),
			timeoutMs,
		);
		timer.unref?.();
	});
	const settled = ready.then(
		(): DaemonStartupWait => ({ kind: "ready" }),
		(error: unknown): DaemonStartupWait => {
			if (error instanceof StaleDaemonError) return { kind: "stale", error };
			const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
			return { kind: "unavailable", why: "failed", detail };
		},
	);
	try {
		return await Promise.race([settled, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** The one sentence the person reads: what happened, and what it means for them. No path, no error text. */
export function daemonUnavailableNotice(why: "slow" | "failed"): string {
	const what =
		why === "slow"
			? "Relay's background service did not answer in 5 seconds"
			: "Relay's background service could not start";
	return `${what}, so this chat runs in this terminal only and stops when you close it.`;
}

/** Keeps the detail where it can be read later: the client log, beside the other start-up errors. */
export function logDaemonUnavailable(socketPath: string, why: "slow" | "failed", detail: string): void {
	try {
		appendRotatingLog(
			getClientErrorLogPath(),
			`[${new Date().toISOString()}] interactive start without the background service (${why}) on ${socketPath}: ${detail}`,
		);
	} catch {
		// The notice on screen is what matters; a log that cannot be written changes nothing.
	}
}

/**
 * A request to a service that is up but did not answer in time: "Timed out after 30000ms waiting for the Relay daemon
 * response to …" (first-run fixes, 30 Oct 2026). Any other error is not this.
 */
export function isDaemonNoAnswer(error: unknown): boolean {
	return error instanceof Error && /^Timed out after \d+ms waiting for the Relay daemon/u.test(error.message);
}

/** The one line when the service was up but did not answer the chat: it runs in this terminal instead. */
export function daemonNoAnswerNotice(): string {
	return "Relay's background service did not answer, so this chat runs in this terminal only and stops when you close it.";
}
