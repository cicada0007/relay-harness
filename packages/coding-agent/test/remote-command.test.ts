/**
 * `relay remote on|off|status|run`, with the agent folder redirected to a scratch folder, the background agent replaced,
 * and relayevals.com played by a loopback server.
 */

import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { formatCommandHelp } from "../src/cli/command-registry.js";
import { handlePublicCommand } from "../src/cli/public-command.js";
import { runRemoteCommand } from "../src/cli/remote-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { type RemoteAgentControl, SIGN_IN_FIRST } from "../src/core/fleet/remote.js";
import {
	readRemoteSettings,
	readRemoteState,
	remotePidPath,
	remoteStatePath,
	writeRemoteSettings,
	writeRemoteState,
} from "../src/core/fleet/remote-files.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { PanelState } from "../src/panel/state.js";

describe("relay remote", () => {
	let root: string;
	let agentDir: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;
	let errorSpy: MockInstance<typeof console.error>;
	let server: Server | undefined;
	const calls: string[] = [];
	const agent: RemoteAgentControl = {
		start: async (dir) => {
			calls.push(`start ${dir}`);
			return { pid: 4242, logFile: join(dir, "remote.log") };
		},
		stop: async (dir) => {
			calls.push(`stop ${dir}`);
			return 4242;
		},
	};

	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const signIn = (server = "https://relay.test") =>
		saveRelayAccount(
			{ server, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-09-17T00:00:00Z" },
			relayAccountPath(agentDir),
		);

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-remote-command-")));
		agentDir = join(root, "agent");
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		calls.length = 0;
	});

	afterEach(async () => {
		logSpy.mockRestore();
		errorSpy.mockRestore();
		if (server) await new Promise((resolve) => server?.close(resolve));
		server = undefined;
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		process.exitCode = undefined;
		rmSync(root, { recursive: true, force: true });
	});

	it("refuses to turn sync on before this machine is signed in to Relay, and says how to sign in", async () => {
		await expect(runRemoteCommand(["on"], { agent })).rejects.toThrow(SIGN_IN_FIRST);
		expect(SIGN_IN_FIRST).toContain("/account login");
		expect(SIGN_IN_FIRST).toContain("Sign in to Relay");
		expect((await readRemoteSettings(agentDir)).enabled).toBe(false);
		expect(calls).toEqual([]);
	});

	it("turns sync on, with control and a label, keeps the label, and reports the agent", async () => {
		signIn();
		expect(await runRemoteCommand(["on", "--control", "--label", "build box"], { agent })).toBe(0);
		expect(await readRemoteSettings(agentDir)).toEqual({
			version: 1,
			enabled: true,
			control: true,
			shareChats: false,
			label: "build box",
		});
		expect(calls).toEqual([`start ${agentDir}`]);
		expect(printed()).toContain('Remote sync is on for "build box"');
		expect(printed()).toContain("https://relay.test");
		expect(printed()).toContain("Never a brief");
		expect(printed()).toContain("Control is on");
		expect(printed()).toContain("Chats are not shared.");
		expect(printed()).toContain("agent   started (pid 4242)");

		logSpy.mockClear();
		expect(await runRemoteCommand(["on"], { agent })).toBe(0);
		expect(await readRemoteSettings(agentDir)).toEqual({
			version: 1,
			enabled: true,
			control: false,
			shareChats: false,
			label: "build box",
		});
		expect(printed()).toContain("Control is off");
		await expect(runRemoteCommand(["on", "--label", "x".repeat(61)], { agent })).rejects.toThrow("at most 60");
		await expect(runRemoteCommand(["on", "--bogus"], { agent })).rejects.toThrow();
	});

	it("prints the status: sync, account, agent, last sync, last error and what is waiting to be sent", async () => {
		expect(await runRemoteCommand(["status"], { agent })).toBe(0);
		expect(printed()).toMatch(/^sync\s+off$/mu);
		expect(printed()).toMatch(/^account\s+not signed in/mu);
		expect(printed()).toMatch(/^last sync\s+never$/mu);

		signIn();
		await writeRemoteSettings(agentDir, { enabled: true, control: true, label: "laptop" });
		const now = Date.parse("2026-09-17T12:00:00Z");
		await writeRemoteState(agentDir, {
			version: 1,
			lastSyncAt: now - 90_000,
			lastAttemptAt: now - 30_000,
			lastError: "relayevals.com answered 503.",
			acks: [{ id: "fc_000000000000000000000001", status: "applied", at: now - 60_000 }],
		});
		logSpy.mockClear();
		expect(await runRemoteCommand(["status"], { agent, now: () => now })).toBe(0);
		const status = printed();
		expect(status).toMatch(/^sync\s+on, control on, label "laptop"$/mu);
		expect(status).toMatch(/^chats\s+not shared$/mu);
		expect(status).toMatch(/^account\s+octo on https:\/\/relay\.test$/mu);
		expect(status).toMatch(/^agent\s+not running$/mu);
		expect(status).toMatch(/^last sync\s+2026-09-17 11:58:30 UTC \(2 min ago\)$/mu);
		expect(status).toMatch(/^last error\s+relayevals\.com answered 503\. \(30 s ago\)$/mu);
		expect(status).toMatch(/^to send\s+1 command result$/mu);
		expect(status).toContain("The agent starts with the next");
	});

	it("shares chats with --share-chats, keeps that choice across `on`, and stops only the chat list with `off --share-chats`", async () => {
		signIn();
		expect(await runRemoteCommand(["on", "--share-chats"], { agent })).toBe(0);
		expect(await readRemoteSettings(agentDir)).toMatchObject({ enabled: true, control: false, shareChats: true });
		expect(printed()).toContain("Chats are shared: https://relay.test lists each chat's title");
		expect(printed()).toContain("Messages, tool output, code, diffs and paths never are.");
		expect(printed()).toContain("remote off --share-chats");

		// Running `on` again, for control or a label, neither starts nor stops the chat list.
		expect(await runRemoteCommand(["on", "--control", "--label", "laptop"], { agent })).toBe(0);
		expect(await readRemoteSettings(agentDir)).toMatchObject({ control: true, shareChats: true, label: "laptop" });
		logSpy.mockClear();
		expect(await runRemoteCommand(["status"], { agent })).toBe(0);
		expect(printed()).toMatch(/^chats\s+shared \(titles only\)$/mu);

		calls.length = 0;
		logSpy.mockClear();
		expect(await runRemoteCommand(["off", "--share-chats"], { agent })).toBe(0);
		expect(await readRemoteSettings(agentDir)).toMatchObject({ enabled: true, control: true, shareChats: false });
		// Sync stays on: the agent is not stopped.
		expect(calls).not.toContain(`stop ${agentDir}`);
		expect(printed()).toContain("Chats are no longer shared. Sync stays on");
		logSpy.mockClear();
		expect(await runRemoteCommand(["status"], { agent })).toBe(0);
		expect(printed()).toMatch(/^sync\s+on, control on, label "laptop"$/mu);
		expect(printed()).toMatch(/^chats\s+not shared$/mu);

		logSpy.mockClear();
		expect(await runRemoteCommand(["off", "--share-chats"], { agent })).toBe(0);
		expect(printed()).toContain("Chats were not shared.");
		await expect(runRemoteCommand(["off", "--share-chats", "--forget"], { agent })).rejects.toThrow(
			"--forget forgets the whole machine",
		);
		expect((await readRemoteSettings(agentDir)).enabled).toBe(true);

		// Turning sync off keeps the choice for when it is on again, and nothing is sent while it is off.
		await runRemoteCommand(["on", "--share-chats"], { agent });
		await runRemoteCommand(["off"], { agent });
		expect(await readRemoteSettings(agentDir)).toMatchObject({ enabled: false, shareChats: true });
	});

	it("turns sync off, and with --forget asks relayevals.com to delete the machine", async () => {
		const requests: Array<{ method?: string; url?: string; authorization?: string }> = [];
		server = createServer((request, response) => {
			requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
			response.writeHead(requests.length === 1 ? 204 : 500);
			response.end();
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		signIn(origin);
		await writeRemoteSettings(agentDir, { enabled: true, control: true });
		await writeRemoteState(agentDir, { version: 1, acks: [] });

		expect(await runRemoteCommand(["off"], { agent })).toBe(0);
		expect(calls).toEqual([`stop ${agentDir}`]);
		expect(await readRemoteSettings(agentDir)).toMatchObject({ enabled: false, control: true });
		expect(printed()).toContain("Remote sync is off; the agent (pid 4242) stopped.");
		expect(printed()).toContain("--forget");
		expect(existsSync(remoteStatePath(agentDir))).toBe(true);

		logSpy.mockClear();
		expect(await runRemoteCommand(["off", "--forget"], { agent })).toBe(0);
		expect(printed()).toContain("Remote sync was already off.");
		expect(printed()).toContain("deleted this machine's snapshot and commands");
		expect(requests).toEqual([{ method: "DELETE", url: "/api/fleet/machines/p1", authorization: "Bearer tok-1" }]);
		expect(existsSync(remoteStatePath(agentDir))).toBe(false);

		expect(await runRemoteCommand(["off", "--forget"], { agent })).toBe(1);
		expect(errorSpy.mock.calls.flat().join("\n")).toContain("relayevals.com did not forget this machine");
	});

	it("runs the agent in the foreground until the sign-in is revoked, and gives up its pid file", async () => {
		server = createServer((_request, response) => {
			response.writeHead(401, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: "invalid_token" }));
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
		signIn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
		await writeRemoteSettings(agentDir, { enabled: true, control: false });
		const authStorage = AuthStorage.inMemory();
		const code = await runRemoteCommand(["run"], {
			agent,
			loop: {
				services: {
					authStorage,
					modelRegistry: ModelRegistry.inMemory(authStorage),
					settingsManager: SettingsManager.inMemory(),
					github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
					discoverDaemons: async () => [],
					state: new PanelState(join(agentDir, "supervisor")),
				},
			},
		});
		expect(code).toBe(1);
		expect(printed()).toContain("remote agent stopped (revoked)");
		expect(existsSync(remotePidPath(agentDir))).toBe(false);
		expect((await readRemoteSettings(agentDir)).enabled).toBe(false);
		expect((await readRemoteState(agentDir)).lastError).toContain("revoked");
	});

	it("is a public command whose help lists on, off and status but not the agent's own run", async () => {
		const help = formatCommandHelp(["remote"]) ?? "";
		expect(help).toContain("remote <on|off|status>");
		expect(help).toMatch(/^\s+on\s+/mu);
		expect(help).toMatch(/^\s+status\s+/mu);
		expect(help).not.toMatch(/^\s+run\s+/mu);
		expect(formatCommandHelp(["remote", "on"])).toContain("--control");
		expect(formatCommandHelp(["remote", "on"])).toContain("--share-chats");
		expect(formatCommandHelp(["remote", "off"])).toContain("--share-chats");

		expect(await handlePublicCommand(["remote", "stauts"])).toMatchObject({ handled: true });
		expect(process.exitCode).toBe(1);
		expect(errorSpy.mock.calls.flat().join("\n")).toContain('Did you mean "relay remote status"?');
		process.exitCode = undefined;
		expect(await handlePublicCommand(["remote", "status"])).toMatchObject({ handled: true });
		expect(process.exitCode).toBeUndefined();
		expect(printed()).toMatch(/^sync\s+off$/mu);
	});
});
