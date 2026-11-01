import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createShutdownScope } from "../src/cli/daemon-ps.js";
import { ENV_AGENT_DIR, getDaemonLogPath } from "../src/config.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import { daemonSocketSuffix } from "../src/modes/daemon/daemon-socket.js";

const cliPath = resolve(__dirname, "../src/cli.ts");
const tsxPath = resolve(__dirname, "../../../node_modules/tsx/dist/cli.mjs");
const tsconfigPath = resolve(__dirname, "../../../tsconfig.json");
const registryDirEnv = "RELAY_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR";

const tempDirs: string[] = [];
const children = new Set<ChildProcess>();
const savedEnv = { agentDir: process.env[ENV_AGENT_DIR], tmp: process.env.TMPDIR };

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

afterEach(async () => {
	restoreEnv(ENV_AGENT_DIR, savedEnv.agentDir);
	restoreEnv("TMPDIR", savedEnv.tmp);
	for (const child of children) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
	children.clear();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("shutdown scope", () => {
	it("covers this Relay's own sockets and leaves other setups' daemons alone", () => {
		const agentDir = tempDir("rs-agent-");
		const socketTmp = tempDir("rs-tmp-");
		const foreign = join(tempDir("rs-other-"), "daemon.sock");
		const loggedHere = join(tempDir("rs-logged-"), "daemon.sock");
		process.env[ENV_AGENT_DIR] = agentDir;
		process.env.TMPDIR = socketTmp;
		const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
		const ownDefault = join(socketTmp, `relay-${uid}`, "daemon.sock");
		const ownSibling = join(socketTmp, `relay-${uid}`, "custom.sock");
		const ownRuntimePipe = join(socketTmp, `tsx-${uid}`, "123.pipe");
		mkdirSync(dirname(getDaemonLogPath(loggedHere)), { recursive: true });
		writeFileSync(getDaemonLogPath(loggedHere), "listening\n");

		const scope = createShutdownScope(false);
		expect(scope.includes(ownDefault)).toBe(true);
		expect(scope.includes(ownSibling)).toBe(true);
		expect(scope.includes(ownRuntimePipe)).toBe(true);
		expect(scope.includes(loggedHere)).toBe(true);
		expect(scope.includes(foreign)).toBe(false);
		expect(createShutdownScope(true).includes(foreign)).toBe(true);
	});
});

interface Setup {
	agentDir: string;
	socketTmp: string;
	socketPath: string;
	env: NodeJS.ProcessEnv;
}

function makeSetup(name: string, registryDir: string): Setup {
	const agentDir = tempDir(`rs-${name}-agent-`);
	const socketTmp = tempDir(`rs-${name}-`);
	// The setup's own default socket: its folder is keyed by the agent dir it serves (relay-<uid>-<hash> for any agent
	// dir but the account's own; first-run fixes, #268), so a daemon there is this setup's default background service.
	const socketPath = join(socketTmp, `relay-${daemonSocketSuffix(agentDir)}`, "daemon.sock");
	mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
	return {
		agentDir,
		socketTmp,
		socketPath,
		env: {
			...process.env,
			[ENV_AGENT_DIR]: agentDir,
			[registryDirEnv]: registryDir,
			TMPDIR: socketTmp,
			PI_OFFLINE: "1",
			TSX_TSCONFIG_PATH: tsconfigPath,
		},
	};
}

function startDaemon(setup: Setup): ChildProcess {
	const child = spawn(
		process.execPath,
		[tsxPath, cliPath, "--mode", "daemon", "--daemon-socket", setup.socketPath, "--offline"],
		{ cwd: setup.agentDir, env: setup.env, stdio: "ignore" },
	);
	children.add(child);
	return child;
}

async function helloFrom(socketPath: string): Promise<boolean> {
	const client = new DaemonClient(socketPath);
	try {
		await client.connect(500);
		await client.waitForHello(2000);
		return true;
	} catch {
		return false;
	} finally {
		client.close();
	}
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
	}
	throw new Error(`Timed out waiting for ${what}`);
}

function runCli(setup: Setup, args: string[], pathPrefix: string): Promise<{ code: number | null; stdout: string }> {
	return new Promise((resolveRun) => {
		const child = spawn(process.execPath, [tsxPath, cliPath, ...args], {
			cwd: setup.agentDir,
			// Only system folders after the stand-ins: a copy of Relay installed on this machine is never in reach of
			// `relay doctor --fix`.
			env: { ...setup.env, PATH: `${pathPrefix}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin` },
			stdio: ["ignore", "pipe", "ignore"],
		});
		children.add(child);
		let stdout = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.on("exit", (code) => resolveRun({ code, stdout }));
	});
}

describe("relay shutdown across two Relay setups", () => {
	it.skipIf(process.platform === "win32")(
		"stops only its own setup's daemon; the other keeps running until its own shutdown",
		async () => {
			const registryDir = tempDir("rs-registry-");
			const first = makeSetup("a", registryDir);
			const second = makeSetup("b", registryDir);
			const firstDaemon = startDaemon(first);
			const secondDaemon = startDaemon(second);
			await waitFor(() => helloFrom(first.socketPath), 60_000, "the first daemon");
			await waitFor(() => helloFrom(second.socketPath), 60_000, "the second daemon");

			// Discovery scans every listening socket on the machine. Narrow the scan to
			// these two daemons so a regression can never reach a real one, while both
			// stay visible to the command under test.
			const binDir = tempDir("rs-bin-");
			const systemLsof = spawnSync("which", ["lsof"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(
				join(binDir, "lsof"),
				`#!/bin/sh\nexec "${systemLsof}" -nP -F pn -U -a -p "${firstDaemon.pid},${secondDaemon.pid}"\n`,
				{ mode: 0o700 },
			);
			writeFileSync(join(binDir, "ss"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });

			const firstShutdown = await runCli(first, ["shutdown", "--force", "--json"], binDir);
			expect(firstShutdown.code).toBe(0);
			const firstResult = JSON.parse(firstShutdown.stdout) as {
				stopped: Array<{ socketPath: string }>;
				failed: unknown[];
			};
			expect(firstResult.failed).toEqual([]);
			expect(firstResult.stopped.map((entry) => entry.socketPath)).toContain(first.socketPath);
			expect(firstResult.stopped.map((entry) => entry.socketPath)).not.toContain(second.socketPath);
			await waitFor(async () => !(await helloFrom(first.socketPath)), 20_000, "the first daemon to stop");
			expect(await helloFrom(second.socketPath)).toBe(true);
			expect(secondDaemon.exitCode).toBeNull();

			const secondShutdown = await runCli(second, ["shutdown", "--force", "--json"], binDir);
			expect(secondShutdown.code).toBe(0);
			await waitFor(async () => !(await helloFrom(second.socketPath)), 20_000, "the second daemon to stop");
		},
		180_000,
	);
});

describe("relay doctor --fix across two Relay setups", () => {
	it.skipIf(process.platform === "win32")(
		"never stops another setup's idle daemon, and says it was left alone",
		async () => {
			const registryDir = tempDir("rs-registry-");
			const first = makeSetup("c", registryDir);
			const second = makeSetup("d", registryDir);
			const firstDaemon = startDaemon(first);
			const secondDaemon = startDaemon(second);
			await waitFor(() => helloFrom(first.socketPath), 60_000, "the first daemon");
			await waitFor(() => helloFrom(second.socketPath), 60_000, "the second daemon");

			// As above: discovery sees only these two daemons, never a real one.
			const binDir = tempDir("rs-bin-");
			const systemLsof = spawnSync("which", ["lsof"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(
				join(binDir, "lsof"),
				`#!/bin/sh\nexec "${systemLsof}" -nP -F pn -U -a -p "${firstDaemon.pid},${secondDaemon.pid}"\n`,
				{ mode: 0o700 },
			);
			writeFileSync(join(binDir, "ss"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });

			const fixed = await runCli(first, ["doctor", "--fix", "--json"], binDir);
			expect(fixed.code).toBe(0);
			// `relay doctor --fix --json` keeps the cleanup's record under `cleanup` (D-111).
			const result = (
				JSON.parse(fixed.stdout) as {
					cleanup: {
						reaped: Array<{ socketPath: string }>;
						skipped: Array<{ socketPath: string; reason: string }>;
					};
				}
			).cleanup;
			// Its own daemon is its default service, which --fix keeps. The other setup's idle daemon is not its
			// default either, so before the scope it was stopped as an "idle orphaned service".
			expect(result.reaped).toEqual([]);
			expect(result.skipped).toContainEqual({ socketPath: first.socketPath, reason: "default background service" });
			// Everything it looked at is this setup's own (its socket folder, its runtime's pipes).
			for (const entry of [...result.reaped, ...result.skipped]) {
				expect(entry.socketPath.startsWith(`${first.socketTmp}/`)).toBe(true);
			}
			expect(await helloFrom(first.socketPath)).toBe(true);
			expect(await helloFrom(second.socketPath)).toBe(true);
			expect(secondDaemon.exitCode).toBeNull();

			const text = await runCli(first, ["doctor", "--fix"], binDir);
			expect(text.stdout).toContain("Left 1 background service from other Relay setups alone. Add --all");

			// --all looks at the other setup's sockets too (which of them it may stop depends on what it finds).
			const everywhere = await runCli(first, ["doctor", "--fix", "--all", "--json"], binDir);
			expect(everywhere.code).toBe(0);
			const reachedAll = (
				JSON.parse(everywhere.stdout) as {
					cleanup: { reaped: Array<{ socketPath: string }>; skipped: Array<{ socketPath: string }> };
				}
			).cleanup;
			expect(
				[...reachedAll.reaped, ...reachedAll.skipped].some((entry) =>
					entry.socketPath.startsWith(`${second.socketTmp}/`),
				),
			).toBe(true);

			for (const setup of [first, second]) {
				const shutdown = await runCli(setup, ["shutdown", "--force", "--json"], binDir);
				expect(shutdown.code).toBe(0);
				await waitFor(async () => !(await helloFrom(setup.socketPath)), 20_000, "the daemon to stop");
			}
		},
		180_000,
	);
});
