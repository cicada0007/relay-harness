/**
 * What state Relay's background service is in, and the one repair a client may make on its own: a service that holds
 * the socket lock but no longer listens (1 Nov 2026, decision 22).
 *
 * Root cause on the founder's Mac: 0.6.124's supervisor began its stop for an update and hung closing its socket
 * server (see bounded-server-close.ts). It kept the socket lock fresh for 13 hours with no socket, no worker and no
 * client, so every start of 0.6.125 waited 15 s for the lock, failed with "Lock file is already being held", and the
 * chat said "did not answer in 5 seconds". 0.6.126's supervisors cannot hang there any more, but a stuck one from an
 * older version is still running on machines that updated, and only a client can end it.
 *
 * A supervisor counts as stuck only when all of these hold, checked twice a second apart: its socket refuses
 * connections, the socket lock is fresh (someone is refreshing it), and the owner record names a live process (same
 * pid and start time) that got past starting ("owner" or "stopping"). A supervisor still starting is left alone. Such a
 * process serves nothing; ending it loses nothing, and its workers already read the stop it began as a stop.
 */

import { existsSync, lstatSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { appendRotatingLog, getClientErrorLogPath } from "../config.js";
import {
	type DaemonSupervisorOwnerInfo,
	readDaemonSupervisorOwnersForSocket,
} from "../modes/daemon/daemon-supervisor-ownership.js";

/** proper-lockfile's lock directory for the socket path, refreshed every second by its holder. */
export function daemonSocketLockPath(socketPath: string): string {
	return `${socketPath}.lock`;
}

/** The holder refreshes the lock every second; proper-lockfile takes one older than 5 s as abandoned. */
const LOCK_FRESH_MS = 5000;

export type DaemonServiceState =
	/** Something accepts connections on the socket. */
	| { kind: "listening" }
	/** No socket, no lock: nothing is running; a start makes one. */
	| { kind: "absent" }
	/** A socket file nobody listens on and no lock: left by a crash; the next start removes it. */
	| { kind: "stale-socket" }
	/** The lock is fresh and its owner is starting: wait for it. */
	| { kind: "starting"; owner?: DaemonSupervisorOwnerInfo }
	/** The lock is fresh, nothing listens, and its owner got past starting: stuck in a stop (or hung). */
	| { kind: "stuck"; owner: DaemonSupervisorOwnerInfo }
	/** The lock is fresh but no live owner is recorded for it: something else holds it. */
	| { kind: "locked"; owner?: DaemonSupervisorOwnerInfo };

export interface DaemonServiceProbeDeps {
	canConnect(socketPath: string): Promise<boolean>;
	lockAgeMs(socketPath: string): number | undefined;
	socketFileExists(socketPath: string): boolean;
	owners(socketPath: string): DaemonSupervisorOwnerInfo[];
}

export const defaultDaemonServiceProbeDeps: DaemonServiceProbeDeps = {
	canConnect: canConnectToSocket,
	lockAgeMs: (socketPath) => {
		try {
			return Date.now() - statSync(daemonSocketLockPath(socketPath)).mtimeMs;
		} catch {
			return undefined;
		}
	},
	socketFileExists: (socketPath) => {
		try {
			return lstatSync(socketPath).isSocket();
		} catch {
			return existsSync(socketPath);
		}
	},
	owners: (socketPath) => readDaemonSupervisorOwnersForSocket(socketPath),
};

export async function readDaemonServiceState(
	socketPath: string,
	deps: DaemonServiceProbeDeps = defaultDaemonServiceProbeDeps,
): Promise<DaemonServiceState> {
	if (await deps.canConnect(socketPath)) return { kind: "listening" };
	const lockAge = deps.lockAgeMs(socketPath);
	const lockFresh = lockAge !== undefined && lockAge < LOCK_FRESH_MS;
	if (!lockFresh) return deps.socketFileExists(socketPath) ? { kind: "stale-socket" } : { kind: "absent" };
	const owner = deps.owners(socketPath).find((candidate) => candidate.alive);
	if (!owner) return { kind: "locked" };
	if (owner.phase === "starting") return { kind: "starting", owner };
	return { kind: "stuck", owner };
}

export type StuckOwnerRecovery =
	| { kind: "none"; state: DaemonServiceState }
	| { kind: "ended"; owner: DaemonSupervisorOwnerInfo; signal: "SIGTERM" | "SIGKILL" }
	| { kind: "failed"; owner: DaemonSupervisorOwnerInfo; reason: string };

export interface StuckOwnerRecoveryDeps extends DaemonServiceProbeDeps {
	kill(pid: number, signal: NodeJS.Signals): void;
	isAlive(owner: DaemonSupervisorOwnerInfo): boolean;
	sleep(ms: number): Promise<void>;
	log(message: string): void;
}

export const defaultStuckOwnerRecoveryDeps: StuckOwnerRecoveryDeps = {
	...defaultDaemonServiceProbeDeps,
	kill: (pid, signal) => process.kill(pid, signal),
	isAlive: (owner) => {
		try {
			process.kill(owner.pid, 0);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ESRCH";
		}
	},
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	log: (message) => {
		try {
			appendRotatingLog(getClientErrorLogPath(), `[${new Date().toISOString()}] daemon-launch: ${message}`);
		} catch {
			// Logging never blocks the repair.
		}
	},
};

/**
 * End a supervisor that holds the socket lock but serves nothing, so a new one can start. Checks twice, a second
 * apart, before it acts; SIGTERM first (a supervisor already stopping exits on it), SIGKILL after 3 s.
 */
export async function recoverStuckDaemonOwner(
	socketPath: string,
	deps: StuckOwnerRecoveryDeps = defaultStuckOwnerRecoveryDeps,
): Promise<StuckOwnerRecovery> {
	const first = await readDaemonServiceState(socketPath, deps);
	if (first.kind !== "stuck") return { kind: "none", state: first };
	await deps.sleep(1000);
	const second = await readDaemonServiceState(socketPath, deps);
	if (second.kind !== "stuck" || second.owner.pid !== first.owner.pid) return { kind: "none", state: second };
	const owner = second.owner;
	deps.log(
		`background service v${owner.appVersion} (pid ${owner.pid}) holds the lock on ${socketPath} but does not listen (phase ${owner.phase}, last update ${owner.updatedAt}); ending it so a new one can start`,
	);
	for (const [signal, waitMs] of [
		["SIGTERM", 3000],
		["SIGKILL", 2000],
	] as const) {
		try {
			deps.kill(owner.pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return { kind: "ended", owner, signal };
			deps.log(`could not send ${signal} to pid ${owner.pid}: ${String(error)}`);
			return { kind: "failed", owner, reason: String(error) };
		}
		const deadline = Date.now() + waitMs;
		while (Date.now() < deadline) {
			if (!deps.isAlive(owner)) return { kind: "ended", owner, signal };
			await deps.sleep(50);
		}
	}
	return { kind: "failed", owner, reason: `pid ${owner.pid} is still running after SIGKILL` };
}

function canConnectToSocket(socketPath: string, timeoutMs = 300): Promise<boolean> {
	return new Promise((resolve) => {
		if (process.platform !== "win32" && !existsSync(socketPath)) {
			resolve(false);
			return;
		}
		const socket = createConnection(socketPath);
		const finish = (ok: boolean) => {
			clearTimeout(timer);
			socket.removeAllListeners();
			socket.destroy();
			resolve(ok);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}
