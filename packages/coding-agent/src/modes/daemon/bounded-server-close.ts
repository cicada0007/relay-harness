/**
 * Closing the background service's socket server without hanging (1 Nov 2026, developer-grade round).
 *
 * `server.close(callback)` calls back only once every connection has ended. Under Bun, a connection the supervisor had
 * already ended (`socket.end()`) could stay open, so the callback never came: the supervisor of 0.6.124/0.6.125 sat in
 * its stop forever with no sockets, no workers and its socket lock still refreshed, and every later start failed with
 * "Lock file is already being held" ("did not answer in 5 seconds"). Reproduced with the released binary: a chat
 * attached, then the update restart; the predecessor never exited and the coordinator gave up after 70 s.
 *
 * Now the wait is bounded: after `graceMs` the connections still open are destroyed, and after a further second the
 * stop carries on whether or not the callback came. The caller logs the forced close.
 */

export interface ClosableServer {
	close(callback?: (error?: Error) => void): unknown;
}

export interface DestroyableSocket {
	destroy(): unknown;
}

export type ServerCloseOutcome = "closed" | "forced" | "abandoned";

function delay(ms: number): Promise<"timeout"> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve("timeout"), ms);
		timer.unref?.();
	});
}

/**
 * Close `server` and wait for it, at most `graceMs` and then `forceMs` more after destroying `sockets()`. "closed": the
 * server closed on its own; "forced": it closed after its connections were destroyed; "abandoned": it never reported
 * closed, and the stop goes on anyway (the process exits soon after).
 */
export async function closeServerWithin(
	server: ClosableServer | undefined,
	sockets: () => Iterable<DestroyableSocket>,
	graceMs = 2000,
	forceMs = 1000,
): Promise<ServerCloseOutcome> {
	if (!server) return "closed";
	const closed = new Promise<"closed">((resolve) => {
		try {
			// A server that is already closed calls back with ERR_SERVER_NOT_RUNNING in Node; either way it is closed.
			server.close(() => resolve("closed"));
		} catch {
			resolve("closed");
		}
	});
	if ((await Promise.race([closed, delay(graceMs)])) === "closed") return "closed";
	for (const socket of sockets()) {
		try {
			socket.destroy();
		} catch {
			// Already gone.
		}
	}
	return (await Promise.race([closed, delay(forceMs)])) === "closed" ? "forced" : "abandoned";
}
