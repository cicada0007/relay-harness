/**
 * No issue number (found 1 Oct 2026, while fixing #141). A session created through the daemon (`relay -p`, json and
 * rpc modes) lost its startup diagnostics: the supervisor built the create reply from a roster entry, which omits
 * them. In process, an extension that fails to load prints "Failed to load extension …" and stops the run; through
 * the daemon the line never reached the terminal and the run went on without the extension.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isDaemonSessionSummary } from "../../../src/cli/daemon-launch.js";
import type { DaemonSocketClient } from "../../../src/modes/daemon/active-session-state.js";
import { workerRosterEntryFromSummary } from "../../../src/modes/daemon/agent-roster.js";
import {
	DAEMON_COMMAND_COMPATIBILITY,
	DAEMON_PROTOCOL_INFO,
	DAEMON_SCHEMA_REVISION,
	type DaemonCommand,
	type DaemonResponse,
	meetsDaemonCommandCompatibility,
} from "../../../src/modes/daemon/daemon-protocol.js";
import { createReplyDiagnostics, type SessionSummary } from "../../../src/modes/daemon/daemon-session-list.js";
import { DaemonSupervisor } from "../../../src/modes/daemon/daemon-supervisor.js";
import {
	cleanupIsolatedCli,
	createIsolatedCliWorkspace,
	type IsolatedCliResult,
	type IsolatedCliWorkspace,
	readLines,
	runIsolatedCli,
} from "../../fixtures/isolated-cli.js";

afterEach(async () => {
	await cleanupIsolatedCli();
});

/** A scratch agent dir whose default model is the keyed faux one, optionally with a global extension that throws. */
function createWorkspace(options: { brokenExtension: boolean }): IsolatedCliWorkspace & { brokenPath: string } {
	const workspace = createIsolatedCliWorkspace("relay-createdx-");
	writeFileSync(
		join(workspace.agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "faux-default", defaultModel: "model" }),
	);
	const extensionsDir = join(workspace.agentDir, "extensions");
	const brokenPath = join(extensionsDir, "broken-on-load.ts");
	if (options.brokenExtension) {
		mkdirSync(extensionsDir, { recursive: true });
		writeFileSync(brokenPath, 'throw new Error("broken on purpose");\nexport default function () {}\n');
	}
	return { ...workspace, brokenPath };
}

/** The diagnostic lines a run printed: everything on stderr that reports an error or a warning. */
function diagnosticLines(result: IsolatedCliResult): string[] {
	return result.stderr.split("\n").filter((line) => line.startsWith("Error: ") || line.startsWith("Warning: "));
}

const MODES: Array<{ name: string; args: string[]; stdin?: string }> = [
	{ name: "print", args: ["--print", "hello"] },
	{ name: "json", args: ["--mode", "json", "hello"] },
	{ name: "rpc", args: ["--mode", "rpc"], stdin: '{"id":"prompt","type":"prompt","message":"hello"}\n' },
];

describe("a daemon-created session reports its startup diagnostics like an in-process one", () => {
	for (const mode of MODES) {
		it(`stops ${mode.name} mode on an extension that fails to load, with the in-process line`, async () => {
			const results: Record<"daemon" | "inProcess", IsolatedCliResult> = {} as never;
			const workspaces: IsolatedCliWorkspace[] = [];
			for (const daemon of [false, true]) {
				const workspace = createWorkspace({ brokenExtension: true });
				workspaces.push(workspace);
				const result = await runIsolatedCli(workspace, mode.args, { daemon, stdin: mode.stdin });
				results[daemon ? "daemon" : "inProcess"] = result;
				expect(result.code, `${daemon ? "daemon" : "in process"}\n${result.stderr}`).toBe(1);
				expect(diagnosticLines(result)).toEqual([
					expect.stringMatching(
						new RegExp(
							`^Error: Failed to load extension "${escapeRegExp(workspace.brokenPath)}": .*broken on purpose`,
						),
					),
				]);
				expect(result.stdout).not.toContain("answered");
			}
			// The same line, word for word, apart from the scratch directory each run used.
			const normalize = (result: IsolatedCliResult, workspace: IsolatedCliWorkspace) =>
				diagnosticLines(result).map((line) => line.split(workspace.root).join("<root>"));
			expect(normalize(results.daemon, workspaces[1]!)).toEqual(normalize(results.inProcess, workspaces[0]!));
			for (const workspace of workspaces) {
				expect(readLines(workspace.requestLog)).toEqual([]);
				expect(readLines(workspace.networkLog)).toEqual([]);
			}
		}, 120_000);
	}

	it("prints a warning-only diagnostic through the daemon and runs on, as in process", async () => {
		const lines: string[][] = [];
		for (const daemon of [false, true]) {
			const workspace = createWorkspace({ brokenExtension: false });
			const result = await runIsolatedCli(workspace, ["--print", "--model", "faux-default/custom-id", "hello"], {
				daemon,
			});
			expect(result.code, `${daemon ? "daemon" : "in process"}\n${result.stderr}`).toBe(0);
			expect(result.stdout).toContain("faux-default answered");
			expect(readLines(workspace.requestLog)).toEqual(["faux-default/custom-id"]);
			expect(readLines(workspace.networkLog)).toEqual([]);
			lines.push(diagnosticLines(result));
		}
		expect(lines[0]).toEqual([
			'Warning: Model "custom-id" not found for provider "faux-default". Using custom model id.',
		]);
		expect(lines[1]).toEqual(lines[0]);
	}, 120_000);
});

const BROKEN = { type: "error" as const, message: 'Failed to load extension "/x/broken.ts": broken on purpose' };
const WARNED = { type: "warning" as const, message: 'Model "custom-id" not found for provider "faux-default".' };

/** The root summary a worker returns from create, with whatever diagnostics its runtime reported. */
function workerCreateSummary(diagnostics: SessionSummary["diagnostics"]): SessionSummary {
	return {
		id: "root-active",
		activeSessionId: "root-active",
		sessionId: "root",
		lifecycle: "draft",
		activity: "idle",
		isSessionActive: true,
		cwd: "/tmp/project",
		isStreaming: false,
		isCompacting: false,
		attachedClients: 0,
		messageCount: 0,
		sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		...(diagnostics ? { diagnostics } : {}),
	};
}

/** A supervisor whose launched worker answered create with `summary`; returns the reply a client receives. */
async function supervisorCreateReply(summary: SessionSummary, startupDiagnostics?: SessionSummary["diagnostics"]) {
	const entry = { ...workerRosterEntryFromSummary(summary), status: "idle" as const };
	const worker = {
		descriptor: { pid: 4242, lifecycle: "ready", rootActiveSessionId: "root-active" },
		client: {},
		...(startupDiagnostics ? { startupDiagnostics } : {}),
	};
	const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
		protocolClientId: () => "protocol-client",
		createOrReuseWorker: async () => worker,
		roster: () => ({ byActiveSessionId: (id: string) => (id === "root-active" ? entry : undefined) }),
		attachedClientCount: () => 0,
		isWorkerStopping: () => false,
	}) as { handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<DaemonResponse> };
	const response = await supervisor.handleCommand({ id: "client-1" } as DaemonSocketClient, {
		id: "create-1",
		type: "create",
	});
	if (!response.success) throw new Error(response.error);
	return response.data as SessionSummary;
}

describe("the create reply's diagnostics across daemon and client versions", () => {
	it("carries the root's startup diagnostics, which the roster entry drops", async () => {
		const summary = workerCreateSummary([BROKEN, WARNED]);
		expect(workerRosterEntryFromSummary(summary).summary).not.toHaveProperty("diagnostics");
		const reply = await supervisorCreateReply(summary, [BROKEN, WARNED]);
		expect(reply.diagnostics).toEqual([BROKEN, WARNED]);
		expect(createReplyDiagnostics(reply)).toEqual([BROKEN, WARNED]);
		// The client prints the untrusted-folder line itself, so the reply's copy is not printed twice.
		expect(createReplyDiagnostics(reply, [WARNED.message])).toEqual([BROKEN]);
	});

	it("new daemon, old client: the reply only adds the optional field, so an older client sees what it saw before", async () => {
		const summary = workerCreateSummary([BROKEN]);
		const newReply = await supervisorCreateReply(summary, [BROKEN]);
		const revision27Reply = await supervisorCreateReply(summary);
		// The create command is not gated, so an older client still sends it and still accepts the reply.
		expect(DAEMON_COMMAND_COMPATIBILITY.create).toEqual({ minProtocol: 7 });
		expect(isDaemonSessionSummary(newReply)).toBe(true);
		const { diagnostics, ...withoutDiagnostics } = newReply;
		expect(diagnostics).toEqual([BROKEN]);
		expect(withoutDiagnostics).toEqual(revision27Reply);
		// A session that started cleanly gets the reply an older daemon sent: no diagnostics field at all.
		expect(await supervisorCreateReply(workerCreateSummary([]), [])).not.toHaveProperty("diagnostics");
	});

	it("new client, old daemon: a reply without diagnostics creates the session and prints nothing", async () => {
		const oldDaemonHello = { protocol: { ...DAEMON_PROTOCOL_INFO, version: 7 }, schemaRevision: 27 };
		// Diagnostics arrived in revision 28; later revisions keep them.
		expect(DAEMON_SCHEMA_REVISION).toBeGreaterThanOrEqual(28);
		expect(meetsDaemonCommandCompatibility(oldDaemonHello, DAEMON_COMMAND_COMPATIBILITY.create)).toBe(true);
		const oldReply = await supervisorCreateReply(workerCreateSummary([BROKEN]));
		expect(oldReply).not.toHaveProperty("diagnostics");
		expect(isDaemonSessionSummary(oldReply)).toBe(true);
		expect(createReplyDiagnostics(oldReply)).toEqual([]);
	});
});

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
