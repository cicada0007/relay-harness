/**
 * Runs the real CLI, in process or through a scratch daemon, with a scratch HOME and agent dir, the keyed
 * `faux-default` provider from logged-faux-provider-extension.ts, and a guard that refuses and records every
 * non-loopback connection in every process the CLI starts (daemon and workers too). Nothing reaches the network.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENV_AGENT_DIR } from "../../src/config.js";
import { DaemonClient } from "../../src/modes/daemon/daemon-client.js";

const cliPath = resolve(__dirname, "../../src/cli.ts");
const tsxPath = resolve(__dirname, "../../../../node_modules/tsx/dist/cli.mjs");
const repoTsconfigPath = resolve(__dirname, "../../../../tsconfig.json");
export const loggedFauxProviderExtensionPath = resolve(__dirname, "logged-faux-provider-extension.ts");

/** Loaded into every process the CLI starts: refuses and records any non-loopback connect. */
export const LOOPBACK_GUARD = `import net from "node:net";
import { appendFileSync } from "node:fs";
const log = process.env.RELAY_TEST_NETWORK_GUARD_LOG;
const loopback = new Set(["127.0.0.1", "::1", "localhost"]);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
	const first = Array.isArray(args[0]) ? args[0][0] : args[0];
	const target = typeof first === "object" && first !== null ? first : typeof first === "number" ? { port: first, host: args[1] } : { path: first };
	if (target.path === undefined && !loopback.has(target.host ?? "localhost")) {
		if (log) appendFileSync(log, String(target.host) + ":" + String(target.port) + "\\n");
		process.nextTick(() => this.destroy(new Error("blocked non-loopback connection to " + String(target.host))));
		return this;
	}
	return connect.apply(this, args);
};
`;

export interface IsolatedCliWorkspace {
	root: string;
	agentDir: string;
	requestLog: string;
	networkLog: string;
	guardPath: string;
	socketPath: string;
}

export interface IsolatedCliResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

const children = new Set<ChildProcess>();
const daemonSockets = new Set<string>();
const tempRoots = new Set<string>();

/** A scratch root with an empty agent dir and the loopback guard. Callers add auth.json, settings and extensions. */
export function createIsolatedCliWorkspace(prefix: string): IsolatedCliWorkspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.add(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const guardPath = join(root, "loopback-guard.mjs");
	writeFileSync(guardPath, LOOPBACK_GUARD);
	return {
		root,
		agentDir,
		requestLog: join(root, "provider-requests.log"),
		networkLog: join(root, "network.log"),
		guardPath,
		socketPath: join(root, "daemon.sock"),
	};
}

export function readLines(path: string): string[] {
	return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

export function errorLines(stderr: string): string[] {
	return stderr.split("\n").filter((line) => line.includes("Error"));
}

export async function runIsolatedCli(
	workspace: IsolatedCliWorkspace,
	args: string[],
	options: { daemon: boolean; stdin?: string },
): Promise<IsolatedCliResult> {
	if (options.daemon) {
		daemonSockets.add(workspace.socketPath);
	}
	const child = spawn(
		process.execPath,
		[
			tsxPath,
			cliPath,
			...(options.daemon ? ["--daemon-socket", workspace.socketPath] : []),
			"--extension",
			loggedFauxProviderExtensionPath,
			"--no-tools",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-context-files",
			...args,
		],
		{
			cwd: workspace.root,
			env: {
				...process.env,
				HOME: workspace.root,
				NODE_OPTIONS: `--import "${workspace.guardPath}"`,
				TSX_TSCONFIG_PATH: repoTsconfigPath,
				[ENV_AGENT_DIR]: workspace.agentDir,
				RELAY_TEST_PROVIDER_REQUEST_LOG: workspace.requestLog,
				RELAY_TEST_NETWORK_GUARD_LOG: workspace.networkLog,
				RELAY_OFFLINE: "1",
				RELAY_TELEMETRY: "0",
				PI_SKIP_VERSION_CHECK: "1",
				RELAY_INTERNAL_LEGACY_OWNED_WORKER_FRONTEND: options.daemon ? "0" : "1",
				RELAY_INTERNAL_DAEMON_WORKER: undefined,
				RELAY_INTERNAL_DAEMON_WORKER_TOKEN: undefined,
				RELAY_INTERNAL_DAEMON_WORKER_ACTIVE_SESSION_ID: undefined,
				RELAY_INTERNAL_DAEMON_SUPERVISOR_SOCKET: undefined,
				RELAY_INTERNAL_DAEMON_WORKER_RECOVERY_JOURNAL: undefined,
				RLM_DEPTH: undefined,
				RLM_MAX_DEPTH: undefined,
				OPENAI_API_KEY: undefined,
				MISTRAL_API_KEY: undefined,
				ANTHROPIC_API_KEY: undefined,
				ANTHROPIC_OAUTH_TOKEN: undefined,
				CLAUDE_CODE_OAUTH_TOKEN: undefined,
				E2B_API_KEY: undefined,
				GITHUB_TOKEN: undefined,
				GH_TOKEN: undefined,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	children.add(child);
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	child.stdin?.end(options.stdin ?? "");
	const code = await new Promise<number | null>((resolveExit, reject) => {
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`CLI timed out\n${stderr}`));
		}, 40_000);
		child.once("exit", (exitCode) => {
			clearTimeout(timeout);
			resolveExit(exitCode);
		});
	});
	children.delete(child);
	return { code, stdout, stderr };
}

/** Spawns a process with the loopback guard loaded, to prove the guard records and refuses a non-loopback connect. */
export async function runLoopbackGuardProbe(workspace: IsolatedCliWorkspace): Promise<string> {
	const child = spawn(
		process.execPath,
		[
			"--import",
			workspace.guardPath,
			"-e",
			'require("node:net").connect({ host: "192.0.2.1", port: 9 }).on("error", (error) => { console.log(error.message); });',
		],
		{
			env: { ...process.env, RELAY_TEST_NETWORK_GUARD_LOG: workspace.networkLog },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	children.add(child);
	let stdout = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	await new Promise((resolveExit) => child.once("exit", resolveExit));
	children.delete(child);
	return stdout;
}

const delay = (ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

/** Every descendant of `pid` (daemon workers, their kernels), by parent pid. Pids only; never arguments. */
function descendantPids(pid: number): number[] {
	const found: number[] = [];
	const pending = [pid];
	while (pending.length > 0) {
		const parent = pending.pop()!;
		const listed = spawnSync("pgrep", ["-P", String(parent)], { encoding: "utf8" });
		for (const line of (listed.stdout ?? "").split("\n")) {
			const child = Number.parseInt(line, 10);
			if (child > 0 && !found.includes(child)) {
				found.push(child);
				pending.push(child);
			}
		}
	}
	return found;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Waits up to `timeoutMs` for every pid to exit, then SIGKILLs any still running and waits for those too. */
async function waitForExit(pids: readonly number[], timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (pids.some(isAlive) && Date.now() < deadline) await delay(25);
	const stuck = pids.filter(isAlive);
	for (const pid of stuck) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Exited meanwhile.
		}
	}
	const killDeadline = Date.now() + 2000;
	while (stuck.some(isAlive) && Date.now() < killDeadline) await delay(25);
}

/**
 * Removes a scratch root. A process that just exited may still have a write in flight (CI saw ENOTEMPTY from rmdir),
 * so the removal is retried, bounded, rather than failing the test that used the root.
 */
async function removeRoot(root: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt >= 20 || (code !== "ENOTEMPTY" && code !== "EBUSY" && code !== "EPERM")) throw error;
			await delay(100);
		}
	}
}

/**
 * Kills leftover CLI processes, shuts down every scratch daemon, waits (bounded) for every process they started to
 * exit, and removes every scratch root. Call in afterEach.
 */
export async function cleanupIsolatedCli(): Promise<void> {
	const exiting: number[] = [];
	for (const child of children) {
		if (child.pid !== undefined) exiting.push(child.pid, ...descendantPids(child.pid));
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	}
	children.clear();
	for (const socketPath of daemonSockets) {
		const client = new DaemonClient(socketPath);
		try {
			await client.connect(500);
			const supervisorPid = client.hello?.supervisorPid;
			if (supervisorPid !== undefined && supervisorPid !== process.pid) {
				exiting.push(supervisorPid, ...descendantPids(supervisorPid));
			}
			await client.request({ type: "shutdown" }, 5000);
		} catch {
			// The daemon may never have published its socket.
		} finally {
			client.close();
		}
		for (let attempt = 0; attempt < 50 && existsSync(socketPath); attempt++) {
			await delay(20);
		}
	}
	daemonSockets.clear();
	// The daemon, its workers and any CLI child may still be writing into the roots: let them finish first.
	await waitForExit([...new Set(exiting)], 10_000);
	for (const root of tempRoots) {
		await removeRoot(root);
	}
	tempRoots.clear();
}
