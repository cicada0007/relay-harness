import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	cleanupDaemonSocketPath,
	clearDaemonSupervisorStopIntent,
	clearDaemonSupervisorStoppedRecord,
	DAEMON_SUPERVISOR_INTENT_TTL_MS,
	daemonSocketDirFor,
	daemonSocketSuffix,
	defaultDaemonSocketPath,
	getDaemonSocketIdentity,
	hasDeliberateDaemonStopSince,
	maxUnixSocketPathBytes,
	normalizeSocketPath,
	prepareDaemonSocketPath,
	writeDaemonSupervisorStopIntent,
} from "../src/modes/daemon/daemon-socket.js";

describe("normalizeSocketPath", () => {
	it("normalizes equivalent Unix spellings", () => {
		if (process.platform === "win32") return;
		expect(normalizeSocketPath("/a//b.sock/")).toBe("/a/b.sock");
	});
});

describe("defaultDaemonSocketPath", () => {
	it("uses a fixed Windows named pipe path", () => {
		if (process.platform !== "win32") {
			return;
		}

		expect(defaultDaemonSocketPath()).toBe("\\\\.\\pipe\\relay-daemon");
	});

	it("uses a per-user Unix socket directory", () => {
		if (process.platform === "win32") {
			return;
		}

		const socketPath = defaultDaemonSocketPath();

		expect(dirname(socketPath)).toBe(daemonSocketDirFor(tmpdir(), daemonSocketSuffix()));
		expect(basename(socketPath)).toBe("daemon.sock");
	});
});

describe("daemonSocketDirFor (a long TMPDIR gave connect EINVAL and a blank screen)", () => {
	const longTemp = `/var/folders/zz/${"x".repeat(40)}/T/claude-501/${"y".repeat(30)}`;

	it("keeps the temp folder when the longest socket in it fits", () => {
		expect(daemonSocketDirFor("/var/folders/zz/abc/T", "501", "darwin")).toBe("/var/folders/zz/abc/T/relay-501");
	});

	it("moves to a short per-user folder when the longest socket would not fit", () => {
		expect(daemonSocketDirFor(longTemp, "501", "darwin")).toBe("/tmp/relay-501");
		expect(daemonSocketDirFor(longTemp, "1000", "linux")).toBe("/tmp/relay-1000");
	});

	it("uses each platform's limit, NUL included", () => {
		expect(maxUnixSocketPathBytes("darwin")).toBe(103);
		expect(maxUnixSocketPathBytes("linux")).toBe(107);
		// 103 bytes in all on macOS: the folder, a slash and the 37-character worker socket name.
		const base = `/${"a".repeat(103 - 1 - 37 - "/relay-501".length - 1)}`;
		expect(daemonSocketDirFor(base, "501", "darwin")).toBe(`${base}/relay-501`);
		expect(daemonSocketDirFor(`${base}a`, "501", "darwin")).toBe("/tmp/relay-501");
		expect(daemonSocketDirFor(`${base}a`, "501", "linux")).toBe(`${base}a/relay-501`);
	});

	it("gives a folder a worker socket can listen in, from a temp folder too deep to use", async () => {
		if (process.platform === "win32") return;
		const suffix = `test-${process.pid}-${Date.now()}`;
		const dir = daemonSocketDirFor(longTemp, suffix);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const socketPath = join(dir, "worker-000000000000-000000000000.sock");
		try {
			const server = createServer();
			await new Promise<void>((resolveListen, rejectListen) => {
				server.once("error", rejectListen);
				server.listen(socketPath, () => resolveListen());
			});
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("checks a live daemon before acquiring the socket path lock", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-live-"));
		const socketPath = join(dir, "daemon.sock");
		let observedLock: boolean | undefined;
		const server = createServer((socket) => {
			observedLock = existsSync(`${socketPath}.lock`);
			socket.destroy();
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(socketPath, resolve);
			});

			await expect(prepareDaemonSocketPath(socketPath)).rejects.toThrow(/socket already in use/i);
			expect(observedLock).toBe(false);
		} finally {
			if (server.listening) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not wait on a stale lock when no socket path exists", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-stale-lock-"));
		const socketPath = join(dir, "daemon.sock");
		mkdirSync(`${socketPath}.lock`);
		let prepared = false;
		try {
			await Promise.race([
				prepareDaemonSocketPath(socketPath).then(() => {
					prepared = true;
				}),
				new Promise<void>((resolve) => setTimeout(resolve, 250)),
			]);
			expect(prepared).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not unlink a replacement daemon's socket during delayed cleanup", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-ownership-"));
		const socketPath = join(dir, "daemon.sock");
		const oldServer = createServer();
		const replacementServer = createServer();
		try {
			await new Promise<void>((resolve, reject) => {
				oldServer.once("error", reject);
				oldServer.listen(socketPath, resolve);
			});
			const oldIdentity = getDaemonSocketIdentity(socketPath);
			if (!oldIdentity) {
				throw new Error("Expected a Unix daemon socket identity");
			}

			unlinkSync(socketPath);
			await new Promise<void>((resolve, reject) => {
				replacementServer.once("error", reject);
				replacementServer.listen(socketPath, resolve);
			});

			cleanupDaemonSocketPath(socketPath, oldIdentity);

			await expect(
				new Promise<void>((resolve, reject) => {
					const client = createConnection(socketPath);
					client.once("connect", () => {
						client.destroy();
						resolve();
					});
					client.once("error", reject);
				}),
			).resolves.toBeUndefined();
		} finally {
			await Promise.all(
				[oldServer, replacementServer].map(
					(server) =>
						new Promise<void>((resolve) => {
							server.close(() => resolve());
						}),
				),
			);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not unlink a socket while another daemon owns the path lock", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-lock-"));
		const socketPath = join(dir, "daemon.sock");
		const server = createServer();
		let releaseLock: (() => Promise<void>) | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(socketPath, resolve);
			});
			const identity = getDaemonSocketIdentity(socketPath);
			if (!identity) {
				throw new Error("Expected a Unix daemon socket identity");
			}
			releaseLock = await lockfile.lock(socketPath, { realpath: false });

			cleanupDaemonSocketPath(socketPath, identity);

			await expect(
				new Promise<void>((resolve, reject) => {
					const client = createConnection(socketPath);
					client.once("connect", () => {
						client.destroy();
						resolve();
					});
					client.once("error", reject);
				}),
			).resolves.toBeUndefined();
		} finally {
			await releaseLock?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not remove a replacement socket that appears while stale cleanup is pending", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-startup-"));
		const socketPath = join(dir, "daemon.sock");
		const staleOwner = spawn(
			process.execPath,
			[
				"-e",
				"const { createServer } = require('node:net'); const server = createServer(); server.listen(process.argv[1], () => process.stdout.write('ready'));",
				socketPath,
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		const replacementServer = createServer();
		let replacementTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				staleOwner.stdout?.once("data", () => resolve());
				staleOwner.once("error", reject);
				staleOwner.once("exit", (code) => {
					if (code !== null && code !== 0) {
						reject(new Error(`Stale socket owner exited before listening: ${code}`));
					}
				});
			});
			staleOwner.kill("SIGKILL");
			await new Promise<void>((resolve) => staleOwner.once("close", () => resolve()));
			expect(existsSync(socketPath)).toBe(true);

			const replacementListening = new Promise<void>((resolve, reject) => {
				replacementTimer = setTimeout(() => {
					try {
						if (existsSync(socketPath)) {
							unlinkSync(socketPath);
						}
						replacementServer.once("error", reject);
						replacementServer.listen(socketPath, resolve);
					} catch (error) {
						reject(error);
					}
				}, 50);
			});

			await expect(prepareDaemonSocketPath(socketPath)).rejects.toThrow(
				/socket (already in use|changed ownership)/i,
			);
			await replacementListening;
			await expect(
				new Promise<void>((resolve, reject) => {
					const client = createConnection(socketPath);
					client.once("connect", () => {
						client.destroy();
						resolve();
					});
					client.once("error", reject);
				}),
			).resolves.toBeUndefined();
		} finally {
			if (replacementTimer) {
				clearTimeout(replacementTimer);
			}
			if (staleOwner.exitCode === null && staleOwner.signalCode === null) {
				staleOwner.kill("SIGKILL");
			}
			if (replacementServer.listening) {
				await new Promise<void>((resolve) => replacementServer.close(() => resolve()));
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("hasDeliberateDaemonStopSince", () => {
	const directories: string[] = [];
	afterEach(() => {
		vi.useRealTimers();
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});
	function socketPathInTempDir(): string {
		const directory = mkdtempSync(join(tmpdir(), "pa-socket-stop-"));
		directories.push(directory);
		return join(directory, "daemon.sock");
	}

	it("tells a supervisor launched before a deliberate stop to stand down, and one launched after it to serve", () => {
		if (process.platform === "win32") return;
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const socketPath = socketPathInTempDir();
		const launchedBefore = 999_000;
		writeDaemonSupervisorStopIntent(socketPath);
		const launchedAfter = 1_000_500;

		vi.setSystemTime(1_002_000);
		expect(hasDeliberateDaemonStopSince(socketPath, launchedBefore)).toBe(true);
		expect(hasDeliberateDaemonStopSince(socketPath, launchedAfter)).toBe(false);

		// A clean stop removes the workers' stop marker but keeps the record of when the stop began.
		clearDaemonSupervisorStopIntent(socketPath);
		expect(hasDeliberateDaemonStopSince(socketPath, launchedBefore)).toBe(true);
		expect(hasDeliberateDaemonStopSince(socketPath, launchedAfter)).toBe(false);

		// A ready supervisor removes the record.
		clearDaemonSupervisorStoppedRecord(socketPath);
		expect(hasDeliberateDaemonStopSince(socketPath, launchedBefore)).toBe(false);
	});

	it("treats no marker (a crash) and an expired one as no deliberate stop", () => {
		if (process.platform === "win32") return;
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const socketPath = socketPathInTempDir();
		expect(hasDeliberateDaemonStopSince(socketPath, 0)).toBe(false);

		writeDaemonSupervisorStopIntent(socketPath);
		vi.setSystemTime(1_000_000 + DAEMON_SUPERVISOR_INTENT_TTL_MS);
		expect(hasDeliberateDaemonStopSince(socketPath, 0)).toBe(false);
	});
});

describe("daemonSocketSuffix (a second HOME reached the first HOME's service; first-run fixes, 30 Oct 2026)", () => {
	it("keeps relay-<uid> for the account's own agent dir, so a running service is still found", () => {
		expect(daemonSocketSuffix("/Users/sam/.relay/agent", "/Users/sam", "501")).toBe("501");
	});

	it("keys any other agent dir by its path", () => {
		const scratch = daemonSocketSuffix("/tmp/scratch-home/.relay/agent", "/Users/sam", "501");
		const other = daemonSocketSuffix("/tmp/other-home/.relay/agent", "/Users/sam", "501");
		expect(scratch).toMatch(/^501-[0-9a-f]{8}$/u);
		expect(other).toMatch(/^501-[0-9a-f]{8}$/u);
		expect(scratch).not.toBe(other);
		expect(daemonSocketSuffix("/tmp/scratch-home/.relay/agent", "/Users/sam", "501")).toBe(scratch);
	});
});
