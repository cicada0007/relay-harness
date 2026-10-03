/**
 * Connections through the real sync loop (Connections §2–4): a fake relayevals.com on loopback answers the snapshot
 * with sealed commands, the loop applies them, and the next snapshot carries the acks and the `connections` block,
 * never a value. Plus the terminal's side: notices appended by the sync agent reach a watcher once each, and the MCP
 * probe reads what servers really answer.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { readEnvironmentStore } from "../src/core/connections/environment.js";
import {
	checkMcpServer,
	currentMcpAddresses,
	detectMcpAuth,
	MCP_RECHECK_MS,
	type McpTarget,
	mcpCheckDue,
	readMcpChecks,
	shownMcpAddress,
} from "../src/core/connections/mcp-probe.js";
import { appendNotice, type ConnectionNotice, readNotices, watchNotices } from "../src/core/connections/notices.js";
import { loadOrCreateConnectionsKey } from "../src/core/connections/seal.js";
import { runRemoteLoop } from "../src/core/fleet/remote.js";
import { readRemoteState, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import type { FleetSnapshot } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { loadOrCreateProducerIdentity, producerKeyPath } from "../src/core/relay-account/identity.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { panelAuditFile } from "../src/panel/audit.js";
import { PanelState } from "../src/panel/state.js";
import { type Fake, sealFor, startFakeMcpServer } from "./connections-fakes.js";

let root: string;
let agentDir: string;
const servers: Array<{ close(): Promise<void> }> = [];

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-csync-")));
	agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
});

afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
	rmSync(root, { recursive: true, force: true });
});

describe("notices for the terminal", () => {
	it("hands each notice appended after the watch began to the watcher once, in order", async () => {
		appendNotice(agentDir, { kind: "env", text: "relayevals.com: OLD saved for all repositories" });
		const seen: ConnectionNotice[] = [];
		const watcher = watchNotices(agentDir, (notice) => seen.push(notice), { pollMs: 20 });
		try {
			appendNotice(agentDir, { kind: "provider", text: "relayevals.com: OpenAI key saved and working" });
			appendNotice(agentDir, { kind: "mcp", text: "relayevals.com: Removed docs\nwith a second line" });
			const deadline = Date.now() + 3_000;
			while (seen.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			watcher.check();
			expect(seen.map((notice) => [notice.kind, notice.text])).toEqual([
				["provider", "relayevals.com: OpenAI key saved and working"],
				["mcp", "relayevals.com: Removed docs with a second line"],
			]);
		} finally {
			watcher.close();
		}
	});

	it("keeps the file short", () => {
		for (let index = 0; index < 205; index++) appendNotice(agentDir, { kind: "env", text: `n${index}` });
		const notices = readNotices(agentDir);
		expect(notices.length).toBeLessThanOrEqual(200);
		expect(notices.at(-1)?.text).toBe("n204");
	});
});

describe("an older SSE address", () => {
	it("knows the current address to try, keeping the query and never showing it", () => {
		expect(currentMcpAddresses("https://mcp.deepwiki.com/sse")).toEqual(["https://mcp.deepwiki.com/mcp"]);
		expect(currentMcpAddresses("https://x.dev/v3/abc/sse?key=1")).toEqual([
			"https://x.dev/v3/abc/mcp?key=1",
			"https://x.dev/mcp?key=1",
		]);
		expect(currentMcpAddresses("https://mcp.deepwiki.com/mcp")).toEqual([]);
		expect(shownMcpAddress("https://mcp.deepwiki.com/mcp")).toBe("https://mcp.deepwiki.com/mcp");
		expect(shownMcpAddress("https://x.dev/v3/abc/mcp?key=1")).toBe("https://x.dev/…/mcp");
	});

	it("uses the server's current address when it answers there, and never asks the SSE one", async () => {
		const server = await startFakeMcpServer({ tools: 3, path: "/sse?key=abc-secret" });
		servers.push(server);
		const found = await detectMcpAuth(server.url);
		expect(found).toEqual({ kind: "none", tools: 3, usedUrl: `${server.origin}/mcp?key=abc-secret` });
		expect(server.requests.every((request) => request.path.startsWith("/mcp"))).toBe(true);
	});

	it("says the server only offers the older kind when the current address does not answer", async () => {
		const sseOnly = createServer((request, response) => {
			request.resume();
			response.writeHead(request.method === "POST" ? 405 : 200, { "content-type": "text/event-stream" }).end();
		});
		await new Promise<void>((resolve) => sseOnly.listen(0, "127.0.0.1", () => resolve()));
		servers.push({ close: () => new Promise<void>((resolve) => sseOnly.close(() => resolve())) });
		const port = (sseOnly.address() as AddressInfo).port;
		expect(await detectMcpAuth(`http://127.0.0.1:${port}/sse`)).toEqual({
			kind: "sse_only",
			host: `127.0.0.1:${port}`,
		});
	});
});

describe("the MCP probe", () => {
	const deps = () => ({ agentDir, authStorage: AuthStorage.inMemory(), env: {} });

	it("counts the tools across pages, over JSON and over an event stream, and keeps a hash, not the token", async () => {
		const json = await startFakeMcpServer({ tools: 5 });
		const sse = await startFakeMcpServer({ tools: 1, sse: true });
		servers.push(json, sse);
		const target = (fake: Fake, name: string): McpTarget => ({ name, url: fake.url, auth: "none", bindToUrl: true });
		expect(await checkMcpServer(target(json, "paged"), deps())).toMatchObject({ status: "connected", tools: 5 });
		expect(await checkMcpServer(target(sse, "events"), deps())).toMatchObject({ status: "connected", tools: 1 });
		// The session the probe opened is closed, and every request named it after initialize.
		expect(json.requests.map((request) => request.method)).toContain("DELETE");
		expect(json.requests.slice(1).every((request) => request.headers["mcp-session-id"] === "session-1")).toBe(true);
		expect(readMcpChecks(agentDir).paged?.fingerprint).toMatch(/^[0-9a-f]{16}$/u);
	});

	it("says what is wrong: no token, a refused sign-in, nothing listening", async () => {
		const strict = await startFakeMcpServer({ token: "right" });
		servers.push(strict);
		const bearer: McpTarget = {
			name: "b",
			url: strict.url,
			auth: "bearer",
			bearerTokenEnvVar: "B_TOKEN",
			bindToUrl: true,
		};
		expect(await checkMcpServer(bearer, deps())).toMatchObject({
			status: "failed",
			message: "No token: B_TOKEN is not set on this machine.",
		});
		expect(await checkMcpServer(bearer, { ...deps(), env: { B_TOKEN: "wrong" } })).toMatchObject({
			status: "failed",
			message: "It did not accept the token (401).",
		});
		expect(await checkMcpServer(bearer, { ...deps(), env: { B_TOKEN: "right" } })).toMatchObject({
			status: "connected",
		});
		const oauth: McpTarget = { name: "o", url: strict.url, auth: "oauth", bindToUrl: true };
		expect(await checkMcpServer(oauth, deps())).toMatchObject({
			status: "needs_signin",
			message: "Not signed in on this machine.",
		});
		const down: McpTarget = { name: "d", url: "http://127.0.0.1:9/mcp", auth: "none", bindToUrl: true };
		const failed = await checkMcpServer(down, deps());
		expect(failed.status).toBe("failed");
		expect(failed.message).toMatch(/^It could not be reached/u);
	});

	it("is due again when the token changes, and every 15 minutes otherwise", async () => {
		const fake = await startFakeMcpServer({ token: "one" });
		servers.push(fake);
		const target: McpTarget = { name: "t", url: fake.url, auth: "bearer", bearerTokenEnvVar: "T", bindToUrl: true };
		let now = Date.now();
		const at = (env: NodeJS.ProcessEnv) => ({ ...deps(), env, now: () => now });
		const kept = await checkMcpServer(target, at({ T: "one" }));
		expect((await mcpCheckDue(target, kept, at({ T: "one" }))).due).toBe(false);
		expect((await mcpCheckDue(target, kept, at({ T: "two" }))).due).toBe(true);
		now += MCP_RECHECK_MS;
		expect((await mcpCheckDue(target, kept, at({ T: "one" }))).due).toBe(true);
	});
});

interface Posted {
	method: string;
	url: string;
	body: unknown;
	raw: string;
}

async function fakeFleet(answer: (snapshot: FleetSnapshot, index: number) => unknown): Promise<{
	origin: string;
	posted: Posted[];
	close(): Promise<void>;
}> {
	const posted: Posted[] = [];
	const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			if (request.method !== "POST") {
				response.writeHead(404).end();
				return;
			}
			const body = JSON.parse(raw) as FleetSnapshot;
			posted.push({ method: request.method ?? "", url: request.url ?? "", body, raw });
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(answer(body, posted.length - 1)));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		posted,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("connections through the sync loop", () => {
	it("applies sealed commands from the reply, and sends their acks and the names next, never the values", async () => {
		const producer = loadOrCreateProducerIdentity(producerKeyPath(agentDir));
		const mcp = await startFakeMcpServer({ token: "mcp-token-from-the-web", tools: 2 });
		servers.push(mcp);
		let commandsSent = false;
		const fleet = await fakeFleet((snapshot) => {
			if (commandsSent || !snapshot.connections?.key) return { commands: [], nextSyncSeconds: 30 };
			commandsSent = true;
			// What relayevals.com does: seal each secret, in the browser, to the key the snapshot carried.
			const key = snapshot.connections.key.publicKey;
			const at = Date.now();
			return {
				nextSyncSeconds: 30,
				commands: [
					{
						id: "fc_00000000000000000000000a",
						createdAt: at,
						createdBy: "octo",
						action: "env.set",
						args: {
							scope: "octo/app",
							name: "DATABASE_URL",
							sealed: sealFor(key, "env.set", "octo/app:DATABASE_URL", "postgres://u:pw-from-web@db/app"),
						},
					},
					{
						id: "fc_00000000000000000000000b",
						createdAt: at,
						createdBy: "octo",
						action: "mcp.add",
						args: {
							name: "docs",
							auth: "bearer",
							origin: mcp.origin,
							sealedUrl: sealFor(key, "mcp.add", "docs:url", mcp.url),
							sealed: sealFor(key, "mcp.add", "docs", "mcp-token-from-the-web"),
						},
					},
					{
						id: "fc_00000000000000000000000c",
						createdAt: at,
						createdBy: "octo",
						action: "env.set",
						args: {
							scope: "global",
							name: "STOLEN",
							sealed: sealFor(key, "env.set", "octo/app:DATABASE_URL", "replayed-value"),
						},
					},
				],
			};
		});
		servers.push(fleet);
		saveRelayAccount(
			{
				server: fleet.origin,
				producerId: producer.producerId,
				token: "tok-1",
				githubLogin: "octo",
				linkedAt: "2026-10-03T00:00:00Z",
			},
			relayAccountPath(agentDir),
		);
		await writeRemoteSettings(agentDir, { enabled: true, control: true, label: "studio" });
		writeFileSync(join(agentDir, "models.json"), "{}");
		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		const controller = new AbortController();
		let syncs = 0;
		const end = await runRemoteLoop({
			signal: controller.signal,
			agentDir,
			services: {
				authStorage,
				modelRegistry: ModelRegistry.create(
					authStorage,
					join(agentDir, "models.json"),
					join(agentDir, "none.json"),
				),
				settingsManager: SettingsManager.create(join(root, "project"), agentDir),
				accountPath: relayAccountPath(agentDir),
				env: {},
				github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
				discoverDaemons: async () => [],
				state: new PanelState(join(agentDir, "supervisor")),
			},
			nudges: false,
			connections: { env: {}, signIn: { noBrowser: () => "No browser in tests." } },
			sleep: async () => {
				syncs++;
				if (syncs === 2) controller.abort();
			},
		});
		expect(end).toBe("aborted");
		// The reply's commands were acked at once (the ack sync), then the loop waited the site's interval twice.
		expect(fleet.posted).toHaveLength(3);
		const [first, second] = fleet.posted.map((post) => post.body as FleetSnapshot);
		expect(first?.connections?.key?.publicKey).toBe(loadOrCreateConnectionsKey(agentDir).publicKey);
		expect(second?.acks.map((ack) => [ack.id, ack.status, ack.message])).toEqual([
			["fc_00000000000000000000000a", "applied", "DATABASE_URL saved for octo/app."],
			["fc_00000000000000000000000b", "applied", "Added docs. It answers with 2 tools."],
			[
				"fc_00000000000000000000000c",
				"refused",
				"That secret was encrypted for a different key on this Mac. Reload the page and send it again.",
			],
		]);
		expect(second?.connections?.env.map((entry) => [entry.name, entry.scope])).toEqual([
			["RELAY_MCP_DOCS_TOKEN", "global"],
			["DATABASE_URL", "octo/app"],
		]);
		expect(second?.connections?.mcp).toEqual([
			expect.objectContaining({ name: "docs", origin: mcp.origin, status: "connected", tools: 2 }),
		]);
		expect(readEnvironmentStore(agentDir).repos["octo/app"]?.DATABASE_URL).toBe("postgres://u:pw-from-web@db/app");
		expect(readEnvironmentStore(agentDir).global.STOLEN).toBeUndefined();
		const everything = [
			...fleet.posted.map((post) => post.raw),
			readFileSync(panelAuditFile(agentDir), "utf8"),
			readFileSync(join(agentDir, "notices.jsonl"), "utf8"),
			JSON.stringify(await readRemoteState(agentDir)),
		].join("\n");
		for (const secret of ["pw-from-web", "mcp-token-from-the-web", "replayed-value"]) {
			expect(everything, secret).not.toContain(secret);
		}
		expect(everything).not.toContain("secret-query-value");
	});
});
