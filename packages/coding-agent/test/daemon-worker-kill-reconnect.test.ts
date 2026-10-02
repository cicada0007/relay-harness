import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { SessionManager } from "../src/core/session-manager.js";
import { DaemonAgentConnection } from "../src/modes/agent-connection/daemon-agent-connection.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import type { SessionSummary } from "../src/modes/daemon/daemon-session-list.js";

const cliPath = resolve(__dirname, "../src/cli.ts");
const tsxPath = resolve(__dirname, "../../../node_modules/tsx/dist/cli.mjs");
const tempDirs: string[] = [];
const children = new Set<ChildProcess>();
const workerPids = new Set<number>();

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
	}
	throw new Error(`Timed out waiting for ${what}`);
}

afterEach(async () => {
	for (const child of children) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	}
	for (const pid of workerPids) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
	}
	await waitUntil(
		() => [...children].every((child) => child.exitCode !== null || child.signalCode !== null),
		15_000,
		"children",
	).catch(() => undefined);
	children.clear();
	workerPids.clear();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function killWorkerAndReattach(used: boolean): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "relay-kill-reconnect-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	const sessionDir = join(agentDir, "sessions");
	mkdirSync(projectDir, { recursive: true });
	const socketPath = join(tmpdir(), `relay-kill-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
	let sessionFile: string | undefined;
	if (used) {
		const sessionManager = SessionManager.create(projectDir, sessionDir);
		sessionManager.appendMessage({ role: "user", content: "before the crash", timestamp: 1 });
		sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Fixture session did not persist");
	}

	const supervisor = spawn(
		process.execPath,
		[tsxPath, cliPath, "--mode", "daemon", "--daemon-socket", socketPath, "--offline"],
		{
			cwd: projectDir,
			env: {
				...process.env,
				[ENV_AGENT_DIR]: agentDir,
				PI_OFFLINE: "1",
				TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
			},
			stdio: "ignore",
		},
	);
	children.add(supervisor);
	const client = new DaemonClient(socketPath);
	await waitUntil(
		async () => {
			try {
				await client.connect(250);
				await client.waitForHello(1000);
				return true;
			} catch {
				client.close();
				return false;
			}
		},
		60_000,
		"the supervisor",
	);
	const config = { cwd: projectDir, agentDir, sessionDir, noTools: true, noExtensions: true };
	const created = await client.request(
		{ type: "create", ...(sessionFile ? { sessionPath: sessionFile } : {}), config },
		60_000,
	);
	if (!created.success) throw new Error(created.error);
	const summary = created.data as SessionSummary;
	const activeSessionId = summary.activeSessionId ?? summary.id;
	const firstWorkerPid = summary.workerPid;
	if (!firstWorkerPid) throw new Error("Resident worker did not expose its pid");
	workerPids.add(firstWorkerPid);

	const connection = await DaemonAgentConnection.attach(client, activeSessionId, {
		recoverDaemon: async () => {},
		residentRecoveryConfig: config,
	});
	const statuses: string[] = [];
	connection.subscribe((event) => {
		if (event.type === "connection_status") statuses.push(event.status);
		if (event.type === "closed") statuses.push("closed");
	});
	await connection.getInitialSnapshot();

	process.kill(firstWorkerPid, "SIGKILL");
	const killedAt = Date.now();
	await waitUntil(() => statuses.includes("reconnecting"), 15_000, "the reconnecting status");
	await waitUntil(() => statuses.includes("connected") || statuses.includes("closed"), 45_000, "reattach");
	const reattachMs = Date.now() - killedAt;
	console.log(`reattached ${reattachMs} ms after the worker was killed: ${statuses.join(" -> ")}`);
	expect(statuses).not.toContain("closed");
	expect(reattachMs).toBeLessThan(30_000);

	const list = await client.request({ type: "list" });
	const sessions = (list.success ? (list.data as { sessions: SessionSummary[] }).sessions : []) ?? [];
	const relaunched = sessions.find((entry) => (entry.activeSessionId ?? entry.id) === activeSessionId);
	expect(relaunched?.workerState).toBe("ready");
	if (relaunched?.workerPid) workerPids.add(relaunched.workerPid);
	expect(relaunched?.workerPid).not.toBe(firstWorkerPid);
	expect(isAlive(firstWorkerPid)).toBe(false);
	// The same session, under the same id, even for a chat nobody used yet, which has no file to reload: its
	// drafts and every client that knows the id stay with it.
	await expect(connection.getState()).resolves.toMatchObject({ sessionId: summary.sessionId });
	if (!used && summary.sessionFile) expect(existsSync(summary.sessionFile)).toBe(false);

	await connection.dispose();
	await client.request({ type: "shutdown" }, 5000).catch(() => undefined);
	client.close();
}

describe("TUI reconnect after its session worker is killed", () => {
	it.skipIf(process.platform === "win32")(
		"reattaches within seconds by relaunching the failed resident root",
		() => killWorkerAndReattach(true),
		150_000,
	);

	it.skipIf(process.platform === "win32")(
		"reattaches a chat nobody used yet under the same session id",
		() => killWorkerAndReattach(false),
		150_000,
	);
});
