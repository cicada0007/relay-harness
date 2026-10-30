import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import lockfile from "proper-lockfile";

import { CONFIG_DIR_NAME, getAgentDir } from "../../config.js";
import { normalizeSocketPath } from "../../utils/daemon-socket-path.js";

export { normalizeSocketPath };

const DAEMON_SOCKET_MODE = 0o600;
const DAEMON_SOCKET_DIR_MODE = 0o700;
const DAEMON_SOCKET_RELEASE_GRACE_MS = 1000;
const DAEMON_SOCKET_RELEASE_POLL_MS = 25;
const DAEMON_SOCKET_LOCK_STALE_MS = 5000;
const DAEMON_SOCKET_LOCK_UPDATE_MS = 1000;
/** How long a supervisor's restart or stop marker stays fresh (see {@link daemonSupervisorIntentPath}). */
export const DAEMON_SUPERVISOR_INTENT_TTL_MS = 60_000;

export class DaemonSocketPathLease {
	private released = false;

	constructor(
		readonly socketPath: string,
		private readonly releaseLock: () => Promise<void>,
	) {}

	async release(): Promise<void> {
		if (this.released) {
			return;
		}
		this.released = true;
		await this.releaseLock();
	}
}

export interface DaemonSocketIdentity {
	dev: number;
	ino: number;
}

export function defaultDaemonSocketPath(): string {
	if (process.platform === "win32") {
		return "\\\\.\\pipe\\relay-daemon";
	}
	return join(defaultDaemonSocketDir(), "daemon.sock");
}

export async function acquireDaemonSocketPathLease(socketPath: string): Promise<DaemonSocketPathLease | undefined> {
	ensureDefaultDaemonSocketDir(socketPath);
	if (process.platform === "win32") {
		return undefined;
	}
	const releaseLock = await lockfile.lock(socketPath, {
		realpath: false,
		stale: DAEMON_SOCKET_LOCK_STALE_MS,
		update: DAEMON_SOCKET_LOCK_UPDATE_MS,
		retries: {
			retries: 600,
			factor: 1,
			minTimeout: DAEMON_SOCKET_RELEASE_POLL_MS,
			maxTimeout: DAEMON_SOCKET_RELEASE_POLL_MS,
		},
	});
	return new DaemonSocketPathLease(socketPath, releaseLock);
}

export async function prepareDaemonSocketPath(socketPath: string, lease?: DaemonSocketPathLease): Promise<void> {
	ensureDefaultDaemonSocketDir(socketPath);

	if (process.platform === "win32") {
		return;
	}
	if (lease) {
		assertSocketLease(socketPath, lease);
		await prepareUnixDaemonSocketPath(socketPath);
		return;
	}
	if (!existsSync(socketPath)) {
		return;
	}
	if (await canConnectToUnixSocket(socketPath)) {
		throw new Error(`Daemon socket already in use: ${socketPath}`);
	}
	const ownedLease = await acquireDaemonSocketPathLease(socketPath);
	try {
		await prepareUnixDaemonSocketPath(socketPath);
	} finally {
		await ownedLease?.release();
	}
}

async function prepareUnixDaemonSocketPath(socketPath: string): Promise<void> {
	if (!existsSync(socketPath)) {
		return;
	}

	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return;
		}
		throw error;
	}
	if (!stat.isSocket()) {
		throw new Error(`Daemon socket path exists and is not a socket: ${socketPath}`);
	}

	const staleIdentity: DaemonSocketIdentity = { dev: stat.dev, ino: stat.ino };
	if (await canConnectToUnixSocket(socketPath)) {
		throw new Error(`Daemon socket already in use: ${socketPath}`);
	}
	const deadline = Date.now() + DAEMON_SOCKET_RELEASE_GRACE_MS;
	while (Date.now() < deadline) {
		await delay(DAEMON_SOCKET_RELEASE_POLL_MS);
		if (!existsSync(socketPath)) {
			return;
		}
		let currentIdentity: DaemonSocketIdentity | undefined;
		try {
			currentIdentity = getDaemonSocketIdentity(socketPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return;
			}
			throw error;
		}
		if (!currentIdentity || currentIdentity.dev !== staleIdentity.dev || currentIdentity.ino !== staleIdentity.ino) {
			throw new Error(`Daemon socket changed ownership while waiting for cleanup: ${socketPath}`);
		}
		if (await canConnectToUnixSocket(socketPath)) {
			throw new Error(`Daemon socket already in use: ${socketPath}`);
		}
	}

	unlinkSync(socketPath);
}

export function restrictDaemonSocketPath(socketPath: string): void {
	if (process.platform === "win32") {
		return;
	}
	chmodSync(socketPath, DAEMON_SOCKET_MODE);
}

export function getDaemonSocketIdentity(socketPath: string): DaemonSocketIdentity | undefined {
	if (process.platform === "win32") {
		return undefined;
	}
	const stat = lstatSync(socketPath);
	return { dev: stat.dev, ino: stat.ino };
}

export function cleanupDaemonSocketPath(
	socketPath: string,
	expectedIdentity?: DaemonSocketIdentity,
	lease?: DaemonSocketPathLease,
): void {
	if (process.platform === "win32") {
		return;
	}
	if (lease) {
		assertSocketLease(socketPath, lease);
		try {
			cleanupUnixDaemonSocketPath(socketPath, expectedIdentity);
		} catch {
			// Best effort cleanup; shutdown should not be blocked by socket unlink failures.
		}
		return;
	}
	let releaseLock: (() => void) | undefined;
	try {
		releaseLock = lockfile.lockSync(socketPath, {
			realpath: false,
			stale: DAEMON_SOCKET_LOCK_STALE_MS,
			update: DAEMON_SOCKET_LOCK_UPDATE_MS,
			retries: 0,
		});
	} catch {
		return;
	}
	try {
		cleanupUnixDaemonSocketPath(socketPath, expectedIdentity);
	} catch {
		// Best effort cleanup; shutdown should not be blocked by socket unlink failures.
	} finally {
		try {
			releaseLock();
		} catch {
			// Best effort cleanup; a failed release is recoverable as a stale lock.
		}
	}
}

function cleanupUnixDaemonSocketPath(socketPath: string, expectedIdentity?: DaemonSocketIdentity): void {
	if (!existsSync(socketPath)) {
		return;
	}
	if (expectedIdentity) {
		const currentIdentity = getDaemonSocketIdentity(socketPath);
		if (
			!currentIdentity ||
			currentIdentity.dev !== expectedIdentity.dev ||
			currentIdentity.ino !== expectedIdentity.ino
		) {
			return;
		}
	}
	unlinkSync(socketPath);
}

function assertSocketLease(socketPath: string, lease: DaemonSocketPathLease): void {
	if (lease.socketPath !== socketPath) {
		throw new Error(`Daemon socket lease does not match ${socketPath}`);
	}
}

/** The longest file name Relay binds in the socket folder: a worker's `worker-<12 hex>-<12 hex>.sock`. */
const LONGEST_SOCKET_NAME_LENGTH = "worker-000000000000-000000000000.sock".length;
/** The short base used when the temp folder is too deep for a socket path; per user, owner-only (checked on use). */
const SHORT_SOCKET_BASE = "/tmp";

/**
 * The most bytes a Unix socket path may have: `sun_path` holds 108 on Linux and 104 on macOS and the BSDs, NUL
 * included. A longer path fails with EINVAL or ENAMETOOLONG when the daemon binds or a client connects.
 */
export function maxUnixSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
	return platform === "linux" ? 107 : 103;
}

/**
 * The per-user folder for Relay's sockets: `<temp>/relay-<uid>`, or `/tmp/relay-<uid>` when the temp folder is so
 * deep that the longest socket in it would not fit (a long TMPDIR gave `connect EINVAL` and a blank screen, 24 Oct
 * 2026). The folder is created 0700 and must be a directory this user owns, wherever it is.
 */
export function daemonSocketDirFor(
	tempDir: string,
	suffix: string,
	platform: NodeJS.Platform = process.platform,
): string {
	const preferred = join(tempDir, `relay-${suffix}`);
	if (platform === "win32") return preferred;
	const longest = Buffer.byteLength(join(preferred, "x".repeat(LONGEST_SOCKET_NAME_LENGTH)));
	if (longest <= maxUnixSocketPathBytes(platform)) return preferred;
	return join(SHORT_SOCKET_BASE, `relay-${suffix}`);
}

export function defaultDaemonSocketDir(): string {
	return daemonSocketDirFor(tmpdir(), daemonSocketSuffix());
}

/**
 * Whose background service a socket is (first-run fixes, 30 Oct 2026): the user, and the agent dir it serves. The
 * account's own agent dir (~/.relay/agent of the account's home, whatever HOME says) keeps the plain `relay-<uid>`, so
 * a running service is found as before; any other agent dir (another HOME, RELAY_CODING_AGENT_DIR) gets
 * `relay-<uid>-<8 hex of its path>`. Keyed by TMPDIR alone, a chat started with a second HOME reached the first HOME's
 * service, waited 30 s on it and ended on a stack trace.
 */
export function daemonSocketSuffix(
	agentDir: string = getAgentDir(),
	accountHome: string = accountHomeDir(),
	uid: string = typeof process.getuid === "function" ? String(process.getuid()) : "user",
): string {
	if (resolve(agentDir) === resolve(join(accountHome, CONFIG_DIR_NAME))) return uid;
	return `${uid}-${createHash("sha256").update(resolve(agentDir)).digest("hex").slice(0, 8)}`;
}

/** The account's home from the user database, not $HOME; $HOME when that cannot be read. */
function accountHomeDir(): string {
	try {
		return userInfo().homedir || homedir();
	} catch {
		return homedir();
	}
}

function ensureDefaultDaemonSocketDir(socketPath: string): void {
	if (process.platform === "win32" || dirname(socketPath) !== defaultDaemonSocketDir()) {
		return;
	}

	if (!existsSync(defaultDaemonSocketDir())) {
		mkdirSync(defaultDaemonSocketDir(), { recursive: true, mode: DAEMON_SOCKET_DIR_MODE });
	}

	const stat = lstatSync(defaultDaemonSocketDir());
	if (!stat.isDirectory()) {
		throw new Error(`Daemon socket directory exists and is not a directory: ${defaultDaemonSocketDir()}`);
	}

	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error(`Daemon socket directory is not owned by the current user: ${defaultDaemonSocketDir()}`);
	}

	chmodSync(defaultDaemonSocketDir(), DAEMON_SOCKET_DIR_MODE);
}

function canConnectToUnixSocket(socketPath: string): Promise<boolean> {
	return new Promise((resolveConnect) => {
		const socket = createConnection(socketPath);
		let settled = false;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;

		const finish = (canConnect: boolean) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timeoutId) {
				clearTimeout(timeoutId);
			}
			socket.removeAllListeners();
			socket.destroy();
			resolveConnect(canConnect);
		};

		timeoutId = setTimeout(() => finish(false), 250);
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

type DaemonSupervisorIntent = "restart" | "stop" | "stopped";

/**
 * Short-lived markers a supervisor leaves next to its socket so its workers can tell a planned exit from a crash. The
 * file sits next to the socket, where every worker already knows to look.
 * - `restart` (`relay daemon restart`): a successor is coming; workers wait for it to adopt them.
 * - `stop` (a stop signal or `relay shutdown`): the daemon is being stopped on purpose; workers exit and never start a
 *   replacement, even if the supervisor dies before it reaches them.
 * - `stopped`: when the latest deliberate stop began. Written together with `stop`, but kept after a clean stop (the
 *   next supervisor that becomes ready removes it), so a supervisor that was already waiting for the socket when the
 *   stop began stands down instead of serving (see {@link hasDeliberateDaemonStopSince}).
 * A supervisor that vanishes with neither `restart` nor `stop` fresh has crashed, and a worker starts a replacement.
 */
export function daemonSupervisorIntentPath(socketPath: string, intent: DaemonSupervisorIntent): string {
	const normalized = normalizeSocketPath(socketPath);
	const key = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
	return join(dirname(normalized), `.supervisor-${intent}-${key}.json`);
}

function writeDaemonSupervisorIntent(socketPath: string, intent: DaemonSupervisorIntent): void {
	if (process.platform === "win32") {
		return;
	}
	const record = { pid: process.pid, expiresAt: Date.now() + DAEMON_SUPERVISOR_INTENT_TTL_MS };
	writeFileSync(daemonSupervisorIntentPath(socketPath, intent), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** When a fresh marker was written (its expiry minus the TTL), or undefined when there is none or it has expired. */
function freshDaemonSupervisorIntentWrittenAt(
	socketPath: string,
	intent: DaemonSupervisorIntent,
	now: number,
): number | undefined {
	if (process.platform === "win32") {
		return undefined;
	}
	try {
		const record = JSON.parse(readFileSync(daemonSupervisorIntentPath(socketPath, intent), "utf8")) as unknown;
		if (!record || typeof record !== "object") {
			return undefined;
		}
		const expiresAt = (record as { expiresAt?: unknown }).expiresAt;
		return typeof expiresAt === "number" && expiresAt > now && expiresAt <= now + DAEMON_SUPERVISOR_INTENT_TTL_MS
			? expiresAt - DAEMON_SUPERVISOR_INTENT_TTL_MS
			: undefined;
	} catch {
		return undefined;
	}
}

function hasFreshDaemonSupervisorIntent(socketPath: string, intent: DaemonSupervisorIntent, now: number): boolean {
	return freshDaemonSupervisorIntentWrittenAt(socketPath, intent, now) !== undefined;
}

function clearDaemonSupervisorIntent(socketPath: string, intent: DaemonSupervisorIntent): void {
	if (process.platform === "win32") {
		return;
	}
	rmSync(daemonSupervisorIntentPath(socketPath, intent), { force: true });
}

export function writeDaemonSupervisorRestartIntent(socketPath: string): void {
	writeDaemonSupervisorIntent(socketPath, "restart");
}

export function hasFreshDaemonSupervisorRestartIntent(socketPath: string, now = Date.now()): boolean {
	return hasFreshDaemonSupervisorIntent(socketPath, "restart", now);
}

export function clearDaemonSupervisorRestartIntent(socketPath: string): void {
	clearDaemonSupervisorIntent(socketPath, "restart");
}

/** Marks a deliberate stop: the stop marker for the workers, and the record of when the stop began. */
export function writeDaemonSupervisorStopIntent(socketPath: string): void {
	writeDaemonSupervisorIntent(socketPath, "stopped");
	writeDaemonSupervisorIntent(socketPath, "stop");
}

export function hasFreshDaemonSupervisorStopIntent(socketPath: string, now = Date.now()): boolean {
	return hasFreshDaemonSupervisorIntent(socketPath, "stop", now);
}

export function clearDaemonSupervisorStopIntent(socketPath: string): void {
	clearDaemonSupervisorIntent(socketPath, "stop");
}

/**
 * Whether a deliberate stop of the daemon on this socket began after `since` (a supervisor's launch time). A
 * supervisor that was launched before the stop and then waited for the socket lock must not take over: the daemon was
 * stopped on purpose. One launched after the stop began (a client starting Relay again) serves. A crash writes neither
 * marker, so a waiting supervisor still takes over after one.
 */
export function hasDeliberateDaemonStopSince(socketPath: string, since: number, now = Date.now()): boolean {
	return (["stop", "stopped"] as const).some((intent) => {
		const writtenAt = freshDaemonSupervisorIntentWrittenAt(socketPath, intent, now);
		return writtenAt !== undefined && writtenAt > since;
	});
}

export function clearDaemonSupervisorStoppedRecord(socketPath: string): void {
	clearDaemonSupervisorIntent(socketPath, "stopped");
}
